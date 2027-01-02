/* oxlint-disable anti-slop/no-runtime-typeof -- Provider console responses require runtime validation before quota extraction. */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Provider responses are field-validated before quota use. */
import * as fs from 'fs/promises';
import { createHash } from 'crypto';
import type { ProviderLimitStatus, ProviderLimitUpdate, ServerStatus } from '../../shared/protocol';
import { PROVIDER_LIMIT_STALE_RETENTION_MS } from '../../shared/provider-limit-config';
import {
  getProviderLimitRetentionMs,
  getRetainedProviderLimit,
  isClaudeAgentProvider,
  isZaiProvider,
  LAST_SUCCESSFUL_QUOTA_SNAPSHOT_NOTE,
  retainsAccountQuota,
} from '../../shared/provider-limit-summary';
import { asRecord } from '../../shared/type-utils';
import { withStartupDeadline } from '../../shared/startup';
import { fetchProviderLimitFromAdapter } from './index';
import { resolveZaiAuthToken } from './adapters/zai';
import { getSuccessfulQuotaTtlMs, ProviderQuotaCoordinator } from './coordinator';
import { readOpenCodeV2AuthStore } from './auth-store';
import { projectOpenCodeUsageLimits } from '../opencode-usage-limits';
import type { OpenCodeServer } from '../server';
import {
  extractOpenCodeConsoleLimit,
  extractOpenCodeProviderLimit,
  getOpenCodeAuthFilePath,
  parseProviderAuthStore,
} from './provider-metadata';
import { type ProviderAuthRecord, type ProviderMetadata } from './types';

/**
 * Providers whose quotas can be read with credentials stored on an attached V2 server, and the
 * integrations each one may use. Providers that need a login, file or process on the server's
 * machine must stay out: this host cannot tell whether its own belongs to the same account.
 */
const ATTACHED_QUOTA_INTEGRATIONS = new Map<string, readonly string[]>([
  ['openai', ['openai']],
  ['anthropic', ['anthropic']],
  ['github-copilot', ['github-copilot']],
  ['gemini', ['gemini', 'google']],
  ['google', ['google', 'gemini']],
  ['openrouter', ['openrouter']],
  ['zai', ['zai', 'zai-coding-plan']],
  ['zai-coding-plan', ['zai-coding-plan', 'zai']],
  ['minimax', ['minimax']],
  ['kimi-for-coding', ['kimi-for-coding']],
  ['ollama-cloud', ['ollama-cloud']],
  ['xai', ['xai']],
]);

type LastKnownGood = { status: AvailableProviderLimitStatus; credentialFingerprint?: string };

/**
 * Z.ai and Claude Agent quotas belong to the account, not to a model, workspace, or server run.
 * Snapshots are keyed by the polled Z.ai credential or the Claude account, so they stay valid when
 * those change and caches are cleared.
 */
class AccountQuotaState {
  readonly snapshots = new Map<string, LastKnownGood>();
  /** The last Z.ai catalog entry and verified credential per directory and provider. */
  readonly providers = new Map<string, { provider: ProviderMetadata; fingerprint?: string }>();
}

export class ProviderLimitService {
  private static readonly PROVIDER_LIMIT_CACHE_TTL_MS = {
    unsupported: 60_000,
    error: 15_000,
  } as const;
  private static readonly RATE_LIMIT_ERROR_CACHE_TTL_MS = 60_000;
  private static readonly MAX_RATE_LIMIT_ERROR_CACHE_TTL_MS = 60 * 60_000;
  private static readonly AUTH_FAILURE_BACKOFF_MS = 5 * 60_000;
  private static readonly MAX_AUTH_FAILURE_BACKOFF_MS = 60 * 60_000;
  // Z.ai also rejects and throttles valid credentials briefly, so it must be asked again soon.
  private static readonly ZAI_INITIAL_BACKOFF_MS = 60_000;
  private static readonly ZAI_MAX_BACKOFF_MS = 5 * 60_000;
  private static readonly ZAI_CATALOG_TIMEOUT_MS = 1_500;
  private static readonly PROVIDER_LIMIT_TIMEOUT_MS = 12_000;
  private static readonly CACHE_TTL_MS = 60_000;

  private readonly providerLimitCache = new Map<
    string,
    { expiresAt: number; promise: Promise<ProviderLimitStatus> }
  >();
  private readonly providerAuthFailureCache = new Map<
    string,
    { credentialFingerprint: string; note: string; retryAt: number; backoffMs: number }
  >();
  private readonly providerLastKnownGoodCache = new Map<string, LastKnownGood>();
  private readonly providerRateLimitBackoff = new Map<string, number>();
  private providerMetadataPromise: Promise<ProviderMetadata[]> | null = null;
  private providerMetadataFetchedAt = 0;
  private providerAuthStorePromise: Promise<Record<string, ProviderAuthRecord>> | null = null;
  private providerAuthStoreFetchedAt = 0;
  private providerSnapshotGeneration = 0;
  private disposed = false;
  private readonly observationOwner = Symbol('provider-limit');

