/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- REST payloads are untrusted and validated against endpoint contracts before use. */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Endpoint assertions follow route-specific runtime validation. */
import type { SessionDiffSummary, SessionStepFiles } from '../../shared/protocol';
import { normalizeWorkspaceIdentity } from '../../shared/workspace-path';
import type { LocalSessionSummaryData } from '../local-session-summary';
import { sessionSummary } from '../session-summary';
import { SessionSummaryCooldowns } from '../session-summary-cooldowns';
import { addOwnSteps } from '../session-own-steps';
import { readShellEdits } from '../session-shell-edits';
import {
  combineSessionStepFiles,
  createStepFilesBudget,
  isStepFilesBudgetSpent,
  readV1SessionStepRecord,
  reserveDiscoveryBudget,
  splitStepFilesBudget,
  STEP_FILES_API_STOP_MS,
  STEP_FILES_MAX_API_CHILD_ROWS,
  STEP_FILES_MAX_API_SESSIONS,
  STEP_FILES_SMALL_CHILD_PAGE,
  type SessionStepRecord,
  type StepSession,
  type StepFilesBudget,
} from '../session-step-files';
import { logger } from '../logger';
import { OpenCodeResponseTooLargeError } from '../open-code-transport';
import { asRecord } from '../sidebar-provider-utils';
import { FULL_SESSION_LIST_PATH } from '../util/session-list';
import { UNCHANGED_CATALOG_MAX_AGE_MS } from '../workspace-session-status-coordinator';
import { projectSummaryDiffs } from '../util/summary-projection';
import type { RestProxyCallbacks } from './types';
import type { SessionCatalog } from './session-catalog';
import {
  SESSION_MESSAGE_RESPONSE_MAX_BYTES,
  SESSION_MESSAGE_FALLBACK_MAX_BYTES,
} from './session-catalog';
import { readUntilStopped, collectDescendantSessions, mapWithConcurrency } from './session-utils';
import type { RequestScope } from './request-context';

const SESSION_SUMMARY_DESCENDANT_CONCURRENCY = 4;

const SESSION_SUMMARY_CACHE_TTL_MS = 2_000;

const SESSION_SUMMARY_CACHE_LIMIT = 200;

type SessionSummaryCacheEntry = {
  pending: boolean;
  expiresAt: number;
  request: Promise<SessionDiffSummary>;
};

function parseStepSession(value: unknown): StepSession | null {
  const info = asRecord(value);
  if (typeof info?.id !== 'string') return null;
  const session: StepSession = { id: info.id };
  const created = asRecord(info.time)?.created;
  const revertID = asRecord(info.revert)?.messageID;
  if (typeof created === 'number') session.createdAt = created;
  if (typeof revertID === 'string') session.revertID = revertID;
  return session;
}

export class SessionDetails {
  private sessionSummaryListRequests = new Map<
    string,
    { startedAt: number; revision: number | undefined; request: Promise<unknown> }
  >();

  private sessionSummaryRequests = new Map<string, SessionSummaryCacheEntry>();
  private readonly limitedHistories = new SessionSummaryCooldowns();

  private activeSessionSummaryDescendantRequests = 0;

  private sessionSummaryDescendantWaiters: Array<() => void> = [];
  constructor(
    private readonly callbacks: RestProxyCallbacks,
    private readonly scope: RequestScope,
    private readonly catalog: SessionCatalog
  ) {}

