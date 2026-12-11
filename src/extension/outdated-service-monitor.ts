/* oxlint-disable anti-slop/no-unknown-parameters -- Registry files, server replies, and caught errors are decoded at this I/O boundary before use. */
import { lstat, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fallback, headers } from '@opencode/client/service';
import type { Info } from '@opencode/client/service';
import { asRecord, isNumber, isString } from '../shared/type-utils';
import { logger } from './logger';
import {
  inspectLocalServerAccount,
  isProcessAlive,
  PROCESS_STOP_TIMEOUT_MS,
  readProcessBirthIdentity,
} from './process-inspection';
import { compareVersions, delay, extractVersion } from './server-utils';

/** A live OpenCode service registered in the shared (non-Varro) service registry. */
export type ObservedService = {
  /** Stable per-process key: the registration ID, or PID and URL for older registrations. */
  key: string;
  version: string;
  pid: number;
  url: string;
  registryFile: string;
  info: Info;
};

export type SharedServiceObservation =
  | { state: 'unchecked'; reason: string }
  | { state: 'none' }
  | { state: 'current' | 'outdated'; service: ObservedService; installedVersion: string };

export type StopOutcome =
  | { kind: 'stopped'; service: ObservedService }
  | { kind: 'busy'; service: ObservedService; activeSessions: number | null; reason?: string }
  | { kind: 'changed' };

export type ConnectedServer = {
  url: string;
  pid: number | null;
  attachOnly: boolean;
};

export type InspectOptions = {
  readInstalledCliVersion: () => Promise<string | null>;
  connectedServer: () => ConnectedServer;
  registryFile?: string;
  /** Varro's server uses the default database unless OPENCODE_DB overrides it. */
  usesDefaultDatabase?: boolean;
  fetch?: typeof fetch;
  isProcessAlive?: (pid: number) => boolean;
  signal?: AbortSignal;
};

const PROBE_TIMEOUT_MS = 2_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * Inspect the shared OpenCode service registration that `opencode` terminal and desktop
 * clients use. Read-only: it never starts, adopts, or stops a server, and only sends the
 * registration's own credentials to its loopback URL, as OpenCode's client does.
 */
export async function inspectSharedService(
  options: InspectOptions
): Promise<SharedServiceObservation> {
  if (!(options.usesDefaultDatabase ?? process.env.OPENCODE_DB === undefined)) {
    return { state: 'unchecked', reason: 'Varro uses a custom OpenCode database' };
  }
  if (options.connectedServer().attachOnly) {
    return { state: 'unchecked', reason: 'Varro is attached to an external server' };
  }
  const installed = await options.readInstalledCliVersion();
  const installedVersion = installed ? extractVersion(installed) : null;
  if (!installedVersion) return { state: 'unchecked', reason: 'OpenCode CLI version is unknown' };

  const registryFile = options.registryFile ?? fallback();
  const registration = await readRegistration(registryFile);
  if (registration.state !== 'found') return registration.observation;
  const info = registration.info;

  const connected = options.connectedServer();
  if (info.url === connected.url || info.pid === connected.pid) return { state: 'none' };
  const alive = options.isProcessAlive ?? isProcessAlive;
  if (!alive(info.pid)) return { state: 'none' };

  const probe = await probeService(info, options.fetch ?? fetch, options.signal);
  if (probe.state === 'unresponsive') {
    return { state: 'unchecked', reason: 'the registered OpenCode server did not respond' };
  }
  // The registered PID no longer belongs to that service: a stale registration.
  if (probe.state === 'mismatch') return { state: 'none' };

  const service: ObservedService = {
    key: serviceKey(info),
    version: probe.version,
    pid: info.pid,
    url: info.url,
    registryFile,
    info,
  };
  return {
    state: compareVersions(probe.version, installedVersion) < 0 ? 'outdated' : 'current',
    service,
    installedVersion,
  };
}