  private readonly workspaceServices = new Map<string, ProviderLimitService>();

  constructor(
    private readonly server: Pick<OpenCodeServer, 'request'> &
      Partial<Pick<OpenCodeServer, 'apiVersion' | 'url' | 'isAttachOnly'>>,
    private readonly coordinator = new ProviderQuotaCoordinator(),
    private readonly directory?: string,
    private readonly onUpdate?: (update: ProviderLimitUpdate) => void,
    private readonly accountQuotas = new AccountQuotaState()
  ) {}

  clearCache() {
    this.coordinator.clearObservations(this.observationOwner);
    for (const service of this.workspaceServices.values()) service.dispose();
    this.workspaceServices.clear();
    this.providerSnapshotGeneration += 1;
    this.providerLimitCache.clear();
    this.providerAuthFailureCache.clear();
    this.providerLastKnownGoodCache.clear();
    this.providerRateLimitBackoff.clear();
    this.providerMetadataPromise = null;
    this.providerMetadataFetchedAt = 0;
    this.providerAuthStorePromise = null;
    this.providerAuthStoreFetchedAt = 0;
  }

  dispose() {
    this.disposed = true;
    for (const service of this.workspaceServices.values()) service.dispose();
    this.clearCache();
  }

  shouldClearCache(previous: ServerStatus, next: ServerStatus) {
    if (previous.state !== next.state) return true;
    if (previous.state === 'running' && next.state === 'running') {
      return previous.url !== next.url;
    }
    if (previous.state === 'error' && next.state === 'error') {
      return previous.message !== next.message;
    }
    return false;
  }

  get(
    providerID: string,
    modelID: string | null,
    directory?: string
  ): Promise<ProviderLimitStatus> {
    if (directory && directory !== this.directory) {
      let service = this.workspaceServices.get(directory);
      if (!service) {
        service = new ProviderLimitService(
          this.server,
          this.coordinator,
          directory,
          this.onUpdate,
          this.accountQuotas
        );
        this.workspaceServices.set(directory, service);
      }
      return service.get(providerID, modelID);
    }
    const cacheKey = `${providerID}:${modelID || ''}`;
    const now = Date.now();
    this.pruneExpiredProviderLimitCache(now);
    const cached = this.providerLimitCache.get(cacheKey);
    if (cached && cached.expiresAt > now) return cached.promise;

    const generation = this.providerSnapshotGeneration;
    let resolvedCredentialFingerprint: string | undefined;
    // Include catalogs and credentials in the optional deadline, not just the
    // provider poll. A quota refresh must settle before the bridge's slow warning.
    const loadPromise = withStartupDeadline(
      (signal) =>
        this.load(providerID, modelID, generation, signal, (fingerprint) => {
          resolvedCredentialFingerprint = fingerprint;
        }),
      ProviderLimitService.PROVIDER_LIMIT_TIMEOUT_MS,
      'Provider quota lookup'
      // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Promise rejection values are untrusted and narrowed before presentation.
    ).catch((error: unknown) =>
      this.withLastKnownGoodFallback(
        cacheKey,
        {
          providerID,
          modelID,
          status: 'error',
          source: 'provider',
          checkedAt: Date.now(),
          note: `Provider quota lookup failed: ${error instanceof Error ? error.message : String(error)}`,
        },
        resolvedCredentialFingerprint ?? this.getLastZaiFingerprint(providerID)
      )
    );
    const promise = loadPromise
      .then((result) => {
        const cachedEntry = this.providerLimitCache.get(cacheKey);
        if (!cachedEntry || cachedEntry.promise !== promise) return result.status;
        const retryAt =
          Date.now() +
          (result.shared ? 0 : this.getProviderLimitCacheTtl(cacheKey, result.ttlStatus));
        cachedEntry.expiresAt = retryAt;
        if (result.status.status === 'available' && result.ttlStatus.status === 'error') {
          cachedEntry.expiresAt = Math.min(
            cachedEntry.expiresAt,
            result.status.checkedAt + getProviderLimitRetentionMs(providerID)
          );
        }
        if (
          result.status.status === 'available' &&
          result.status.usageLimitResets?.stale &&
          result.status.usageLimitResets.checkedAt !== undefined
        ) {
          cachedEntry.expiresAt = Math.min(
            cachedEntry.expiresAt,
            result.status.usageLimitResets.checkedAt + PROVIDER_LIMIT_STALE_RETENTION_MS
          );
        }
        let status = result.status;
        if (isZaiProvider(providerID) && (status.status !== 'available' || status.stale)) {
          const authFailure = this.providerAuthFailureCache.get(providerID);
          status = {
            ...status,
            retryAt: isAuthFailureProviderStatus(result.ttlStatus)
              ? (authFailure?.retryAt ?? retryAt)
              : retryAt,
          };
        }
        if (
          isClaudeAgentProvider(providerID) &&
          status.status === 'available' &&
          status.stale &&
          status.retryAt === undefined
        )
          status = { ...status, retryAt };
        if (result.rememberLastKnownGood && status.status === 'available') {
          this.rememberLastKnownGood(cacheKey, {
            status,
            credentialFingerprint: result.credentialFingerprint,
          });
        }
        return status;
      })
      .catch((err) => {
        if (this.providerLimitCache.get(cacheKey)?.promise === promise) {
          this.providerLimitCache.delete(cacheKey);
        }
        throw err;
      });

    this.providerLimitCache.set(cacheKey, {
      expiresAt: now + ProviderLimitService.PROVIDER_LIMIT_TIMEOUT_MS,
      promise,
    });

    return promise;
  }