  async readSessionStepFiles(sessionID: string, signal?: AbortSignal): Promise<SessionStepFiles> {
    const local = await this.callbacks.readLocalSessionStepRecords?.(sessionID);
    if (local) {
      // Varro's hidden helper sessions are not subagents of the chat.
      const visible = local.filter(
        (record) => record.id === sessionID || !this.catalog.isHiddenSession(record.id)
      );
      return addOwnSteps(sessionID, visible, await combineSessionStepFiles(sessionID, visible));
    }
    const budget = createStepFilesBudget();
    const discovery = reserveDiscoveryBudget(budget);
    const stop = AbortSignal.timeout(STEP_FILES_API_STOP_MS);
    const readSignal = signal ? AbortSignal.any([signal, stop]) : stop;
    const unread = (id: string): SessionStepRecord => ({ id, unread: true });
    const [root, tree] = await Promise.all([
      readUntilStopped(stop, unread(sessionID), () =>
        this.requestSessionStepRecord({ id: sessionID }, budget, readSignal)
      ),
      this.readStepFilesDescendants(sessionID, discovery, readSignal).then((found) => {
        // Most chats have few subagents, so the root can still use the rest of this part.
        budget.bytes += discovery.bytes;
        return found;
      }),
    ]);
    if (tree.truncated) root.truncated = true;
    // Without the list, the root can have subagents even though it ran no shell command.
    if (tree.unknown && !root.ranShell) delete root.ranShell;
    // Each reader owns a share, so concurrent reads stay within one budget for the whole tree.
    const readers = splitStepFilesBudget(
      budget,
      Math.min(SESSION_SUMMARY_DESCENDANT_CONCURRENCY, Math.max(1, tree.sessions.length))
    );
    const records: SessionStepRecord[] = [];
    let next = 0;
    await Promise.all(
      readers.map(async (share) => {
        while (next < tree.sessions.length) {
          const index = next++;
          const session = tree.sessions[index]!;
          const record = isStepFilesBudgetSpent(share)
            ? unread(session.id)
            : await readUntilStopped(stop, unread(session.id), () =>
                this.requestSessionStepRecord(session, share, readSignal)
              );
          records[index] = {
            ...record,
            parentID: session.parentID,
            createdAt: session.createdAt,
          };
        }
      })
    );
    const all = [root, ...records];
    const result = await combineSessionStepFiles(
      sessionID,
      all,
      // An attach-only server keeps its snapshots elsewhere, even if this host has a similar store.
      this.callbacks.server.isAttachOnly ? null : undefined
    );
    return addOwnSteps(sessionID, all, result);
  }

  /** Lists children by parent because a subagent can run in another folder than its parent. */
  private async readStepFilesDescendants(
    rootID: string,
    budget: StepFilesBudget,
    signal: AbortSignal
  ): Promise<{ sessions: StepSession[]; truncated: boolean; unknown: boolean }> {
    // One hanging list must not use the time for reading the subagents that were found.
    const stop = AbortSignal.timeout(Math.max(0, Math.round(budget.deadline - Date.now())));
    const readSignal = AbortSignal.any([signal, stop]);
    const canPage = this.callbacks.server.apiVersion === 2;
    const sessions: StepSession[] = [];
    const seen = new Set([rootID]);
    const unfinished = new Set<string>();
    let rows = STEP_FILES_MAX_API_CHILD_ROWS;
    let queue: Array<{ id: string; cursor?: string; limit: number }> = [
      { id: rootID, limit: Infinity },
    ];
    while (queue.length > 0) {
      const free = Math.min(STEP_FILES_MAX_API_SESSIONS - sessions.length, rows);
      if (free <= 0 || budget.bytes <= 0 || Date.now() >= budget.deadline) break;
      // Concurrent parents split what is left, so one with many children cannot use it all.
      const batch = queue.splice(0, Math.min(SESSION_SUMMARY_DESCENDANT_CONCURRENCY, free));
      const shares = splitStepFilesBudget(budget, batch.length);
      const pages = await Promise.all(
        batch.map((parent, index) =>
          readUntilStopped(stop, null, () =>
            this.requestStepFilesChildren(
              parent.id,
              Math.min(parent.limit, Math.floor(free / batch.length)),
              parent.cursor,
              shares[index]!,
              readSignal
            )
          )
        )
      );
      budget.bytes = shares.reduce((bytes, share) => bytes + share.bytes, 0);
      const unfinishedParents: typeof queue = [];
      for (const [index, page] of pages.entries()) {
        const parent = batch[index]!;
        if (page === 'too-large' && canPage && parent.limit > STEP_FILES_SMALL_CHILD_PAGE) {
          unfinishedParents.push({ ...parent, limit: STEP_FILES_SMALL_CHILD_PAGE });
          continue;
        }
        if (page === null || page === 'too-large') {
          unfinished.add(parent.id);
          continue;
        }
        rows -= page.data.length;
        this.catalog.observeInternalHelperSessions(page.data);
        for (const value of page.data) {
          const session = parseStepSession(value);
          // Varro's hidden helper sessions are not subagents of the chat.
          if (!session || seen.has(session.id) || this.catalog.isHiddenSession(session.id))
            continue;
          // V1 returns all children at once.
          if (sessions.length >= STEP_FILES_MAX_API_SESSIONS) {
            unfinished.add(parent.id);
            break;
          }
          seen.add(session.id);
          sessions.push({ ...session, parentID: parent.id });
          queue.push({ id: session.id, limit: Infinity });
        }
        if (page.nextCursor) unfinishedParents.push({ ...parent, cursor: page.nextCursor });
      }
      // Direct children come before their own subagents.
      queue = [...unfinishedParents, ...queue];
    }
    for (const parent of queue) unfinished.add(parent.id);
    return { sessions, truncated: unfinished.size > 0, unknown: unfinished.has(rootID) };
  }