/** Count active sessions on a registered service with its own credentials. */
export async function readActiveSessionCount(
  service: ObservedService,
  fetchImpl: typeof fetch = fetch
): Promise<number> {
  const response = await fetchImpl(new URL('/api/session/active', service.url), {
    headers: registrationHeaders(service.info),
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`OpenCode returned ${response.status} for active sessions`);
  const active = asRecord(asRecord(await response.json())?.data);
  if (!active) throw new Error('OpenCode returned malformed active sessions');
  return Object.keys(active).length;
}

type RegistrationRead =
  | { state: 'found'; info: Info }
  | { state: 'skipped'; observation: SharedServiceObservation };

async function readRegistration(file: string): Promise<RegistrationRead> {
  let metadata;
  try {
    metadata = await lstat(file);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { state: 'skipped', observation: { state: 'none' } };
    throw error;
  }
  const unchecked = (reason: string): RegistrationRead => ({
    state: 'skipped',
    observation: { state: 'unchecked', reason },
  });
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    return unchecked('the OpenCode service registration is not a regular file');
  }
  if (
    process.platform !== 'win32' &&
    ((metadata.mode & 0o077) !== 0 || metadata.uid !== process.getuid?.())
  ) {
    return unchecked('the OpenCode service registration is not private to this user');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { state: 'skipped', observation: { state: 'none' } };
    return unchecked('the OpenCode service registration is malformed');
  }
  const info = decodeInfo(parsed);
  if (!info) return unchecked('the OpenCode service registration is malformed');
  if (!isLoopbackHttpUrl(info.url)) {
    return unchecked('the OpenCode service registration does not use a local address');
  }
  return { state: 'found', info };
}

function decodeInfo(value: unknown): Info | null {
  const record = asRecord(value);
  if (!record || !isString(record.url) || !isNumber(record.pid)) return null;
  if (!Number.isSafeInteger(record.pid) || record.pid <= 0) return null;
  if (
    record.password !== undefined &&
    (!isString(record.password) || record.password.length > 4096)
  )
    return null;
  if (record.id !== undefined && !isString(record.id)) return null;
  if (record.version !== undefined && !isString(record.version)) return null;
  return {
    url: record.url,
    pid: record.pid,
    id: isString(record.id) ? record.id : undefined,
    version: isString(record.version) ? record.version : undefined,
    password: isString(record.password) ? record.password : undefined,
  };
}

function isLoopbackHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

type ProbeResult =
  | { state: 'ok'; version: string }
  | { state: 'mismatch' }
  | { state: 'unresponsive' };