  private getProviderLimitCacheTtl(cacheKey: string, status: ProviderLimitStatus) {
    if (status.status !== 'error') {
      this.providerRateLimitBackoff.delete(cacheKey);
      if (isAuthFailureProviderStatus(status)) return 0;
      if (status.status === 'available')
        return getSuccessfulQuotaTtlMs(status.providerID, status.windows, Date.now());
      return ProviderLimitService.PROVIDER_LIMIT_CACHE_TTL_MS[status.status];
    }

    if (!isRateLimitedProviderError(status)) {
      this.providerRateLimitBackoff.delete(cacheKey);
      return ProviderLimitService.PROVIDER_LIMIT_CACHE_TTL_MS.error;
    }

    const previousBackoff = this.providerRateLimitBackoff.get(cacheKey);
    const nextBackoff = previousBackoff
      ? Math.min(
          previousBackoff * 2,
          isZaiProvider(status.providerID)
            ? ProviderLimitService.ZAI_MAX_BACKOFF_MS
            : ProviderLimitService.MAX_RATE_LIMIT_ERROR_CACHE_TTL_MS
        )
      : ProviderLimitService.RATE_LIMIT_ERROR_CACHE_TTL_MS;
    this.providerRateLimitBackoff.set(cacheKey, nextBackoff);
    return nextBackoff;
  }

  private pruneExpiredProviderLimitCache(now: number) {
    for (const [key, { status }] of this.providerLastKnownGoodCache) {
      if (now - status.checkedAt >= PROVIDER_LIMIT_STALE_RETENTION_MS) {
        this.providerLastKnownGoodCache.delete(key);
      }
    }
    for (const [key, { status }] of this.accountQuotas.snapshots) {
      if (!getRetainedProviderLimit(status, now)) this.accountQuotas.snapshots.delete(key);
    }
    for (const [key, entry] of this.providerLimitCache.entries()) {
      if (entry.expiresAt <= now) {
        this.providerLimitCache.delete(key);
      }
    }
  }

  private rememberLastKnownGood(cacheKey: string, snapshot: LastKnownGood) {
    const { providerID, checkedAt } = snapshot.status;
    if (!retainsAccountQuota(providerID)) {
      this.providerLastKnownGoodCache.set(cacheKey, snapshot);
      return;
    }
    const fingerprint = snapshot.credentialFingerprint;
    if (!fingerprint) return;
    // Models poll separately, so an older poll can finish last.
    const previous = this.accountQuotas.snapshots.get(fingerprint);
    if (previous && previous.status.checkedAt > checkedAt) return;
    this.accountQuotas.snapshots.set(fingerprint, snapshot);
  }

  private getZaiProviderKey(providerID: string) {
    return JSON.stringify([this.directory ?? null, providerID]);
  }

  private getLastZaiFingerprint(providerID: string) {
    return this.accountQuotas.providers.get(this.getZaiProviderKey(providerID))?.fingerprint;
  }