  private async requestStepFilesChildren(
    parentID: string,
    limit: number,
    cursor: string | undefined,
    budget: StepFilesBudget,
    signal: AbortSignal
  ): Promise<{ data: unknown[]; nextCursor?: string } | 'too-large'> {
    let path = `/session/${encodeURIComponent(parentID)}/children`;
    let maxResponseBytes = budget.bytes;
    if (this.callbacks.server.apiVersion === 2) {
      const query = new URLSearchParams({ limit: String(limit) });
      if (cursor) query.set('cursor', cursor);
      path += `?${query}`;
      // Keep enough for a smaller page when this one is too large.
      if (limit > STEP_FILES_SMALL_CHILD_PAGE) maxResponseBytes = Math.ceil(budget.bytes / 2);
    }
    let response: unknown;
    try {
      response = await this.scope.request('GET', path, undefined, {
        captureNextCursor: true,
        maxResponseBytes,
        // Annotations are added to what was received.
        maxProjectedResponseBytes: Infinity,
        stepFilesBudget: budget,
        signal,
      });
    } catch (error) {
      if (error instanceof OpenCodeResponseTooLargeError) return 'too-large';
      throw error;
    }
    const page = asRecord(response);
    if (!Array.isArray(page?.data)) throw new Error('Invalid OpenCode child session list');
    return {
      data: page.data,
      nextCursor: typeof page.nextCursor === 'string' ? page.nextCursor : undefined,
    };
  }

  private async requestSessionStepRecord(
    session: StepSession,
    budget: StepFilesBudget,
    signal: AbortSignal
  ): Promise<SessionStepRecord> {
    const path = `/session/${encodeURIComponent(session.id)}`;
    const options = { stepFilesBudget: budget, signal };
    let current: StepSession | null;
    try {
      if (this.callbacks.server.apiVersion === 2) {
        return (await this.scope.request('GET', `${path}/step-files`, undefined, {
          ...options,
          // The budget limits what is read; absolute paths can make the record larger than that.
          maxProjectedResponseBytes: Infinity,
        })) as SessionStepRecord;
      }
      // The child list can be older than a rewind.
      current = parseStepSession(await this.scope.request('GET', path, undefined, options));
    } catch (error) {
      if (!(error instanceof OpenCodeResponseTooLargeError)) throw error;
      // What is left cannot even hold the session itself.
      return { id: session.id, unread: true };
    }
    return readV1SessionStepRecord(
      current ?? session,
      async (cursor, limit, maxResponseBytes) => {
        const query = new URLSearchParams({ limit: String(limit) });
        if (cursor) query.set('before', cursor);
        const response = await this.scope.request('GET', `${path}/message?${query}`, undefined, {
          ...options,
          captureNextCursor: true,
          maxResponseBytes,
        });
        const page = asRecord(response);
        return {
          data: page?.data,
          nextCursor: typeof page?.nextCursor === 'string' ? page.nextCursor : undefined,
        };
      },
      budget
    );
  }

  private historyKey(sessionID: string, kind: 'session' | 'subagent') {
    const directory = this.scope.directory.getStore();
    return JSON.stringify([
      this.callbacks.server.apiVersion,
      directory && (normalizeWorkspaceIdentity(directory) ?? directory),
      kind,
      sessionID,
    ]);
  }