async function probeService(
  info: Info,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<ProbeResult> {
  try {
    const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);
    const response = await fetchImpl(new URL('/api/info', info.url), {
      headers: registrationHeaders(info),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) return { state: 'unresponsive' };
    const body = asRecord(await response.json());
    if (!body || !isString(body.version) || !isNumber(body.pid)) return { state: 'unresponsive' };
    if (body.pid !== info.pid) return { state: 'mismatch' };
    const version = extractVersion(body.version);
    return version ? { state: 'ok', version } : { state: 'unresponsive' };
  } catch {
    return { state: 'unresponsive' };
  }
}

function registrationHeaders(info: Info): Record<string, string> | undefined {
  return headers({
    url: info.url,
    auth:
      info.password === undefined
        ? undefined
        : { type: 'basic', username: 'opencode', password: info.password },
  });
}

function serviceKey(info: Info): string {
  if (info.id && /^[A-Za-z0-9-]{1,64}$/.test(info.id)) return info.id;
  const port = new URL(info.url).port || 'default';
  return `pid-${info.pid}-port-${port}`;
}

function sameRegistration(left: Info, right: Info): boolean {
  return (
    left.id === right.id &&
    left.pid === right.pid &&
    left.url === right.url &&
    left.password === right.password &&
    left.version === right.version
  );
}

function errorCode(error: unknown): string | undefined {
  const code = asRecord(error)?.code;
  return isString(code) ? code : undefined;
}

export type OutdatedServiceMonitorDependencies = InspectOptions & {
  /** Subscribes to server status changes; returns an unsubscribe function. */
  onServerRunning: (listener: () => void) => () => void;
  isServerRunning: () => boolean;
  warningsEnabled: () => boolean;
  disableWarnings: () => PromiseLike<void>;
  showWarning: (message: string, ...items: string[]) => PromiseLike<string | undefined>;
  showInformation: (message: string, ...items: string[]) => PromiseLike<string | undefined>;
  showError: (message: string) => PromiseLike<string | undefined>;
  openDetails: () => PromiseLike<void>;
  watchRegistry: (file: string, onChange: () => void) => { dispose(): void };
  /** Directory of cross-window markers recording which processes were already announced. */
  noticeDirectory: string;
  inspectAccount?: typeof inspectLocalServerAccount;
  readBirth?: typeof readProcessBirthIdentity;
  requestStop?: (pid: number) => void;
  now?: () => number;
};

const STOP_SERVER = 'Stop Server';
const SHOW_DETAILS = 'Show Details';
const DONT_SHOW_AGAIN = "Don't Show Again";
const OPEN_ABOUT = 'Open About';

export class OutdatedServiceMonitor {
  static readonly STARTUP_DELAY_MS = 10_000;
  static readonly INTERVAL_MS = 30 * 60_000;
  static readonly WATCH_DEBOUNCE_MS = 2_000;
  static readonly MIN_CHECK_INTERVAL_MS = 5_000;
  static readonly NOTICE_RETENTION_MS = 30 * 24 * 60 * 60_000;

  private observation: SharedServiceObservation = { state: 'unchecked', reason: 'not checked yet' };
  private checkedAt = 0;
  private inFlight: Promise<SharedServiceObservation> | null = null;
  private stopping: Promise<StopOutcome> | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private interval: ReturnType<typeof setInterval> | null = null;
  private watcher: { dispose(): void } | null = null;
  private unsubscribe: (() => void) | null = null;
  private disposed = false;

  constructor(private readonly deps: OutdatedServiceMonitorDependencies) {}

  start(): void {
    if (this.disposed || this.unsubscribe) return;
    // Background only: the first check waits until the connection is published and settled.
    this.unsubscribe = this.deps.onServerRunning(() => this.scheduleStartupCheck());
    if (this.deps.isServerRunning()) this.scheduleStartupCheck();
    this.interval = setInterval(() => {
      if (this.deps.isServerRunning()) this.runCheck();
    }, OutdatedServiceMonitor.INTERVAL_MS);
    this.interval.unref?.();
    try {
      this.watcher = this.deps.watchRegistry(this.registryFile, () => this.scheduleWatchCheck());
    } catch (error) {
      logger.warn(`Could not watch the OpenCode service registration: ${describe(error)}`);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.startupTimer) clearTimeout(this.startupTimer);
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.interval) clearInterval(this.interval);
    this.startupTimer = this.debounceTimer = this.interval = null;
    this.watcher?.dispose();
    this.watcher = null;
  }

  snapshot(): SharedServiceObservation {
    return this.observation;
  }

  /** The background check: inspect now and announce an outdated server once per process. */
  checkAndAnnounce(): Promise<SharedServiceObservation> {
    return this.check(true);
  }

  /** Inspect again unless a check ran in the last few seconds. Never notifies. */
  async refresh(): Promise<SharedServiceObservation> {
    const now = this.now();
    if (this.inFlight) return this.inFlight;
    if (now - this.checkedAt < OutdatedServiceMonitor.MIN_CHECK_INTERVAL_MS)
      return this.observation;
    return this.check();
  }

  /** User-requested stop. Re-verifies the process and refuses while it has active work. */
  private stopOutdatedService(expected: ObservedService): Promise<StopOutcome> {
    if (this.stopping) return this.stopping;
    const operation = this.stopNow(expected).finally(() => {
      if (this.stopping === operation) this.stopping = null;
    });
    this.stopping = operation;
    return operation;
  }

  /** Runs the stop flow and reports its outcome to the user. */
  async stopFromUser(expected: ObservedService): Promise<StopOutcome | null> {
    try {
      const outcome = await this.stopOutdatedService(expected);
      await this.reportStopOutcome(outcome);
      return outcome;
    } catch (error) {
      logger.error(`Could not stop the outdated OpenCode server: ${describe(error)}`);
      await this.deps.showError(`Could not stop the outdated OpenCode server: ${describe(error)}`);
      return null;
    }
  }

  private get registryFile(): string {
    return this.deps.registryFile ?? fallback();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private scheduleStartupCheck(): void {
    if (this.disposed) return;
    if (this.startupTimer) clearTimeout(this.startupTimer);
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      this.runCheck();
    }, OutdatedServiceMonitor.STARTUP_DELAY_MS);
  }

  private scheduleWatchCheck(): void {
    if (this.disposed) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.runCheck();
    }, OutdatedServiceMonitor.WATCH_DEBOUNCE_MS);
  }

  private runCheck(): void {
    void this.checkAndAnnounce().catch((error: unknown) => {
      logger.warn(`OpenCode service version check failed: ${describe(error)}`);
    });
  }

  private check(notify = false): Promise<SharedServiceObservation> {
    if (this.inFlight) return this.inFlight;
    const operation = (async () => {
      const observation = await inspectSharedService(this.deps);
      if (this.disposed) return observation;
      this.observation = observation;
      this.checkedAt = this.now();
      if (notify && observation.state === 'outdated') await this.maybeNotify(observation);
      return observation;
    })().finally(() => {
      if (this.inFlight === operation) this.inFlight = null;
    });
    this.inFlight = operation;
    return operation;
  }

  private async maybeNotify(observation: {
    service: ObservedService;
    installedVersion: string;
  }): Promise<void> {
    if (!this.deps.warningsEnabled()) return;
    // One notice per server process across every editor window sharing this user state.
    if (!(await this.claimNotice(observation.service.key))) return;
    const { service, installedVersion } = observation;
    logger.warn(
      `Outdated OpenCode server ${service.version} (PID ${service.pid}) shares the OpenCode database; the installed CLI is ${installedVersion}.`
    );
    void this.deps
      .showWarning(
        `An outdated OpenCode server ${service.version} (PID ${service.pid}) is using the same database as Varro. The installed OpenCode is ${installedVersion}; different server versions on one database can conflict.`,
        STOP_SERVER,
        SHOW_DETAILS,
        DONT_SHOW_AGAIN
      )
      .then(async (choice) => {
        if (choice === STOP_SERVER) await this.stopFromUser(service);
        else if (choice === SHOW_DETAILS) await this.deps.openDetails();
        else if (choice === DONT_SHOW_AGAIN) await this.deps.disableWarnings();
      })
      .then(undefined, (error: unknown) => {
        logger.warn(`Outdated OpenCode server notice failed: ${describe(error)}`);
      });
  }

  private async claimNotice(key: string): Promise<boolean> {
    const directory = this.deps.noticeDirectory;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await this.pruneNotices(directory);
      await writeFile(join(directory, `${key}.json`), JSON.stringify({ notifiedAt: this.now() }), {
        flag: 'wx',
        mode: 0o600,
      });
      return true;
    } catch (error) {
      if (errorCode(error) === 'EEXIST') return false;
      // Without a durable marker, prefer one notice per window over none.
      logger.warn(`Could not record the outdated OpenCode server notice: ${describe(error)}`);
      return true;
    }
  }

  private async pruneNotices(directory: string): Promise<void> {
    const cutoff = this.now() - OutdatedServiceMonitor.NOTICE_RETENTION_MS;
    for (const name of await readdir(directory).catch(() => [])) {
      if (!name.endsWith('.json')) continue;
      const path = join(directory, name);
      try {
        if ((await stat(path)).mtimeMs < cutoff) await rm(path, { force: true });
      } catch {
        // Best-effort cleanup of old markers; another window may remove them first.
      }
    }
  }

  private async stopNow(expected: ObservedService): Promise<StopOutcome> {
    if (this.disposed) return { kind: 'changed' };
    const current = await inspectSharedService(this.deps);
    if (
      current.state !== 'outdated' ||
      current.service.version !== expected.version ||
      !sameRegistration(expected.info, current.service.info)
    ) {
      return { kind: 'changed' };
    }
    const { service } = current;
    const port = Number(new URL(service.url).port || 80);
    const account = await (this.deps.inspectAccount ?? inspectLocalServerAccount)(port);
    if (account.kind !== 'same-user' || !account.birthIdentity)
      throw new Error('Could not verify the OpenCode server process and account.');
    if (account.pid !== service.pid) return { kind: 'changed' };
    let activeSessions: number;
    try {
      activeSessions = await readActiveSessionCount(service, this.deps.fetch ?? fetch);
    } catch (error) {
      return { kind: 'busy', service, activeSessions: null, reason: describe(error) };
    }
    if (activeSessions > 0) return { kind: 'busy', service, activeSessions };

    // Service.stop({file}) selects its own target from the mutable registry. Never let a
    // replacement inherit this click, or remove a registration belonging to a new process.
    const registration = await readRegistration(service.registryFile);
    if (registration.state !== 'found' || !sameRegistration(service.info, registration.info))
      return { kind: 'changed' };
    const birth = await (this.deps.readBirth ?? readProcessBirthIdentity)(service.pid);
    const connected = this.deps.connectedServer();
    if (
      this.disposed ||
      birth !== account.birthIdentity ||
      connected.attachOnly ||
      connected.pid === service.pid ||
      connected.url === service.url
    )
      return { kind: 'changed' };
    if (this.deps.requestStop) this.deps.requestStop(service.pid);
    else process.kill(service.pid, 'SIGTERM');
    const alive = this.deps.isProcessAlive ?? isProcessAlive;
    const deadline = Date.now() + PROCESS_STOP_TIMEOUT_MS;
    while (alive(service.pid) && Date.now() < deadline) await delay(100);
    if (alive(service.pid)) {
      throw new Error(`OpenCode server ${service.pid} is still running`);
    }
    if (
      this.observation.state === 'outdated' &&
      sameRegistration(this.observation.service.info, service.info)
    ) {
      this.observation = { state: 'none' };
      this.checkedAt = this.now();
    }
    return { kind: 'stopped', service };
  }

  private async reportStopOutcome(outcome: StopOutcome): Promise<void> {
    if (outcome.kind === 'stopped') {
      logger.info(
        `Stopped outdated OpenCode server ${outcome.service.version} (PID ${outcome.service.pid}).`
      );
      await this.deps.showInformation(
        `Stopped OpenCode server ${outcome.service.version} (PID ${outcome.service.pid}). The next opencode launch starts the installed version.`
      );
      return;
    }
    if (outcome.kind === 'changed') {
      await this.deps.showInformation(
        'The outdated OpenCode server is no longer running or has changed. Nothing was stopped.'
      );
      return;
    }
    const { service } = outcome;
    const reason =
      outcome.activeSessions === null
        ? `Varro could not confirm it is idle (${outcome.reason ?? 'unknown error'})`
        : `it still has ${outcome.activeSessions} active ${outcome.activeSessions === 1 ? 'session' : 'sessions'}`;
    const choice = await this.deps.showWarning(
      `OpenCode server ${service.version} (PID ${service.pid}) was not stopped because ${reason}. Let that work finish, then stop it from Varro About.`,
      OPEN_ABOUT
    );
    if (choice === OPEN_ABOUT) await this.deps.openDetails();
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