  /** Quota polls need only credentials, so a stalled OpenCode catalog must not stop them. */
  private async getZaiProviders(providerID: string, signal: AbortSignal) {
    const key = this.getZaiProviderKey(providerID);
    const known = this.accountQuotas.providers.get(key);
    let providers: ProviderMetadata[];
    try {
      providers = known
        ? await withStartupDeadline(
            (catalogSignal) => this.getProviderMetadata(true, catalogSignal),
            ProviderLimitService.ZAI_CATALOG_TIMEOUT_MS,
            'Provider catalog',
            signal
          )
        : await this.getProviderMetadata(true, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (!known) throw error;
      return [known.provider];
    }
    signal.throwIfAborted();
    const provider = providers.find((item) => item.id === providerID);
    if (provider) this.accountQuotas.providers.set(key, { ...known, provider });
    else this.accountQuotas.providers.delete(key);
    return providers;
  }

  private async load(
    providerID: string,
    modelID: string | null,
    generation: number,
    signal: AbortSignal,
    onIdentityResolved: (fingerprint: string) => void
  ): Promise<ProviderLimitLoadResult> {
    const cacheKey = `${providerID}:${modelID || ''}`;
    this.coordinator.clearObservations(
      this.observationOwner,
      JSON.stringify([this.directory ?? null, providerID, modelID])
    );
    const checkedAt = Date.now();
    const attached = this.server.isAttachOnly === true;
    const attachedOpenAI = attached && this.server.apiVersion === 2 && providerID === 'openai';
    if (attached && this.server.apiVersion !== 2) {
      return createProviderLimitLoadResult({
        providerID,
        modelID,
        status: 'unsupported',
        source: 'provider',
        checkedAt,
        note: 'Provider quota checks need server-side credentials and are not supported in attach-only mode. Check usage with your provider or on the OpenCode server host.',
      });
    }
    // Provider limits are best-effort metadata: no failure in this subsystem
    // may surface as a rejected request. Metadata and adapter errors are
    // contained into `error` statuses so callers always get a renderable
    // result and last-known-good fallback still applies.
    let providers: ProviderMetadata[];
    const canCoordinate = [
      'openrouter',
      'openai',
      'anthropic',
      'claude-agent',
      'varro-claude',
    ].includes(providerID);
    try {
      providers = isZaiProvider(providerID)
        ? await this.getZaiProviders(providerID, signal)
        : await this.getProviderMetadata(canCoordinate, signal);
      signal.throwIfAborted();
    } catch (err) {
      signal.throwIfAborted();
      return createProviderLimitLoadResult({
        providerID,
        modelID,
        status: 'error',
        source: 'opencode',
        checkedAt,
        note: `Failed to load provider metadata: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    const provider = providers.find((item) => item.id === providerID);
    const usesConsole =
      this.server.apiVersion === 2 &&
      (providerID === 'opencode' ||
        providerID === 'opencode-go' ||
        provider?.integrationID === 'opencode');

    if (usesConsole) {
      try {
        const response = asRecord(
          await this.server.request('GET', '/api/experimental/usage/limits', undefined, {
            directory: this.directory,
            signal,
            maxResponseBytes: 1024 * 1024,
          })
        );
        signal.throwIfAborted();
        if (response?.data === null)
          return createProviderLimitLoadResult({
            providerID,
            modelID,
            checkedAt,
            source: 'opencode',
            status: 'unsupported',
            note: 'This OpenCode location is not signed in to a Console workspace.',
          });
        return this.withLastKnownGoodFallback(
          cacheKey,
          projectOpenCodeUsageLimits(response?.data, providerID, modelID, checkedAt)
        );
      } catch (error) {
        signal.throwIfAborted();
        // A missing location is also a 404, but must never switch credential owners.
        // Only the generic missing-route response permits the old local adapter.
        if (!(error instanceof Error && /^404 Not found$/i.test(error.message)))
          return this.withLastKnownGoodFallback(cacheKey, {
            providerID,
            modelID,
            checkedAt,
            source: 'opencode',
            status: 'error',
            note: `OpenCode Console limits failed: ${error instanceof Error ? error.message : String(error)}`,
          });
      }
    }
    // A Console-routed provider does not use its own stored credential.
    if (
      attached &&
      !attachedOpenAI &&
      (usesConsole || !ATTACHED_QUOTA_INTEGRATIONS.has(providerID))
    )
      return createProviderLimitLoadResult({
        providerID,
        modelID,
        checkedAt,
        status: 'unsupported',
        source: 'provider',
        note: 'Quota checks for this provider are not supported in attach-only mode. Check usage with your provider or on the OpenCode server host.',
      });

    if (!provider) {
      if (generation === this.providerSnapshotGeneration) {
        this.providerRateLimitBackoff.delete(`${providerID}:${modelID || ''}`);
      }
      return createProviderLimitLoadResult({
        providerID,
        modelID,
        status: 'error',
        source: 'opencode',
        checkedAt,
        note: 'Provider not found in OpenCode config',
      });
    }

    const cachedAuthFailure = this.providerAuthFailureCache.get(provider.id);
    let authStore: Record<string, ProviderAuthRecord>;
    try {
      authStore = await this.readProviderAuthStore(
        providerID,
        canCoordinate || isZaiProvider(providerID) || Boolean(cachedAuthFailure),
        signal
      );
      signal.throwIfAborted();
    } catch {
      signal.throwIfAborted();
      const status: ProviderLimitStatus = {
        providerID,
        modelID,
        status: 'error',
        source: 'provider',
        checkedAt,
        note: 'Failed to read active OpenCode provider credentials',
      };
      return isZaiProvider(providerID)
        ? this.withLastKnownGoodFallback(cacheKey, status, this.getLastZaiFingerprint(providerID))
        : createProviderLimitLoadResult(status);
    }
    if (attachedOpenAI && authStore.openai?.type !== 'oauth') {
      return createProviderLimitLoadResult({
        providerID,
        modelID,
        status: 'unsupported',
        source: 'provider',
        checkedAt,
        note: 'OpenAI subscription limits require an active Codex OAuth connection on the OpenCode server.',
      });
    }
    const credentialFingerprint = isZaiProvider(providerID)
      ? getZaiCredentialFingerprint(provider, authStore)
      : getProviderCredentialFingerprint(provider, authStore);
    onIdentityResolved(credentialFingerprint);
    if (isZaiProvider(providerID)) {
      this.accountQuotas.providers.set(this.getZaiProviderKey(providerID), {
        provider,
        fingerprint: credentialFingerprint,
      });
    }
    if (!canCoordinate && cachedAuthFailure) {
      if (
        cachedAuthFailure.credentialFingerprint === credentialFingerprint &&
        cachedAuthFailure.retryAt > Date.now()
      ) {
        const status = unsupportedProviderStatus(
          provider.id,
          modelID,
          checkedAt,
          cachedAuthFailure.note
        );
        if (isZaiProvider(providerID)) {
          status.failureKind = 'authentication';
          return this.withLastKnownGoodFallback(cacheKey, status, credentialFingerprint);
        }
        return createProviderLimitLoadResult(status);
      }
      // Retain expired entries so only an actual rejection advances the backoff.
      if (
        cachedAuthFailure.credentialFingerprint !== credentialFingerprint &&
        generation === this.providerSnapshotGeneration &&
        this.providerAuthFailureCache.get(provider.id) === cachedAuthFailure
      ) {
        this.providerAuthFailureCache.delete(provider.id);
      }
    }

    let providerLimit: ProviderLimitStatus | null;
    let shared = false;
    let loading = true;
    // Claude quotas follow the account that was polled, so none are retained after signing out.
    let retentionFingerprint = isClaudeAgentProvider(providerID)
      ? undefined
      : credentialFingerprint;
    try {
      providerLimit = await fetchProviderLimitFromAdapter({
        provider,
        authStore,
        modelID,
        checkedAt,
        signal,
        serverCredentialsOnly: attached,
        coordinate: async (identity, poll, observation) => {
          signal.throwIfAborted();
          const token = JSON.stringify(identity);
          const accountID = observation?.accountID;
          if (isClaudeAgentProvider(providerID)) {
            retentionFingerprint = fingerprintSecret(
              JSON.stringify([providerID, accountID ?? token])
            );
            onIdentityResolved(retentionFingerprint);
          }
          if (process.platform === 'win32') return poll();
          shared = true;
          const status = await this.coordinator.get(
            token,
            modelID,
            poll,
            providerID,
            accountID === undefined
              ? undefined
              : {
                  id: accountID,
                  isCurrent: async () =>
                    (await observation?.isIdentityCurrent?.(authStore)) ?? true,
                }
          );
          const canObserve =
            this.onUpdate &&
            observation?.enabled !== false &&
            (!observation?.isIdentityCurrent || (await observation.isIdentityCurrent(authStore)));
          if (
            this.onUpdate &&
            canObserve &&
            !signal.aborted &&
            loading &&
            !this.disposed &&
            generation === this.providerSnapshotGeneration
          ) {
            this.coordinator.observe(
              this.observationOwner,
              JSON.stringify([this.directory ?? null, providerID, modelID]),
              token,
              status,
              async (next, isCurrent) => {
                const metadataPromise = this.providerMetadataPromise;
                const currentProviders = await metadataPromise;
                const currentAuth = await this.readProviderAuthStore(providerID, true);
                const currentProvider = currentProviders?.find((item) => item.id === providerID);
                const identityCurrent = observation?.isIdentityCurrent
                  ? await observation.isIdentityCurrent(currentAuth)
                  : true;
                if (
                  !identityCurrent ||
                  !currentProvider ||
                  metadataPromise !== this.providerMetadataPromise ||
                  !isCurrent() ||
                  this.disposed ||
                  generation !== this.providerSnapshotGeneration ||
                  credentialFingerprint !==
                    getProviderCredentialFingerprint(currentProvider, currentAuth)
                )
                  return false;
                const planName = observation?.planName;
                this.onUpdate?.({
                  directory: this.directory ?? null,
                  status: next.status === 'available' && planName ? { ...next, planName } : next,
                });
                return true;
              },
              accountID
            );
          }
          return status;
        },
        // V2 owns OAuth rotation and has no API for replacing credential secrets.
        setProviderAuth:
          this.server.apiVersion === 2
            ? undefined
            : async (id, auth) => {
                signal.throwIfAborted();
                await this.server.request('PUT', `/auth/${encodeURIComponent(id)}`, auth, {
                  directory: this.directory,
                  signal,
                });
              },
      });
      signal.throwIfAborted();
    } catch (err) {
      signal.throwIfAborted();
      providerLimit = {
        providerID,
        modelID,
        status: 'error',
        source: 'provider',
        checkedAt,
        note: `Provider limit adapter failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (providerLimit?.status === 'unsupported' && providerLimit.codexLoginRequired) {
      providerLimit = {
        ...providerLimit,
        codexLoginRequired: {
          // Credential IDs survive token rotation and server restarts; never expose them to the UI.
          connectionID: fingerprintSecret(providerLimit.codexLoginRequired.connectionID),
        },
      };
    }
    loading = false;
    if (shared && providerLimit) {
      // Shared freshness and credential identity must not be hidden by local caches.
      // Claude quotas are remembered only for lookups that time out before reaching shared data.
      const fresh = providerLimit.status === 'available' && !providerLimit.stale;
      return {
        ...createProviderLimitLoadResult(providerLimit, isClaudeAgentProvider(providerID) && fresh),
        shared: true,
        credentialFingerprint: retentionFingerprint,
      };
    }
    if (providerLimit && generation === this.providerSnapshotGeneration) {
      const currentAuthFailure = this.providerAuthFailureCache.get(provider.id);
      if (
        isZaiProvider(providerID) &&
        providerLimit.status === 'available' &&
        currentAuthFailure &&
        currentAuthFailure !== cachedAuthFailure &&
        currentAuthFailure.credentialFingerprint === credentialFingerprint
      ) {
        return this.withLastKnownGoodFallback(
          cacheKey,
          {
            ...unsupportedProviderStatus(provider.id, modelID, checkedAt, currentAuthFailure.note),
            failureKind: 'authentication',
            retryAt: currentAuthFailure.retryAt,
          },
          credentialFingerprint
        );
      }
      if (isAuthFailureProviderStatus(providerLimit)) {
        if (isZaiProvider(providerID)) {
          providerLimit = { ...providerLimit, failureKind: 'authentication' };
          for (const key of this.providerLimitCache.keys()) {
            if (key !== cacheKey && key.startsWith(`${providerID}:`)) {
              this.providerLimitCache.delete(key);
            }
          }
        }
        const [initialBackoffMs, maxBackoffMs] = isZaiProvider(providerID)
          ? [ProviderLimitService.ZAI_INITIAL_BACKOFF_MS, ProviderLimitService.ZAI_MAX_BACKOFF_MS]
          : [
              ProviderLimitService.AUTH_FAILURE_BACKOFF_MS,
              ProviderLimitService.MAX_AUTH_FAILURE_BACKOFF_MS,
            ];
        const backoffMs =
          currentAuthFailure?.credentialFingerprint === credentialFingerprint
            ? Math.min(currentAuthFailure.backoffMs * 2, maxBackoffMs)
            : initialBackoffMs;
        this.providerAuthFailureCache.set(provider.id, {
          credentialFingerprint,
          note: providerLimit.note,
          retryAt: Date.now() + backoffMs,
          backoffMs,
        });
      } else if (providerLimit.status === 'available' && currentAuthFailure === cachedAuthFailure) {
        this.providerAuthFailureCache.delete(provider.id);
      }
    }
    if (providerLimit) {
      return this.withLastKnownGoodFallback(
        cacheKey,
        {
          ...providerLimit,
          checkedAt: providerLimit.status === 'available' ? providerLimit.checkedAt : checkedAt,
        },
        retentionFingerprint
      );
    }

    const direct = extractOpenCodeProviderLimit(provider, modelID, checkedAt);
    if (direct) return createProviderLimitLoadResult(direct, true);

    try {
      const rawConsole = await this.server.request('GET', '/experimental/console', undefined, {
        directory: this.directory,
        signal,
      });
      signal.throwIfAborted();
      const consoleLimit = extractOpenCodeConsoleLimit(rawConsole, providerID, modelID, checkedAt);
      if (consoleLimit) return createProviderLimitLoadResult(consoleLimit, true);
    } catch {
      signal.throwIfAborted();
    }

    return createProviderLimitLoadResult({
      providerID,
      modelID,
      status: 'unsupported',
      source: 'provider',
      checkedAt,
      note: 'No zero-cost provider quota endpoint is known for this provider',
    });
  }

  private withLastKnownGoodFallback(
    cacheKey: string,
    status: ProviderLimitStatus,
    credentialFingerprint?: string
  ): ProviderLimitLoadResult {
    const byAccount = retainsAccountQuota(status.providerID);
    const previous = byAccount
      ? this.accountQuotas.snapshots.get(credentialFingerprint ?? '')
      : this.providerLastKnownGoodCache.get(cacheKey);
    const resets = previous?.status.usageLimitResets;
    const resetCheckedAt = resets?.checkedAt ?? previous?.status.checkedAt;
    const retainedResets =
      resets &&
      resetCheckedAt !== undefined &&
      Date.now() - resetCheckedAt < PROVIDER_LIMIT_STALE_RETENTION_MS &&
      (credentialFingerprint === undefined ||
        credentialFingerprint === previous?.credentialFingerprint)
        ? { ...resets, checkedAt: resetCheckedAt, stale: true }
        : undefined;
    if (status.status === 'available') {
      if (
        status.usageLimitResetsUnavailable &&
        credentialFingerprint !== undefined &&
        credentialFingerprint === previous?.credentialFingerprint &&
        retainedResets
      ) {
        status = { ...status, usageLimitResets: retainedResets };
      }
      return { ...createProviderLimitLoadResult(status, true), credentialFingerprint };
    }
    if (
      (status.status !== 'error' || status.source !== 'provider') &&
      !(byAccount && isAuthFailureProviderStatus(status))
    ) {
      return createProviderLimitLoadResult(status);
    }

    let lastKnownGood = previous?.status;
    if (lastKnownGood && byAccount)
      lastKnownGood = getRetainedProviderLimit(lastKnownGood, Date.now()) ?? undefined;
    if (
      !lastKnownGood ||
      Date.now() - lastKnownGood.checkedAt >= getProviderLimitRetentionMs(status.providerID)
    )
      return createProviderLimitLoadResult(status);

    const fallback = {
      ...lastKnownGood,
      modelID: status.modelID,
      note: formatLastKnownGoodNote(lastKnownGood.note, status.note),
    };
    if (byAccount) fallback.stale = true;
    if (retainedResets) fallback.usageLimitResets = retainedResets;
    else delete fallback.usageLimitResets;
    return {
      status: fallback,
      ttlStatus: status,
    };
  }

  /** Reads an attached server's active accounts, never this host's database or login files. */
  private async readAttachedAuthStore(providerID: string, signal?: AbortSignal) {
    const response = asRecord(
      await this.server.request('GET', '/api/credential', undefined, { signal })
    );
    if (!Array.isArray(response?.data)) {
      throw new Error('Invalid OpenCode V2 credential response');
    }
    // Keep only this provider's accounts, so changes to others do not invalidate its quotas.
    const integrations = ATTACHED_QUOTA_INTEGRATIONS.get(providerID) ?? [];
    const active = response.data.flatMap((item) => {
      const entry = asRecord(item);
      const value = asRecord(entry?.value);
      const integrationID = integrations.find((id) => id === entry?.integrationID);
      if (!value || !integrationID || entry?.active !== true) return [];
      const metadata = asRecord(value.metadata);
      const auth = {
        ...value,
        type: value.type === 'key' ? 'api' : value.type,
        credentialID: entry.id,
        accountId: metadata?.accountID ?? metadata?.accountId,
      };
      return [[integrationID, auth] as const];
    });
    return parseProviderAuthStore(JSON.stringify(Object.fromEntries(active)));
  }

  private async readProviderAuthStore(
    providerID: string,
    forceFresh = false,
    signal?: AbortSignal
  ) {
    if (this.server.isAttachOnly && this.server.apiVersion === 2)
      return this.readAttachedAuthStore(providerID, signal);
    const now = Date.now();
    if (
      !forceFresh &&
      this.providerAuthStorePromise &&
      now - this.providerAuthStoreFetchedAt < ProviderLimitService.CACHE_TTL_MS
    ) {
      return this.providerAuthStorePromise;
    }

    const generation = this.providerSnapshotGeneration;
    const promise = (async () => {
      if (this.server.apiVersion === 2) {
        const hostname = this.server.url ? new URL(this.server.url).hostname : '';
        if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname)) {
          throw new Error('OpenCode V2 credentials are only available for local servers');
        }
        return readOpenCodeV2AuthStore();
      }
      try {
        const raw = await fs.readFile(getOpenCodeAuthFilePath(), 'utf-8');
        return parseProviderAuthStore(raw);
      } catch {
        return {};
      }
    })();

    if (generation === this.providerSnapshotGeneration) {
      this.providerAuthStoreFetchedAt = now;
      this.providerAuthStorePromise = promise;
    }
    const abandon = () => {
      if (this.providerAuthStorePromise === promise) {
        this.providerAuthStorePromise = null;
        this.providerAuthStoreFetchedAt = 0;
      }
    };
    signal?.addEventListener('abort', abandon, { once: true });
    void promise.then(
      () => signal?.removeEventListener('abort', abandon),
      () => signal?.removeEventListener('abort', abandon)
    );
    return promise;
  }

  private async getProviderMetadata(forceFresh = false, signal?: AbortSignal) {
    const now = Date.now();
    if (
      !forceFresh &&
      this.providerMetadataPromise &&
      now - this.providerMetadataFetchedAt < ProviderLimitService.CACHE_TTL_MS
    ) {
      return this.providerMetadataPromise;
    }

    const generation = this.providerSnapshotGeneration;
    const promise = (async () => {
      const rawConfig = (await this.server.request('GET', '/config/providers', undefined, {
        directory: this.directory,
        signal,
      })) as unknown;
      signal?.throwIfAborted();
      const config = asRecord(rawConfig);
      return Array.isArray(config?.providers)
        ? config.providers.filter((item): item is ProviderMetadata => Boolean(asRecord(item)))
        : [];
    })().catch((err) => {
      if (
        generation === this.providerSnapshotGeneration &&
        this.providerMetadataPromise === promise
      ) {
        this.providerMetadataPromise = null;
        this.providerMetadataFetchedAt = 0;
      }
      throw err;
    });

    if (generation === this.providerSnapshotGeneration) {
      this.providerMetadataFetchedAt = now;
      this.providerMetadataPromise = promise;
    }
    const abandon = () => {
      if (this.providerMetadataPromise === promise) {
        this.providerMetadataPromise = null;
        this.providerMetadataFetchedAt = 0;
      }
    };
    signal?.addEventListener('abort', abandon, { once: true });
    void promise.then(
      () => signal?.removeEventListener('abort', abandon),
      () => signal?.removeEventListener('abort', abandon)
    );
    return promise;
  }
}

type AvailableProviderLimitStatus = Extract<ProviderLimitStatus, { status: 'available' }>;

type ProviderLimitLoadResult = {
  shared?: boolean;
  status: ProviderLimitStatus;
  ttlStatus: ProviderLimitStatus;
  rememberLastKnownGood?: boolean;
  credentialFingerprint?: string;
};

function createProviderLimitLoadResult(
  status: ProviderLimitStatus,
  rememberLastKnownGood = false
): ProviderLimitLoadResult {
  return {
    status,
    ttlStatus: status,
    rememberLastKnownGood: rememberLastKnownGood && status.status === 'available',
  };
}

function isRateLimitedProviderError(status: ProviderLimitStatus) {
  return status.status === 'error' && /\b429\b/.test(status.note);
}

function isAuthFailureProviderStatus(
  status: ProviderLimitStatus
): status is ProviderLimitStatus & { status: 'unsupported'; note: string } {
  return (
    status.status === 'unsupported' &&
    (status.failureKind === 'authentication' || /rejected credentials/i.test(status.note))
  );
}

function unsupportedProviderStatus(
  providerID: string,
  modelID: string | null,
  checkedAt: number,
  note: string
): Extract<ProviderLimitStatus, { status: 'unsupported' | 'error' }> {
  return {
    providerID,
    modelID,
    status: 'unsupported',
    source: 'provider',
    checkedAt,
    note,
  };
}

function formatLastKnownGoodNote(previousNote: string | undefined, errorNote: string) {
  const fallbackNote = `${LAST_SUCCESSFUL_QUOTA_SNAPSHOT_NOTE} because the latest provider poll failed: ${errorNote}`;
  return previousNote ? `${previousNote}. ${fallbackNote}` : fallbackNote;
}

function serializeProviderAuthStore(authStore: Record<string, ProviderAuthRecord>) {
  return JSON.stringify(
    Object.entries(authStore)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([providerID, auth]) =>
        auth.type === 'oauth'
          ? [
              providerID,
              auth.type,
              fingerprintSecret(auth.access),
              fingerprintSecret(auth.refresh || ''),
              auth.expires || 0,
              fingerprintSecret(auth.accountId || ''),
              auth.methodID || '',
              auth.credentialID || '',
            ]
          : [providerID, auth.type, fingerprintSecret(auth.key)]
      )
  );
}

function getProviderCredentialFingerprint(
  provider: ProviderMetadata,
  authStore: Record<string, ProviderAuthRecord>
) {
  return JSON.stringify({
    providerID: provider.id,
    authStore: JSON.parse(serializeProviderAuthStore(authStore)) as unknown,
    apiKey: fingerprintSecret(getProviderApiKey(provider)),
  });
}

/** Only the polled token matters. Other providers rotating theirs must not discard Z.ai quotas. */
function getZaiCredentialFingerprint(
  provider: ProviderMetadata,
  authStore: Record<string, ProviderAuthRecord>
) {
  return JSON.stringify([
    provider.id,
    fingerprintSecret(resolveZaiAuthToken(provider, authStore) ?? ''),
  ]);
}

function fingerprintSecret(value: string) {
  if (!value) return '';
  return createHash('sha256').update(value).digest('hex');
}

function getProviderApiKey(provider: ProviderMetadata) {
  const apiKey = asRecord(provider.options)?.apiKey;
  return typeof apiKey === 'string' ? apiKey.trim() : '';
}