  private async readSessionDiffSummary(
    sessionID: string,
    key: string
  ): Promise<SessionDiffSummary> {
    const readEdits = (histories: readonly unknown[]) =>
      // An attach-only server keeps its snapshots elsewhere, even if this host has a similar store.
      readShellEdits(histories, this.callbacks.server.isAttachOnly ? null : undefined);
    let local: LocalSessionSummaryData | null | undefined;
    try {
      local = await this.callbacks.readLocalSessionSummary?.(sessionID);
    } catch (error) {
      local = null;
      logger.warn(
        `Local session summary failed for ${sessionID}; using API: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    if (local?.messages.length) {
      logger.info(`Session summary source for ${sessionID}: local database`);
      const summary = sessionSummary.fromLocal(
        local,
        local.metadata,
        await readEdits([local.messages, ...local.descendants.map(({ messages }) => messages)])
      );
      if (local.subagentHistoryLimited) this.limitedHistories.remember(key, summary);
      return summary;
    }

    const encodedSessionID = encodeURIComponent(sessionID);
    logger.info(`Session summary source for ${sessionID}: API fallback`);
    const [diffs, messages] = await Promise.all([
      this.scope.request('GET', `/session/${encodedSessionID}/diff`).catch((error: unknown) => {
        // Snapshot objects can disappear while the session's messages remain readable.
        logger.warn(
          `Could not load diffs while summarizing ${sessionID}; using message edits: ${error instanceof Error ? error.message : String(error)}`
        );
        return [];
      }),
      this.requestSessionMessagesForSummary(sessionID, 'session'),
    ]);
    // Neither the descendant tree nor pause metadata can fill in a missing root.
    const [sessions, session] =
      messages === sessionSummary.oversizedHistory
        ? []
        : await Promise.all([
            this.readSessionListForSummary(),
            this.callbacks.server.apiVersion === 2
              ? this.scope.request('GET', `/session/${encodedSessionID}`)
              : undefined,
          ]);
    const descendants = collectDescendantSessions(sessions, sessionID);
    const summary = await sessionSummary.fromRemote(
      diffs,
      messages,
      descendants,
      () =>
        mapWithConcurrency(descendants, SESSION_SUMMARY_DESCENDANT_CONCURRENCY, (descendant) =>
          this.withSessionSummaryDescendantSlot(() =>
            this.requestSessionMessagesForSummary(descendant.id, 'subagent')
          )
        ),
      asRecord(session)?.metadata,
      readEdits
    );
    if (summary.historyLimit === 'session') this.limitedHistories.remember(key, summary);
    return summary;
  }

  readCachedSessionDiffSummary(
    sessionID: string,
    revisionCacheKey: string | null
  ): Promise<SessionDiffSummary> {
    const key = this.historyKey(sessionID, 'session');
    const limited = this.limitedHistories.get(key);
    if (limited?.summary) return Promise.resolve(limited.summary);
    const cacheKey = revisionCacheKey ?? key;
    const now = Date.now();
    const cached = this.sessionSummaryRequests.get(cacheKey);
    if (cached && (cached.pending || cached.expiresAt > now)) {
      this.sessionSummaryRequests.delete(cacheKey);
      this.sessionSummaryRequests.set(cacheKey, cached);
      return cached.request;
    }
    if (cached) this.sessionSummaryRequests.delete(cacheKey);

    const request = this.readSessionDiffSummary(sessionID, key);
    const entry = {
      pending: true,
      expiresAt: now + SESSION_SUMMARY_CACHE_TTL_MS,
      request,
    };
    this.sessionSummaryRequests.set(cacheKey, entry);
    while (this.sessionSummaryRequests.size > SESSION_SUMMARY_CACHE_LIMIT) {
      const oldestSessionID = this.sessionSummaryRequests.keys().next().value;
      if (typeof oldestSessionID !== 'string') break;
      this.sessionSummaryRequests.delete(oldestSessionID);
    }
    void request.then(
      () => {
        entry.pending = false;
        if (!revisionCacheKey && this.sessionSummaryRequests.get(cacheKey) === entry) {
          this.sessionSummaryRequests.delete(cacheKey);
        }
      },
      () => {
        if (this.sessionSummaryRequests.get(cacheKey) === entry) {
          this.sessionSummaryRequests.delete(cacheKey);
        }
      }
    );
    return request;
  }

  private async requestSessionMessagesForSummary(sessionID: string, kind: 'session' | 'subagent') {
    const childKey = kind === 'subagent' ? this.historyKey(sessionID, kind) : undefined;
    if (childKey && this.limitedHistories.get(childKey)) return sessionSummary.oversizedHistory;
    const path = `/session/${encodeURIComponent(sessionID)}/message`;
    try {
      return sessionSummary.projectHistory(
        await this.scope.request('GET', path, undefined, {
          maxResponseBytes:
            kind === 'session'
              ? SESSION_MESSAGE_FALLBACK_MAX_BYTES
              : SESSION_MESSAGE_RESPONSE_MAX_BYTES,
          maxProjectedResponseBytes: SESSION_MESSAGE_RESPONSE_MAX_BYTES,
          stripSummaryDiffs: true,
          stripToolAttachments: true,
        })
      );
    } catch (err) {
      if (!(err instanceof OpenCodeResponseTooLargeError)) throw err;
      logger.warn(`Skipping oversized message history while summarizing ${path}`);
      if (childKey) this.limitedHistories.remember(childKey);
      return sessionSummary.oversizedHistory;
    }
  }

  private readSessionListForSummary(): Promise<unknown> {
    const now = Date.now();
    const directory = this.scope.directory.getStore();
    const cacheKey = directory ? (normalizeWorkspaceIdentity(directory) ?? directory) : '';
    const revision = this.callbacks.server.sessionListRevision;
    const cached = this.sessionSummaryListRequests.get(cacheKey);
    if (cached) {
      this.sessionSummaryListRequests.delete(cacheKey);
      const maxAge =
        revision !== undefined && revision === cached.revision
          ? UNCHANGED_CATALOG_MAX_AGE_MS
          : SESSION_SUMMARY_CACHE_TTL_MS;
      if (now - cached.startedAt < maxAge) {
        this.sessionSummaryListRequests.set(cacheKey, cached);
        return this.visibleSummarySessions(cached.request);
      }
    }
    const request = this.scope.request('GET', FULL_SESSION_LIST_PATH).then((sessions) => {
      if (!Array.isArray(sessions)) return sessions;
      const projectedSessions = sessions.map(projectSummaryDiffs);
      this.catalog.observeInternalHelperSessions(projectedSessions);
      return projectedSessions;
    });
    const entry = { startedAt: now, revision, request };
    this.sessionSummaryListRequests.set(cacheKey, entry);
    while (this.sessionSummaryListRequests.size > SESSION_SUMMARY_CACHE_LIMIT) {
      const oldestKey = this.sessionSummaryListRequests.keys().next().value;
      if (typeof oldestKey !== 'string') break;
      this.sessionSummaryListRequests.delete(oldestKey);
    }
    void request.catch(() => {
      if (this.sessionSummaryListRequests.get(cacheKey) === entry) {
        this.sessionSummaryListRequests.delete(cacheKey);
      }
    });
    return this.visibleSummarySessions(request);
  }

  /** Chats can be hidden while the list is cached. */
  private async visibleSummarySessions(request: Promise<unknown>): Promise<unknown> {
    const sessions = await request;
    if (!Array.isArray(sessions)) return sessions;
    return this.callbacks.hiddenSessions.filterVisibleSessions(
      sessions.filter(
        (session): session is { id: string } => typeof asRecord(session)?.id === 'string'
      )
    );
  }

  private async withSessionSummaryDescendantSlot<T>(request: () => Promise<T>): Promise<T> {
    if (this.activeSessionSummaryDescendantRequests < SESSION_SUMMARY_DESCENDANT_CONCURRENCY) {
      this.activeSessionSummaryDescendantRequests += 1;
    } else {
      await new Promise<void>((resolve) => {
        this.sessionSummaryDescendantWaiters.push(resolve);
      });
    }

    try {
      return await request();
    } finally {
      const next = this.sessionSummaryDescendantWaiters.shift();
      if (next) next();
      else this.activeSessionSummaryDescendantRequests -= 1;
    }
  }
}
