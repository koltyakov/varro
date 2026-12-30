/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type -- Process, filesystem, and JSON boundaries are validated before ownership data is used. */
/* oxlint-disable anti-slop/no-known-value-widening, anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Ownership assertions follow complete PID, port, executable, and birth-identity checks. */
import type { ChildProcess, SpawnOptions } from 'child_process';
import { createHash, randomBytes, randomInt } from 'crypto';
import { Service } from '@opencode/client/service';
import type { Endpoint } from '@opencode/client/service';
import type { Dirent, Stats } from 'fs';
import {
  existsSync,
  ftruncateSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  writeSync,
} from 'fs';
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  open as openFile,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat as readStat,
  writeFile,
} from 'fs/promises';
import { homedir, tmpdir } from 'os';
import { basename, dirname, isAbsolute, join, posix, resolve as resolvePath, win32 } from 'path';
import { parse, type ParseError } from 'jsonc-parser';
import * as vscode from 'vscode';
import {
  classifyUpgradeFailure,
  describeUpgradeFailure,
  detectInstallMethod,
  getRecoveryCommand,
  type OpenCodeInstallMethod,
  type OpenCodeUpgradeFailureKind,
} from '../shared/opencode-install';
import type { ServerStatus } from '../shared/protocol';
import { asRecord } from '../shared/type-utils';
import { parseHealthResponse } from '../shared/health';
import { CURRENT_OPENCODE_ENDPOINTS } from '../shared/opencode-endpoints';
import { STARTUP_CREDENTIAL_TIMEOUT_MS, withStartupDeadline } from '../shared/startup';
import {
  parseManagedServerOwnershipLease,
  type ManagedServerOwnershipLease,
} from '../shared/server-ownership';
import { logger } from './logger';
import {
  basicAuthorization,
  OpenCodeStartupOutput,
  openCodeApiVersion,
} from './opencode-connection';
import { spawnOpenCodeCli, spawnOpenCodeServer } from './opencode-cli-spawn';
import { RestartInProgressError, RetryableStartupError } from './server-crash';
import {
  compareVersions,
  delay,
  extractVersion,
  isPortInUseMessage,
  waitForProcessExit,
} from './server-utils';
import {
  findListeningPids,
  inspectLocalServerAccount,
  inspectWindowsManagedListener,
  isProcessAlive,
  isProcessGroupAlive,
  isProcessOrDescendant,
  matchesBirthIdentity,
  normalizeExecutableIdentity,
  PROCESS_STOP_TIMEOUT_MS,
  readProcessBirthIdentity,
  readProcessEnvironmentValue,
  readProcessExecutable,
  readProcessGroupId,
  readWindowsBirthTime,
  readWindowsProcessIdentity,
  runProcess,
  signalProcessGroup,
  terminateCliProcessTree,
} from './process-inspection';
import { ManagedServerConnectionChangedError } from './process-inspection-error';
import { buildServerEnv, getServerPathEntries } from './util/server-path';
import { runWindowsCliUpdate } from './util/windows-cli-update';
import { getVarroTestStateDirectory } from './varro-test-state';
import { getVarroStateDirectory } from './varro-state-paths';
import { hasStoredWebSearchPreference } from './websearch-preference';

const CLI_OUTPUT_MAX_CHARS = 1024 * 1024;
const CLI_OUTPUT_TRUNCATED_MARKER = '[earlier output truncated]\n';

export function appendBoundedCliOutput(current: string, chunk: string): string {
  const alreadyTruncated = current.startsWith(CLI_OUTPUT_TRUNCATED_MARKER);
  const previous = alreadyTruncated ? current.slice(CLI_OUTPUT_TRUNCATED_MARKER.length) : current;
  const combined = previous + chunk;
  if (!alreadyTruncated && combined.length <= CLI_OUTPUT_MAX_CHARS) return combined;
  return (
    CLI_OUTPUT_TRUNCATED_MARKER +
    combined.slice(-(CLI_OUTPUT_MAX_CHARS - CLI_OUTPUT_TRUNCATED_MARKER.length))
  );
}

export function getOpenCodeConfigDirectory(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
  platform = process.platform
) {
  const configured = env.XDG_CONFIG_HOME?.trim();
  if (platform === 'win32') {
    return win32.join(configured || win32.join(home, '.config'), 'opencode');
  }

  return join(configured || join(home, '.config'), 'opencode');
}

export function getOpenCodeConfigPaths(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
  platform = process.platform
) {
  const directory = getOpenCodeConfigDirectory(env, home, platform);
  const pathJoin = platform === 'win32' ? win32.join : join;
  return ['config.json', 'opencode.json', 'opencode.jsonc'].map((name) =>
    pathJoin(directory, name)
  );
}

export const ASK_AGENT = {
  description: 'Answers questions and investigates the codebase without modifying anything',
  mode: 'primary',
  prompt:
    'Answer questions about the codebase using read-only investigation. Explain findings directly and cite relevant files and lines. Do not modify files, run shell commands, delegate work, or perform external side effects. If the user asks you to edit or implement something, do not make changes. Suggest switching to the Build agent. When the user gives a URL and there is no webfetch tool, read the page with fetch() inside the execute tool instead of a browser or web search.',
  permission: {
    '*': 'deny',
    read: 'allow',
    glob: 'allow',
    grep: 'allow',
    list: 'allow',
    lsp: 'allow',
    skill: 'allow',
    webfetch: 'allow',
    websearch: 'allow',
    // OpenCode 2.7.0 replaced the webfetch tool with fetch() inside Code Mode. Every call a script
    // makes still needs its own permission, so commands, edits and the OpenCode API stay denied.
    execute: 'allow',
    // OpenCode tells the model not to call execute when no Code Mode tool is permitted. This
    // read-only search of the model catalog keeps one available, so fetch() gets used.
    opencode_models: 'allow',
    question: 'allow',
  },
} as const;

function isMissingPathError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) return false;
  return error.code === 'ENOENT' || error.code === 'ENOTDIR';
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
}

async function resolveProjectConfigPaths(
  directory: string,
  scope: 'project' | 'ancestors' = 'project'
): Promise<string[]> {
  const pathApi = /^[a-z]:[\\/]/i.test(directory) || directory.startsWith('\\\\') ? win32 : posix;
  const files: string[] = [];
  let current = pathApi.resolve(directory);
  while (true) {
    const names =
      scope === 'ancestors'
        ? ['opencode.jsonc', 'opencode.json', '.opencode/opencode.jsonc', '.opencode/opencode.json']
        : ['opencode.jsonc', 'opencode.json'];
    for (const name of names) {
      const candidate = pathApi.join(current, name);
      if (await pathExists(candidate)) files.push(candidate);
    }
    if (scope === 'project' && (await pathExists(pathApi.join(current, '.git')))) break;
    const parent = pathApi.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return files;
}

function containsAskAgent(raw: string): boolean {
  const errors: ParseError[] = [];
  const value: unknown = parse(raw, errors, { allowTrailingComma: true });
  if (errors.length > 0 || !value || typeof value !== 'object' || Array.isArray(value)) return true;
  return ['agent', 'agents'].some((key) => {
    const agents = (value as Record<string, unknown>)[key];
    return agents && typeof agents === 'object' && !Array.isArray(agents)
      ? Object.keys(agents).some((name) => name.toLowerCase() === 'ask')
      : false;
  });
}

function containsOpenAIStreamTimeout(raw: string): boolean {
  const errors: ParseError[] = [];
  const value = asRecord(parse(raw, errors, { allowTrailingComma: true }));
  // Do not inject over a policy we cannot safely inspect.
  if (errors.length > 0 || !value) return true;
  return ['provider', 'providers'].some((key) => {
    const openai = asRecord(asRecord(value[key])?.openai);
    return ['options', 'settings'].some((settingsKey) => {
      const settings = asRecord(openai?.[settingsKey]);
      return !!settings && ('chunkTimeout' in settings || 'timeout' in settings);
    });
  });
}

function containsWebSearchPreference(raw: string): boolean {
  const errors: ParseError[] = [];
  const value = asRecord(parse(raw, errors, { allowTrailingComma: true }));
  // Unknown configuration must not become consent to use external search providers.
  return errors.length > 0 || !value || Object.hasOwn(value, 'websearch');
}

interface MaintenanceCallbacks {
  /** Reuse permits only verified ownership and an already-installed same-family CLI. */
  reusedServer?: boolean;
  isDisposing: () => boolean;
  getStatus: () => ServerStatus;
  readInstalledCliVersion: () => Promise<string | null>;
  maybeSuggestCliUpdate: (installedCliVersion: string | null) => Promise<string | null>;
  readHealthInfo: () => Promise<{ healthy: boolean; version?: string }>;
  hasActiveSessions: () => Promise<boolean>;
  takeOwnershipOfExistingServer: () => Promise<boolean>;
  restartServerForCliUpdate: (serverVersion: string, installedCliVersion: string) => Promise<void>;
}

interface MaybeSuggestCliUpdateCallbacks {
  readLatestCliVersion: () => Promise<string | null>;
  upgradeRunningServer: (targetVersion: string) => Promise<boolean>;
  requestMaintenanceCheck: () => void;
  getWorkspaceCwd: () => string | undefined;
  prepareForWindowsCliUpgrade: (targetVersion?: string) => Promise<void>;
  finishWindowsCliUpgrade?: () => void | Promise<void>;
}

export interface UpgradeFailureReport {
  /** Raw error text, kept for the output channel and the About report. */
  cause: string;
  kind: OpenCodeUpgradeFailureKind;
  installMethod: OpenCodeInstallMethod;
  /** One sentence naming what failed and what to do instead. */
  guidance: string;
  /** Command that repairs this install, or null when none is safe to suggest. */
  suggestedCommand: string | null;
}

interface LaunchCallbacks {
  getWorkspaceCwd: () => string | undefined;
  onStdout: (data: Buffer) => void;
  onStderr: (data: Buffer) => void;
  onExit: (proc: ChildProcess, code: number | null, signal: NodeJS.Signals | null) => void;
  onError: (proc: ChildProcess, err: Error) => void;
}

interface ProcessListeners {
  stdout: (data: Buffer) => void;
  stderr: (data: Buffer) => void;
  exit: (code: number | null, signal: NodeJS.Signals | null) => void;
  error: (err: Error) => void;
}

interface ProcessLaunch {
  credentialsReady?: boolean;
  configPath: string | null;
  listenerPid: number | null;
  owner: string;
  ownershipConfirmed: boolean;
  ownershipMarkerWritten: boolean;
  port: number;
  processGroupId: number | null;
  startedAt: number;
  birthIdentity?: string;
  /** Signals were sent once. A later retry cannot trust the PID or group ID of an exited child. */
  terminationStarted?: boolean;
  /** A listener once identified as this launch. It counts as running until it is gone. */
  survivorPid?: number;
  terminated?: boolean;
}

type ConnectionCredentials = Pick<ManagedServerOwnershipLease, 'port' | 'password' | 'username'>;

interface ManagedConnectionRecord extends ConnectionCredentials {
  version: 1;
  owner: string;
  createdAt: number;
  password: string;
}

function parseManagedConnectionRecord(value: unknown): ManagedConnectionRecord | null {
  const record = asRecord(value);
  if (
    record?.version !== 1 ||
    typeof record.port !== 'number' ||
    !Number.isSafeInteger(record.port) ||
    record.port < 1 ||
    record.port > 65535 ||
    typeof record.owner !== 'string' ||
    !record.owner ||
    typeof record.createdAt !== 'number' ||
    !Number.isFinite(record.createdAt) ||
    typeof record.password !== 'string' ||
    !record.password ||
    record.password.length > 4096 ||
    (record.username !== undefined &&
      (typeof record.username !== 'string' || !record.username || record.username.includes(':')))
  )
    return null;
  const parsed: ManagedConnectionRecord = {
    version: 1,
    port: record.port,
    owner: record.owner,
    createdAt: record.createdAt,
    password: record.password,
  };
  if (typeof record.username === 'string') parsed.username = record.username;
  return parsed;
}

interface InjectedConfigOwner {
  pid: number;
  owner: string;
  createdAt: number;
  port?: number;
  executable?: string;
  birthIdentity?: string;
  configPath?: string;
}

interface ManagedServerOwnershipClaim {
  version: 1;
  host: string;
  hostPid: number;
  hostBirthIdentity?: string;
  createdAt: number;
  /** Server being launched under this claim, whose registration names the same owner token. */
  launch?: ClaimedLaunch;
}

interface ClaimedLaunch {
  owner: string;
  port: number;
  pid?: number;
  birthIdentity?: string;
}

/** Consecutive failed launches of the shared server, whichever window made them. */
export interface LaunchFailureRecord {
  count: number;
  at: number;
  reason: string;
}

interface ManagedServerOwnershipClaimHandle {
  path: string;
  handle: Awaited<ReturnType<typeof openFile>>;
  claim: ManagedServerOwnershipClaim;
}

export type OpenCodeServerOwnership = 'current-host' | 'other-host' | 'unmanaged';

const WINDOWS_OWNERSHIP_CONFIRM_ATTEMPTS = 3;
const WINDOWS_OWNERSHIP_CONFIRM_RETRY_MS = 250;
const INJECTED_CONFIG_DIRECTORY_PREFIX = 'varro-opencode-config-';
const INJECTED_CONFIG_OWNER_FILE = 'owner.json';
const STALE_INJECTED_CONFIG_AGE_MS = 7 * 24 * 60 * 60_000;
const STALE_INJECTED_CONFIG_SWEEP_INTERVAL_MS = 5 * 60_000;
const LEGACY_OWNERSHIP_CLAIM_STALE_AGE_MS = 30_000;
/**
 * The claim owner can be updating the CLI (up to five minutes), waiting for health,
 * or retrying. A claim whose window exits is reclaimed without waiting for this limit.
 */
const LAUNCH_CLAIM_TIMEOUT_MS = 10 * 60_000;
const LAUNCH_CLAIM_WAIT_NOTICE_MS = 1000;
/** Windows can briefly refuse to create a file whose predecessor is still being deleted. */
const WINDOWS_CLAIM_ERROR_GRACE_MS = 5000;
const LAUNCH_CLOCK_TOLERANCE_MS = 5000;
const RECLAIM_LOCK_STALE_AGE_MS = 10_000;
/** How long an unverifiable process of a dead window postpones the next launch. */
const UNCERTAIN_ORPHAN_WAIT_MS = 60_000;
const LAUNCH_FAILURE_LIFETIME_MS = 10 * 60_000;
/** Pipes can deliver their last output after the exit event. */
const EXIT_OUTPUT_DRAIN_MS = 250;
const SERVER_OWNER_ENV = 'VARRO_SERVER_OWNER';
const MAX_SERVER_PORT = 65_535;
let staleConfigSweep: Promise<void> | null = null;
let lastStaleConfigSweepAt = 0;

export function validateServerPort(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_SERVER_PORT
  ) {
    throw new Error(
      `Invalid varro.server.port value (${String(value)}). Set varro.server.port to an integer between 1 and ${MAX_SERVER_PORT}, or clear it to select a port automatically.`
    );
  }
  return value;
}

export type OpenCodePortSetting = number | 'auto';

/**
 * An unset (`null` or missing) port selects one automatically. The previously documented `"auto"`
 * still does, so existing settings keep working. Anything else must be a valid TCP port.
 */
export function readServerPortSetting(value: unknown): OpenCodePortSetting {
  return value === undefined || value === null || value === 'auto'
    ? 'auto'
    : validateServerPort(value);
}

function parseInjectedConfigOwner(value: unknown): InjectedConfigOwner | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (!Number.isSafeInteger(record.pid) || (record.pid as number) <= 0) return null;
  if (typeof record.owner !== 'string' || !record.owner.trim()) return null;
  if (typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt)) return null;
  const identityFields = [record.port, record.executable, record.birthIdentity];
  const hasIdentity = identityFields.some((field) => field !== undefined);
  if (
    hasIdentity &&
    (!Number.isSafeInteger(record.port) ||
      (record.port as number) <= 0 ||
      (record.port as number) > 65_535 ||
      typeof record.executable !== 'string' ||
      !record.executable.trim() ||
      typeof record.birthIdentity !== 'string' ||
      !record.birthIdentity.trim())
  ) {
    return null;
  }
  if (record.configPath !== undefined && typeof record.configPath !== 'string') return null;
  const owner: InjectedConfigOwner = {
    pid: record.pid as number,
    owner: record.owner,
    createdAt: record.createdAt,
  };
  if (hasIdentity) {
    owner.port = record.port as number;
    owner.executable = record.executable as string;
    owner.birthIdentity = record.birthIdentity as string;
  }
  if (record.configPath) owner.configPath = record.configPath as string;
  return owner;
}

function parseManagedServerOwnershipClaim(value: unknown): ManagedServerOwnershipClaim | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (record.version !== 1) return null;
  if (typeof record.host !== 'string' || !record.host.trim()) return null;
  if (!Number.isSafeInteger(record.hostPid) || (record.hostPid as number) <= 0) return null;
  if (
    record.hostBirthIdentity !== undefined &&
    (typeof record.hostBirthIdentity !== 'string' || !record.hostBirthIdentity.trim())
  ) {
    return null;
  }
  if (typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt)) return null;
  const claim: ManagedServerOwnershipClaim = {
    version: 1,
    host: record.host,
    hostPid: record.hostPid as number,
    createdAt: record.createdAt,
  };
  if (record.hostBirthIdentity) claim.hostBirthIdentity = record.hostBirthIdentity as string;
  const launch = asRecord(record.launch);
  if (typeof launch?.owner === 'string' && launch.owner && Number.isSafeInteger(launch.port)) {
    claim.launch = { owner: launch.owner, port: launch.port as number };
    if (Number.isSafeInteger(launch.pid) && (launch.pid as number) > 0)
      claim.launch.pid = launch.pid as number;
    if (typeof launch.birthIdentity === 'string' && launch.birthIdentity)
      claim.launch.birthIdentity = launch.birthIdentity;
  }
  return claim;
}

function isSameOwnershipClaim(
  current: ManagedServerOwnershipClaim,
  expected: ManagedServerOwnershipClaim
): boolean {
  return (
    current.host === expected.host &&
    current.hostPid === expected.hostPid &&
    current.hostBirthIdentity === expected.hostBirthIdentity &&
    current.createdAt === expected.createdAt
  );
}

async function removeOwnershipFile(path: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await rm(path, { force: true });
      return;
    } catch (error) {
      if (!isTransientWindowsFileError(error)) return;
      await delay(25 * (attempt + 1));
    }
  }
}

function isTransientWindowsFileError(error: unknown): boolean {
  const code = asRecord(error)?.code;
  return (
    process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')
  );
}

// Missing, unreadable, malformed, and invalid files all read as absent.
async function readJsonFile<T>(
  path: string,
  parseValue: (value: unknown) => T | null
): Promise<T | null> {
  try {
    return parseValue(JSON.parse(await readFile(path, 'utf-8')));
  } catch {
    return null;
  }
}

function getManagedServerOwnershipDirectory() {
  return getVarroStateDirectory('servers');
}

function getManagedServerOwnershipLeasePath(port: number) {
  const name = `varro-opencode-server-${port}.json`;
  const path = join(getManagedServerOwnershipDirectory(), name);
  if (getVarroTestStateDirectory('servers')) return path;
  // Keep coordinating at an existing legacy lease until that server is retired.
  // Moving a live lease would split ownership from windows running older builds.
  const legacyPath = join(tmpdir(), name);
  if (!existsSync(path)) {
    // Invalid or unreadable legacy evidence must block startup, not select a
    // different coordination path and leave a surviving process undiscovered.
    if (existsSync(legacyPath) || existsSync(`${legacyPath}.managed`)) return legacyPath;
  }
  return path;
}

async function isSafeInjectedConfigPath(configPath: string) {
  const parent = dirname(configPath);
  const directoryName = basename(parent);
  if (basename(configPath) !== 'opencode.json') return false;
  if (
    !directoryName.startsWith(INJECTED_CONFIG_DIRECTORY_PREFIX) ||
    directoryName.length === INJECTED_CONFIG_DIRECTORY_PREFIX.length
  ) {
    return false;
  }

  try {
    const [realTemporaryDirectory, parentInfo, configInfo, realParent, realConfig] =
      await Promise.all([
        realpath(tmpdir()),
        lstat(parent),
        lstat(configPath),
        realpath(parent),
        realpath(configPath),
      ]);
    return (
      parentInfo.isDirectory() &&
      !parentInfo.isSymbolicLink() &&
      configInfo.isFile() &&
      !configInfo.isSymbolicLink() &&
      dirname(realParent) === realTemporaryDirectory &&
      realConfig === join(realParent, 'opencode.json')
    );
  } catch {
    return false;
  }
}

function getEnvironmentValue(env: NodeJS.ProcessEnv, name: string) {
  const key =
    process.platform === 'win32'
      ? Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase())
      : name;
  return key ? env[key] : undefined;
}

function setEnvironmentValue(env: NodeJS.ProcessEnv, name: string, value: string) {
  if (process.platform === 'win32') {
    for (const key of Object.keys(env)) {
      if (key !== name && key.toLowerCase() === name.toLowerCase()) delete env[key];
    }
  }
  env[name] = value;
}

export function sweepStaleInjectedConfigDirectories(now = Date.now()): Promise<void> {
  if (staleConfigSweep) return staleConfigSweep;
  if (
    lastStaleConfigSweepAt > 0 &&
    now >= lastStaleConfigSweepAt &&
    now - lastStaleConfigSweepAt < STALE_INJECTED_CONFIG_SWEEP_INTERVAL_MS
  ) {
    return Promise.resolve();
  }

  const sweep = async () => {
    let entries;
    try {
      entries = await readdir(tmpdir(), { withFileTypes: true });
    } catch {
      return;
    }

    await Promise.all(
      entries.map(async (entry) => {
        if (!entry.isDirectory() || !entry.name.startsWith(INJECTED_CONFIG_DIRECTORY_PREFIX))
          return;
        const directory = join(tmpdir(), entry.name);
        try {
          const info = await lstat(directory);
          if (!info.isDirectory() || now - info.mtimeMs < STALE_INJECTED_CONFIG_AGE_MS) return;
          try {
            const owner = JSON.parse(
              await readFile(join(directory, INJECTED_CONFIG_OWNER_FILE), 'utf-8')
            ) as { pid?: unknown };
            if (typeof owner.pid === 'number' && isProcessAlive(owner.pid)) return;
          } catch {}
          await rm(directory, { recursive: true, force: true });
        } catch {}
      })
    );
  };
  staleConfigSweep = sweep()
    .then(() => {
      lastStaleConfigSweepAt = now;
    })
    .finally(() => {
      staleConfigSweep = null;
    });
  return staleConfigSweep;
}

// Owns OpenCode spawn and termination mechanics; OpenCodeServer owns lifecycle and retry policy.
export class OpenCodeProcess {
  static readonly MISSING_CLI_MESSAGE =
    'OpenCode CLI not found. Open Varro to set up OpenCode or choose an installed copy.';

  /** Unambiguous "the binary is not there": the spawn itself never got started. */
  static isMissingCliFailure(text: string): boolean {
    return (
      text.includes('ENOENT') ||
      text.includes(OpenCodeProcess.MISSING_CLI_MESSAGE) ||
      /command not found: ?opencode/i.test(text)
    );
  }

  /**
   * A shell reporting that it could not find the command it was asked to run.
   * This is how a missing CLI surfaces on Windows, where the fallback is
   * `opencode.cmd` run through `cmd.exe`: the spawn succeeds and the shell
   * reports the missing shim on stderr, so ENOENT never fires. The text alone
   * does not name which command was missing, so callers must only trust it when
   * the CLI was already known to be unresolved.
   */
  static isShellCommandNotFoundFailure(text: string): boolean {
    return (
      /is not recognized as an internal or external command/i.test(text) ||
      /the system cannot find the (path|file) specified/i.test(text)
    );
  }

  private static readonly CLI_UPGRADE_ACTION = 'Run Upgrade';
  private static readonly CLI_UPGRADE_IN_TERMINAL_ACTION = 'Update in Terminal';
  private static readonly SHOW_LOGS_ACTION = 'Show Logs';
  // Windows resolves through a .cmd shim and is frequently slowed by realtime
  // antivirus scanning, so a 5s budget produces spurious "timed out" errors.
  private static readonly CLI_COMMAND_TIMEOUT_MS = process.platform === 'win32' ? 10_000 : 5000;
  // The OpenCode binary is ~130MB; 2 minutes times out on slow connections and
  // reports a download still in progress as a hard failure.
  private static readonly CLI_BACKGROUND_UPGRADE_TIMEOUT_MS = 5 * 60_000;
  private static readonly VERSION_CHECK_INTERVAL_MS = 5 * 60_000;
  private static readonly CLI_UPDATE_CHECK_INTERVAL_MS = 12 * 60 * 60_000;
  private static readonly CLI_UPDATE_CHECK_FAILURE_RETRY_MS = 5 * 60_000;
  private static readonly CLI_REGISTRY_TIMEOUT_MS = 10_000;
  private static readonly PORT_FALLBACK_MAX_OFFSET = 10;

  private _process: ChildProcess | null = null;
  private _port: number;
  private readonly originalPort: number;
  private portFallbackAttempts = 0;
  private portInUseDetected = false;
  private autoStart: boolean;
  private command: string;
  private readonly simulateMissingCli: boolean;
  private maintenanceTimer: ReturnType<typeof setInterval> | null = null;
  private maintenanceInFlight = false;
  private pendingMaintenanceCheck: (() => void) | null = null;
  private lastMaintenanceCheckAt: number | null = null;
  private _managedProcess = false;
  private lastCliUpdateCheckAt = 0;
  private lastSuggestedCliVersion = '';
  private lastLoggedUnmanagedRestartKey = '';
  private resolvedCommandCache: {
    key: string;
    value: string;
    found: boolean;
  } | null = null;
  private installedCliVersionCache: { value: string | null; checkedAt: number } | null = null;
  private installedCliVersionOperation: Promise<string | null> | null = null;
  private _processStdoutHandler: ((data: Buffer) => void) | null = null;
  private _processStderrHandler: ((data: Buffer) => void) | null = null;
  private _processExitHandler:
    | ((code: number | null, signal: NodeJS.Signals | null) => void)
    | null = null;
  private _processErrorHandler: ((err: Error) => void) | null = null;
  private readonly processListeners = new WeakMap<ChildProcess, ProcessListeners>();
  private readonly processLaunches = new WeakMap<ChildProcess, ProcessLaunch>();
  private readonly processCleanupOperations = new WeakMap<ChildProcess, Promise<void>>();
  private readonly processResourceCleanupOperations = new WeakMap<ChildProcess, Promise<void>>();
  private injectedConfigPath: string | null = null;
  private injectedConfigServerVersion: string | null = null;
  private injectedConfigOwnerPid: number | null = null;
  private injectedConfigOperation: Promise<void> = Promise.resolve();
  private ownershipLease: ManagedServerOwnershipLease | null = null;
  private ownershipLeaseCandidate: ManagedServerOwnershipLease | null = null;
  private ownershipOwner: string | null = null;
  private ownershipRefreshOperation: Promise<boolean> | null = null;
  private restartOwnershipClaim: ManagedServerOwnershipClaimHandle | null = null;
  private foreignActiveOwnership = false;
  private readonly hostOwner = randomBytes(16).toString('hex');
  private hostBirthIdentity: string | null | undefined;
  private readonly activeClaims = new Set<ManagedServerOwnershipClaimHandle>();
  private readonly activeReclaimLocks = new Set<string>();
  private readonly stderrReaders = new WeakMap<ChildProcess, (data: Buffer) => void>();
  private ownershipLeasePath: string;
  private serverPassword: string | undefined;
  private serverUsername: string | undefined;
  private credentialUrl: string | undefined;
  private credentialRegistration: {
    url: string;
    path: string;
    lease: ConnectionCredentials;
    source: 'lease' | 'connection';
    discovered: boolean;
  } | null = null;
  private lastCredentialDiagnostic: string | undefined;
  private privateServiceSelected = false;

  private get serviceStateHome(): string {
    return join(getVarroStateDirectory('servers'), 'opencode-service');
  }

  private async rememberVerifiedPrivateService(
    lease: Pick<ManagedServerOwnershipLease, 'pid' | 'port'>
  ): Promise<void> {
    if (this.privateServiceSelected) return;
    const registration = await readJsonFile(
      join(this.serviceStateHome, 'opencode', 'service.json'),
      asRecord
    );
    // This only preserves service selection across editor reloads. The caller
    // has independently verified the lease; registration never grants stop rights.
    if (registration?.pid === lease.pid && registration.url === `http://127.0.0.1:${lease.port}`)
      this.privateServiceSelected = true;
  }

  discoverSharedServer(): false | Promise<boolean> {
    if (openCodeApiVersion(this.installedCliVersionCache?.value ?? '') !== 2) return false;
    return this.discoverSharedEndpoint().then((endpoint) => {
      if (!endpoint) return false;
      const url = new URL(endpoint.url);
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) return false;
      if (!this.isAutomaticPort && Number(url.port) !== this._port)
        throw new Error(
          'A shared OpenCode service is already running on another port. Clear varro.server.port to reuse it; the explicit port was not changed.'
        );
      this._port = validateServerPort(Number(url.port));
      this.serverPassword = endpoint.auth?.password;
      this.serverUsername = endpoint.auth?.username;
      this.credentialUrl = this.url;
      return true;
    });
  }

  private async discoverSharedEndpoint(
    targetUrl?: string,
    privateOnly = this.privateServiceSelected
  ): Promise<Endpoint | undefined> {
    const privateFile = join(this.serviceStateHome, 'opencode', 'service.json');
    const files = [
      privateFile,
      ...(privateOnly
        ? []
        : [
            join(
              process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'),
              'opencode',
              'service.json'
            ),
          ]),
    ];
    for (const file of files) {
      let endpoint: Endpoint | undefined;
      try {
        endpoint = await Service.discover({
          file,
          version: (version) => openCodeApiVersion(version) === 2,
        });
      } catch {
        // Client discovery may reject an older service contract; verify its registration directly.
      }
      if (!endpoint || (targetUrl && endpoint.url !== targetUrl))
        endpoint = await this.discoverRegisteredServer(file, targetUrl);
      if (!endpoint) continue;
      if (file === privateFile) this.privateServiceSelected = true;
      return endpoint;
    }
    return undefined;
  }

  private async discoverRegisteredServer(
    path: string,
    targetUrl?: string
  ): Promise<Endpoint | undefined> {
    try {
      const registration = asRecord(JSON.parse(await readFile(path, 'utf8')));
      if (
        typeof registration?.version !== 'string' ||
        openCodeApiVersion(registration.version) !== 2 ||
        typeof registration.url !== 'string' ||
        (targetUrl !== undefined && registration.url !== targetUrl) ||
        typeof registration.pid !== 'number' ||
        !Number.isSafeInteger(registration.pid) ||
        registration.pid <= 0 ||
        typeof registration.password !== 'string' ||
        !registration.password ||
        registration.password.length > 4096
      )
        return undefined;
      const url = new URL(registration.url);
      if (
        url.protocol !== 'http:' ||
        url.hostname !== '127.0.0.1' ||
        !url.port ||
        url.username ||
        url.password
      )
        return undefined;
      process.kill(registration.pid, 0);
      const response = await fetch(
        new URL(registration.version === '2.0.5' ? '/api/status' : '/api/info', url),
        {
          headers: { Authorization: basicAuthorization(registration.password) },
          redirect: 'error',
          signal: AbortSignal.timeout(3000),
        }
      );
      if (!response.ok) return undefined;
      const status = asRecord(await response.json());
      if (status?.pid !== registration.pid || status.version !== registration.version)
        return undefined;
      return {
        url: url.origin,
        auth: { type: 'basic', username: 'opencode', password: registration.password },
      };
    } catch {
      // A missing, stale, or unhealthy registration is not an attachable service.
      return undefined;
    }
  }

  get serverAuthorization(): string | undefined {
    if (this.serverPassword && this.credentialUrl === this.url) {
      this.lastCredentialDiagnostic = undefined;
      return basicAuthorization(this.serverPassword, this.serverUsername);
    }
    const password = process.env.OPENCODE_SERVER_PASSWORD;
    const diagnostic = password
      ? 'Using OpenCode credentials from environment variables: OPENCODE_SERVER_PASSWORD=*; ' +
        `OPENCODE_SERVER_USERNAME=${process.env.OPENCODE_SERVER_USERNAME ? '*' : 'opencode (default)'}`
      : 'No credentials for OpenCode were provided; connecting without authentication.';
    if (this.lastCredentialDiagnostic !== diagnostic) {
      logger.info(diagnostic);
      this.lastCredentialDiagnostic = diagnostic;
    }
    return password
      ? basicAuthorization(password, process.env.OPENCODE_SERVER_USERNAME)
      : undefined;
  }

  async discoverServerCredentials(): Promise<void> {
    const targetUrl = this.url;
    const endpoint = await this.discoverSharedEndpoint(targetUrl);
    if (this.url !== targetUrl) return;
    if (endpoint?.auth?.password) {
      this.serverPassword = endpoint.auth.password;
      this.serverUsername = endpoint.auth.username;
      this.credentialUrl = targetUrl;
      return;
    }
    const lease = this.ownershipLeaseCandidate ?? this.ownershipLease;
    if (
      lease?.password &&
      lease.port === this._port &&
      (await this.matchesOwnershipLease(lease)) &&
      this.url === targetUrl
    ) {
      this.serverPassword = lease.password;
      this.serverUsername = lease.username;
      this.credentialUrl = targetUrl;
    }
  }
  private get ownershipMarkerPath(): string {
    return `${this.ownershipLeasePath}.managed`;
  }

  constructor(
    port: OpenCodePortSetting,
    autoStart: boolean,
    command?: string,
    simulateMissingCli = false,
    ownershipLeasePath?: string,
    private readonly linuxProcRoot = '/proc'
  ) {
    this.isAutomaticPort = port === 'auto';
    const validatedPort = validateServerPort(port === 'auto' ? 4096 : port);
    this._port = validatedPort;
    this.originalPort = validatedPort;
    this.autoStart = autoStart;
    this.command = command?.trim() || '';
    this.simulateMissingCli = simulateMissingCli;
    this.checkOwnershipFiles = ownershipLeasePath === undefined;
    this.ownershipLeasePath =
      ownershipLeasePath ?? getManagedServerOwnershipLeasePath(port === 'auto' ? 4096 : port);
    try {
      const rawLease = readFileSync(this.ownershipLeasePath, 'utf-8');
      try {
        this.ownershipLeaseCandidate = parseManagedServerOwnershipLease(JSON.parse(rawLease));
      } catch {}
      if (
        this.ownershipLeaseCandidate &&
        (this.autoStart || this.isAutomaticPort) &&
        (this.isAutomaticPort || this.ownershipLeaseCandidate.portMode !== 'auto')
      )
        this._port = this.ownershipLeaseCandidate.port;
    } catch {}
  }

  get port(): number {
    return this._port;
  }

  readonly isAutomaticPort: boolean;
  private startupOwnershipClaim: ManagedServerOwnershipClaimHandle | null = null;
  private readonly checkOwnershipFiles: boolean;
  private automaticPortSelected = false;
  private registrationObserved = false;
  private lastConnectionVerification = 0;
  private connectionVerification: Promise<void> | null = null;

  get hasHistoricalRegistration(): boolean {
    return this.registrationObserved || this.ownershipLeaseCandidate !== null;
  }

  /** Keep the existing default lease/claim path for old windows and rollback. */
  async refreshStartupRegistration(signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    if (
      !existsSync(this.ownershipLeasePath) &&
      !existsSync(this.ownershipMarkerPath) &&
      (await this.reconnectSavedConnection(signal))
    )
      return true;
    let lease = await this.readOwnershipLease();
    if (!lease) {
      await this.validateOwnershipRecord(this.ownershipMarkerPath);
      const marker = await readJsonFile(this.ownershipMarkerPath, parseInjectedConfigOwner);
      if (!marker) {
        try {
          await access(this.ownershipMarkerPath);
        } catch (error) {
          if (!isMissingPathError(error)) throw error;
        }
        if (existsSync(this.ownershipMarkerPath))
          throw new Error(
            'Cannot verify the existing OpenCode ownership marker; it was left untouched'
          );
      }
      if (marker) {
        this.registrationObserved = true;
        if (marker.port && marker.executable && marker.birthIdentity) {
          const candidate: ManagedServerOwnershipLease = {
            version: 1,
            pid: marker.pid,
            port: marker.port,
            executable: marker.executable,
            birthIdentity: marker.birthIdentity,
            owner: marker.owner,
            host: 'marker-recovery',
            state: 'relinquished',
            createdAt: marker.createdAt,
          };
          let verification: Awaited<ReturnType<OpenCodeProcess['inspectOwnershipLease']>>;
          try {
            verification = await this.inspectOwnershipLease(candidate);
          } catch (error) {
            if (await this.reconnectSavedConnection(signal)) return true;
            throw error;
          }
          if (verification.matches) {
            this._port = candidate.port;
            await this.rememberVerifiedPrivateService(candidate);
            signal?.throwIfAborted();
            return true;
          }
          if (await this.reconnectSavedConnection(signal)) return true;
          if (isProcessAlive(marker.pid)) {
            const birthIdentity = await readProcessBirthIdentity(marker.pid, this.linuxProcRoot);
            if (
              !birthIdentity ||
              matchesBirthIdentity(marker.birthIdentity, birthIdentity, marker.createdAt)
            )
              throw new Error(
                `The marked OpenCode process is still alive but cannot be verified; it was left untouched. ${verification.reason}`
              );
          }
        } else if (isProcessAlive(marker.pid)) {
          // Old markers lacked birth identity. Probe the inherited endpoint, but
          // require the existing marked-listener recovery before process management.
          this._port = marker.port ?? this.originalPort;
          return true;
        } else {
          // A legacy wrapper PID may have exited while its runner survived. Its
          // age or missing PID cannot prove that an unidentified child is dead.
          throw new Error(
            'The legacy OpenCode marker lacks enough identity to verify process retirement; it was left untouched'
          );
        }
      }
      // A corrupt or unreadable record is not permission to start a second runner.
      try {
        await access(this.ownershipLeasePath);
      } catch (error) {
        if (!isMissingPathError(error)) throw error;
        // Another host may have removed the registration after retirement. Keep
        // cached evidence until its process is verified, not until file existence.
        lease = this.ownershipLeaseCandidate ?? this.ownershipLease;
        if (!lease) return false;
      }
      if (!lease)
        throw new Error('Cannot verify the existing OpenCode registration; it was left untouched');
    }
    this.registrationObserved = true;
    let verification: Awaited<ReturnType<OpenCodeProcess['inspectOwnershipLease']>>;
    try {
      verification = await this.inspectOwnershipLease(lease);
    } catch (error) {
      if (await this.reconnectSavedConnection(signal)) return true;
      if (await this.reconnectWithRegisteredCredentials(lease, signal)) return true;
      if (await this.reconnectDiscoveredCredentials(lease, signal)) return true;
      throw error;
    }
    if (!verification.matches) {
      if (await this.reconnectSavedConnection(signal)) return true;
      if (await this.reconnectWithRegisteredCredentials(lease, signal)) return true;
      if (isProcessAlive(lease.pid)) {
        const birthIdentity = await readProcessBirthIdentity(lease.pid, this.linuxProcRoot);
        if (
          !birthIdentity ||
          matchesBirthIdentity(lease.birthIdentity, birthIdentity, lease.createdAt)
        )
          throw new Error(
            `The registered OpenCode process is still alive but its listener cannot be verified. ${verification.reason}`
          );
      }
      // Defer removal to coordinated recovery/publication. Never signal this PID.
      this.clearLocalOwnership(lease.owner, lease.host);
      this._port = this.isAutomaticPort ? lease.port : this.originalPort;
      this.automaticPortSelected = false;
      return false;
    }
    if (!this.isAutomaticPort && lease.portMode === 'auto' && lease.port !== this.originalPort)
      throw new Error(
        'A managed automatic-port server is still running. Clear varro.server.port to reuse it, or stop it explicitly before starting a fixed-port server.'
      );
    this.ownershipLeaseCandidate = lease;
    this.credentialRegistration = null;
    this._port = lease.port;
    this.lastConnectionVerification = Date.now();
    if (lease.password) {
      this.serverPassword = lease.password;
      this.serverUsername = lease.username;
      this.credentialUrl = this.url;
    }
    await this.rememberVerifiedPrivateService(lease);
    signal?.throwIfAborted();
    return true;
  }

  /** Port and enforced private credentials identify attachment, not stop authority. */
  private async reconnectWithRegisteredCredentials(
    lease: ConnectionCredentials,
    signal?: AbortSignal,
    source: 'lease' | 'connection' = 'lease',
    discovered = false,
    currentLaunch?: ChildProcess
  ): Promise<boolean> {
    if (!lease.password || (!discovered && lease.port !== this._port)) return false;
    const url = this.url;
    const path = this.ownershipLeasePath;
    if (!(await this.verifyRegisteredCredentials(lease, signal, source, discovered))) return false;
    signal?.throwIfAborted();
    if (currentLaunch && this._process !== currentLaunch) return false;
    if (this.url !== url || this.ownershipLeasePath !== path)
      throw new ManagedServerConnectionChangedError(
        'OpenCode endpoint changed during credential verification'
      );
    this.clearLocalOwnership();
    // Background ownership preparation can reverify the same credential-only
    // attachment while SSE admission is pending. Preserve its identity unless
    // connection evidence changed; replacement/reset still invalidates old reads.
    const registered = this.credentialRegistration;
    if (
      registered?.url !== url ||
      registered.path !== path ||
      registered.source !== source ||
      registered.discovered !== discovered ||
      registered.lease.port !== lease.port ||
      registered.lease.password !== lease.password ||
      (registered.lease.username || 'opencode') !== (lease.username || 'opencode')
    )
      this.credentialRegistration = { url, path, lease, source, discovered };
    this.serverPassword = lease.password;
    this.serverUsername = lease.username;
    this.credentialUrl = url;
    this.lastConnectionVerification = Date.now();
    logger.info(
      `Reconnected to registered OpenCode credentials on port ${lease.port} without claiming process ownership`
    );
    return true;
  }

  private async reconnectDiscoveredCredentials(
    record: ConnectionCredentials,
    signal?: AbortSignal,
    source: 'lease' | 'connection' = 'lease'
  ): Promise<boolean> {
    if (!this.isAutomaticPort || !record.password) return false;
    const url = this.url;
    const path = this.ownershipLeasePath;
    let endpoint: Endpoint | undefined;
    try {
      endpoint = await withStartupDeadline(
        () => this.discoverSharedEndpoint(),
        3000,
        'Registered OpenCode discovery',
        signal
      );
    } catch {
      signal?.throwIfAborted();
      return false;
    }
    signal?.throwIfAborted();
    if (
      !endpoint ||
      this.url !== url ||
      this.ownershipLeasePath !== path ||
      endpoint.auth?.password !== record.password ||
      (endpoint.auth.username || 'opencode') !== (record.username || 'opencode')
    )
      return false;
    const target = new URL(endpoint.url);
    if (
      target.protocol !== 'http:' ||
      target.hostname !== '127.0.0.1' ||
      !target.port ||
      target.username ||
      target.password
    )
      return false;
    const port = this._port;
    this._port = validateServerPort(Number(target.port));
    let attached = false;
    try {
      attached = await this.reconnectWithRegisteredCredentials(
        record,
        signal,
        source,
        record.port !== this._port
      );
      return attached;
    } finally {
      if (!attached) this._port = port;
    }
  }

  private async verifyRegisteredCredentials(
    lease: ConnectionCredentials,
    parentSignal?: AbortSignal,
    source: 'lease' | 'connection' = 'lease',
    discovered = false
  ): Promise<boolean> {
    if (!lease.password || (!discovered && lease.port !== this._port)) return false;
    const url = this.url;
    const path = this.ownershipLeasePath;
    if (!(await this.verifyEnforcedServerCredentials(lease, parentSignal))) return false;
    const current =
      source === 'connection'
        ? await this.readManagedConnectionRecord()
        : await this.readOwnershipLease();
    return (
      this.url === url &&
      this.ownershipLeasePath === path &&
      current?.port === lease.port &&
      current.password === lease.password &&
      (current.username || 'opencode') === (lease.username || 'opencode')
    );
  }

  private async verifyEnforcedServerCredentials(
    credentials: ConnectionCredentials,
    parentSignal?: AbortSignal
  ): Promise<boolean> {
    if (!credentials.password) return false;
    const url = this.url;
    parentSignal?.throwIfAborted();
    const deadline = AbortSignal.timeout(3000);
    const signal = parentSignal ? AbortSignal.any([parentSignal, deadline]) : deadline;
    try {
      for (const route of ['/api/info', '/api/status', CURRENT_OPENCODE_ENDPOINTS.health]) {
        const endpoint = `${url}${route}`;
        const anonymous = await fetch(endpoint, { redirect: 'error', signal });
        await anonymous.body?.cancel();
        if (anonymous.headers.get('content-type')?.includes('text/html')) continue;
        if (anonymous.status === 404) continue;
        if (anonymous.status !== 401) return false;
        // Reject a listener which accepts arbitrary Authorization headers too.
        const challenge = `varro-check-${randomBytes(16).toString('hex')}`;
        const wrongPassword =
          challenge === credentials.password ? `${challenge}.invalid` : challenge;
        const rejected = await fetch(endpoint, {
          headers: { Authorization: basicAuthorization(wrongPassword, credentials.username) },
          redirect: 'error',
          signal,
        });
        await rejected.body?.cancel();
        if (rejected.status !== 401) return false;
        const authenticated = await fetch(endpoint, {
          headers: {
            Authorization: basicAuthorization(credentials.password, credentials.username),
          },
          redirect: 'error',
          signal,
        });
        if (authenticated.status === 404) {
          await authenticated.body?.cancel();
          continue;
        }
        if (!authenticated.ok) {
          await authenticated.body?.cancel();
          return false;
        }
        if (authenticated.headers.get('content-type')?.includes('text/html')) {
          await authenticated.body?.cancel();
          continue;
        }
        const info = asRecord(await authenticated.json());
        const healthy =
          route === CURRENT_OPENCODE_ENDPOINTS.health
            ? parseHealthResponse(info)?.healthy === true
            : typeof info?.pid === 'number' || info?.ready === true;
        if (!healthy || typeof info?.version !== 'string') continue;
        if (!openCodeApiVersion(info.version)) return false;
        return this.url === url;
      }
    } catch {
      parentSignal?.throwIfAborted();
      // Credential fallback is read-only. Failure retains the original ownership evidence.
    }
    return false;
  }

  get hasCredentialVerifiedConnection(): boolean {
    return this.credentialRegistration !== null;
  }

  private async readManagedConnectionRecord(): Promise<ManagedConnectionRecord | null> {
    const path = `${this.ownershipLeasePath}.credentials`;
    await this.validateOwnershipRecord(path);
    return readJsonFile(path, parseManagedConnectionRecord);
  }

  /** Older builds stored credentials in the vault even when only a marker survived. */
  async recoverLegacyConnectionCredentials(
    secrets: Pick<vscode.SecretStorage, 'get'>,
    signal?: AbortSignal
  ): Promise<void> {
    if (await this.readManagedConnectionRecord()) return;
    const lease = await this.readOwnershipLease();
    if (lease?.password) return;
    await this.validateOwnershipRecord(this.ownershipMarkerPath);
    const marker = await readJsonFile(this.ownershipMarkerPath, parseInjectedConfigOwner);
    const owner = lease?.owner ?? marker?.owner;
    const port = lease?.port ?? marker?.port;
    if (!owner || !port || (!this.isAutomaticPort && port !== this._port)) return;
    const path = this.ownershipLeasePath;
    const encoded = await withStartupDeadline(
      () => secrets.get(`varro.opencode.managedCredentials:${path}`),
      STARTUP_CREDENTIAL_TIMEOUT_MS,
      'Legacy managed credential lookup',
      signal
    );
    signal?.throwIfAborted();
    if (!encoded || this.ownershipLeasePath !== path) return;
    let credentials: Record<string, unknown> | null;
    try {
      credentials = asRecord(JSON.parse(encoded));
    } catch {
      return;
    }
    if (credentials?.owner !== owner) return;
    const record = parseManagedConnectionRecord({
      version: 1,
      owner,
      port,
      createdAt: Date.now(),
      password: credentials.password,
      username: credentials.username,
    });
    if (!record) return;
    // This claim only coordinates a credential copy, never process ownership.
    const claim = this.startupOwnershipClaim ?? (await this.acquireOwnershipClaim({}));
    if (!claim) return;
    try {
      if (await this.readManagedConnectionRecord()) return;
      const currentLease = await this.readOwnershipLease();
      await this.validateOwnershipRecord(this.ownershipMarkerPath);
      const currentMarker = await readJsonFile(this.ownershipMarkerPath, parseInjectedConfigOwner);
      if (
        this.ownershipLeasePath !== path ||
        (currentLease?.owner ?? currentMarker?.owner) !== owner ||
        (currentLease?.port ?? currentMarker?.port) !== port
      )
        return;
      signal?.throwIfAborted();
      await this.writeOwnershipFile(`${path}.credentials`, record);
    } finally {
      if (claim !== this.startupOwnershipClaim) await this.releaseOwnershipClaim(claim);
    }
  }

  private async reconnectSavedConnection(signal?: AbortSignal): Promise<boolean> {
    const connection = await this.readManagedConnectionRecord();
    if (!connection || (!this.isAutomaticPort && connection.port !== this._port)) return false;
    const port = this._port;
    this._port = connection.port;
    let attached = false;
    try {
      attached =
        (await this.reconnectWithRegisteredCredentials(connection, signal, 'connection')) ||
        (await this.reconnectDiscoveredCredentials(connection, signal, 'connection'));
      return attached;
    } finally {
      if (!attached) this._port = port;
    }
  }

  /** Attachment is allowed without claiming process ancestry or lifecycle ownership. */
  async confirmManagedServerConnection(
    proc = this._process,
    signal?: AbortSignal
  ): Promise<boolean> {
    let ownershipError: unknown;
    try {
      if (await this.confirmManagedServerOwnership(proc)) {
        const lease = this.ownershipLease;
        if (lease?.password) {
          try {
            const record: ManagedConnectionRecord = {
              version: 1,
              owner: lease.owner,
              createdAt: lease.createdAt,
              port: lease.port,
              password: lease.password,
            };
            if (lease.username) record.username = lease.username;
            await this.writeOwnershipFile(`${this.ownershipLeasePath}.credentials`, record);
          } catch (error) {
            logger.warn(
              `Could not retain independent OpenCode connection credentials: ${error instanceof Error ? error.message : String(error)}`
            );
          }
        }
        return true;
      }
    } catch (error) {
      ownershipError = error;
    }
    signal?.throwIfAborted();
    const launch = proc ? this.processLaunches.get(proc) : undefined;
    const url = this.url;
    const path = this.ownershipLeasePath;
    const password = this.serverPassword;
    if (
      !proc?.pid ||
      this._process !== proc ||
      !launch ||
      launch.port !== this._port ||
      !password ||
      this.credentialUrl !== url
    ) {
      if (ownershipError) throw ownershipError;
      return false;
    }
    const record: ManagedConnectionRecord = {
      version: 1,
      owner: launch.owner,
      createdAt: Date.now(),
      port: launch.port,
      password,
    };
    if (this.serverUsername) record.username = this.serverUsername;
    if (!(await this.verifyEnforcedServerCredentials(record, signal))) {
      if (ownershipError) throw ownershipError;
      return false;
    }
    signal?.throwIfAborted();
    if (
      this._process !== proc ||
      this.processLaunches.get(proc) !== launch ||
      this.url !== url ||
      this.ownershipLeasePath !== path ||
      this.serverPassword !== password
    )
      return false;
    await this.writeOwnershipFile(`${path}.credentials`, record);
    signal?.throwIfAborted();
    if (!(await this.reconnectWithRegisteredCredentials(record, signal, 'connection', false, proc)))
      return false;
    this.detachProcessListeners(proc);
    this._process = null;
    logger.warn(
      'OpenCode is connected with verified credentials; process ownership is unavailable, so lifecycle operations are disabled'
    );
    return true;
  }

  /** Discovery may find a server registered under another build's fixed-port key. */
  async refreshDiscoveredServerRegistration(signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const port = this._port;
    const discoveredPassword = this.serverPassword;
    const discoveredUsername = this.serverUsername;
    const discoveredCredentialUrl = this.credentialUrl;
    try {
      if (await this.refreshStartupRegistration(signal)) {
        if (this._port === port) return true;
        if (!discoveredPassword || discoveredCredentialUrl !== `http://127.0.0.1:${port}`)
          throw new ManagedServerConnectionChangedError(
            'The OpenCode endpoint changed during registration recovery'
          );
        // A valid old listener is not the endpoint which discovery selected.
        this.credentialRegistration = null;
        this.clearLocalOwnership();
      }
    } catch (error) {
      this._port = port;
      const lease = await this.readOwnershipLease();
      if (
        this.isAutomaticPort &&
        lease?.password &&
        this.credentialUrl === this.url &&
        lease.password === this.serverPassword &&
        (lease.username || 'opencode') === (this.serverUsername || 'opencode') &&
        (await this.reconnectWithRegisteredCredentials(lease, signal, 'lease', lease.port !== port))
      )
        return true;
      throw error;
    }
    this._port = port;
    this.serverPassword = discoveredPassword;
    this.serverUsername = discoveredUsername;
    this.credentialUrl = discoveredCredentialUrl;
    const directories = new Set([dirname(this.ownershipLeasePath)]);
    if (this.checkOwnershipFiles) {
      directories.add(getManagedServerOwnershipDirectory());
      if (!getVarroTestStateDirectory('servers')) directories.add(tmpdir());
    }
    const candidates = new Set<string>();
    const credentialCandidates = new Map<string, ManagedServerOwnershipLease>();
    const samePortCredentials = new Map<string, ManagedServerOwnershipLease>();
    const attachmentCandidates = new Map<
      string,
      { record: ConnectionCredentials; source: 'lease' | 'connection' }
    >();
    for (const directory of directories) {
      let entries: Dirent[];
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        if (isMissingPathError(error)) continue;
        throw error;
      }
      for (const entry of entries) {
        if (/^varro-opencode-server-\d+\.json\.credentials$/.test(entry.name)) {
          const path = join(directory, entry.name);
          await this.validateOwnershipRecord(path);
          const record = await readJsonFile(path, parseManagedConnectionRecord);
          if (
            record &&
            this.credentialUrl === this.url &&
            record.password === this.serverPassword &&
            (record.username || 'opencode') === (this.serverUsername || 'opencode')
          )
            attachmentCandidates.set(path.slice(0, -'.credentials'.length), {
              record,
              source: 'connection',
            });
          continue;
        }
        if (!/^varro-opencode-server-\d+\.json(?:\.managed)?$/.test(entry.name)) continue;
        const path = join(directory, entry.name);
        const leasePath = path.endsWith('.managed') ? path.slice(0, -'.managed'.length) : path;
        const record = await readJsonFile(path, (value) =>
          path.endsWith('.managed')
            ? parseInjectedConfigOwner(value)
            : parseManagedServerOwnershipLease(value)
        );
        if (!record) continue;
        const lease = parseManagedServerOwnershipLease(record);
        const matchingCredentials =
          this.credentialUrl === this.url &&
          !!lease?.password &&
          lease.password === this.serverPassword &&
          (lease.username || 'opencode') === (this.serverUsername || 'opencode');
        if (matchingCredentials && lease) {
          await this.validateOwnershipRecord(path);
          attachmentCandidates.set(leasePath, { record: lease, source: 'lease' });
          if (lease.port === port) samePortCredentials.set(leasePath, lease);
          else if (this.isAutomaticPort) credentialCandidates.set(leasePath, lease);
        }
        if (record.port !== port || !record.executable || !record.birthIdentity) continue;
        await this.validateOwnershipRecord(path);
        const identity: ManagedServerOwnershipLease = {
          version: 1,
          pid: record.pid,
          port,
          executable: record.executable,
          birthIdentity: record.birthIdentity,
          owner: record.owner,
          host: 'discovery-verification',
          state: 'relinquished',
          createdAt: record.createdAt,
        };
        try {
          if (await this.matchesOwnershipLease(identity)) candidates.add(leasePath);
        } catch (error) {
          if (!matchingCredentials || !lease || lease.port !== port) throw error;
          // Unavailable OS evidence can still permit credential-only attachment.
        }
      }
    }
    if (candidates.size > 1)
      throw new Error(
        'Conflicting Varro registrations identify this OpenCode server; the records were left untouched'
      );
    const path = candidates.values().next().value;
    if (!path) {
      const selected = [...samePortCredentials].toSorted(
        (a, b) => b[1].createdAt - a[1].createdAt || a[0].localeCompare(b[0])
      )[0];
      if (selected) {
        this.ownershipLeasePath = selected[0];
        return this.refreshStartupRegistration(signal);
      }
      const attach = async () => {
        const previousPath = this.ownershipLeasePath;
        for (const [candidatePath, candidate] of attachmentCandidates) {
          if (!this.isAutomaticPort && candidate.record.port !== port) continue;
          this.ownershipLeasePath = candidatePath;
          if (
            await this.reconnectWithRegisteredCredentials(
              candidate.record,
              signal,
              candidate.source,
              candidate.record.port !== port
            )
          )
            return true;
        }
        this.ownershipLeasePath = previousPath;
        return false;
      };
      try {
        if (await this.recoverCredentialBackedSharedServer(credentialCandidates, signal))
          return true;
      } catch (error) {
        if (await attach()) return true;
        throw error;
      }
      return attach();
    }
    // Use the original lease/marker/claim path. Never copy a live registration
    // into the automatic key and create a second ownership authority.
    this.ownershipLeasePath = path;
    this.clearLocalOwnership();
    return this.refreshStartupRegistration(signal);
  }

  /** A CLI replacement can keep Varro's credentials while changing PID and port. */
  private async recoverCredentialBackedSharedServer(
    candidates: Map<string, ManagedServerOwnershipLease>,
    signal?: AbortSignal
  ): Promise<boolean> {
    if (!candidates.size) return false;
    const url = this.url;
    const port = this._port;
    const pids = await findListeningPids(port, this.linuxProcRoot);
    if (pids.length !== 1) return false;
    const pid = pids[0]!;
    const [executable, birthIdentity, account] = await Promise.all([
      readProcessExecutable(pid, this.linuxProcRoot),
      readProcessBirthIdentity(pid, this.linuxProcRoot),
      inspectLocalServerAccount(port),
    ]);
    if (
      !executable ||
      !birthIdentity ||
      account.kind === 'different-user' ||
      (account.kind === 'same-user' && !account.identity) ||
      (account.identity !== undefined && !account.identity.startsWith(`${pid}:${birthIdentity}:`))
    )
      return false;
    const retired = [];
    for (const [path, lease] of candidates) {
      if (!(await this.matchesExecutableIdentity(lease.executable, executable))) continue;
      if (!(await this.isRegisteredProcessRetired(lease))) return false;
      retired.push({ path, lease });
    }
    // Several retired launches may share the service password. All windows use
    // the newest record, with a stable path tie-break, rather than new authorities.
    retired.sort((a, b) => b.lease.createdAt - a.lease.createdAt || a.path.localeCompare(b.path));
    const selected = retired[0];
    if (!selected) return false;
    const authorization = basicAuthorization(selected.lease.password!, selected.lease.username);
    const requestSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(3000)])
      : AbortSignal.timeout(3000);
    let info: Record<string, unknown> | null = null;
    // The supported v2 floor exposes listener identity at /api/status.
    for (const route of ['/api/info', '/api/status']) {
      const infoUrl = `${url}${route}`;
      const anonymous = await fetch(infoUrl, { redirect: 'error', signal: requestSignal });
      await anonymous.body?.cancel();
      if (anonymous.status === 404) continue;
      if (anonymous.status !== 401) return false;
      const response = await fetch(infoUrl, {
        headers: { Authorization: authorization },
        redirect: 'error',
        signal: requestSignal,
      });
      if (response.status === 404) {
        await response.body?.cancel();
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        return false;
      }
      info = asRecord(await response.json());
      break;
    }
    if (
      info?.pid !== pid ||
      typeof info.version !== 'string' ||
      openCodeApiVersion(info.version) !== 2
    )
      return false;
    signal?.throwIfAborted();
    const previousPath = this.ownershipLeasePath;
    this.ownershipLeasePath = selected.path;
    const claim =
      (this.startupOwnershipClaim?.path === `${selected.path}.claim`
        ? this.startupOwnershipClaim
        : null) ?? (await this.acquireOwnershipClaim());
    if (!claim) {
      this.ownershipLeasePath = previousPath;
      throw new Error(
        'Another Varro window is recovering the shared OpenCode service; retry shortly'
      );
    }
    try {
      const current = await this.readOwnershipLease();
      if (!current || JSON.stringify(current) !== JSON.stringify(selected.lease)) {
        if (
          current &&
          current.password === selected.lease.password &&
          (await this.matchesOwnershipLease(current))
        )
          return this.refreshStartupRegistration();
        throw new Error('The Varro registration changed during shared-service recovery; retry');
      }
      const lease: ManagedServerOwnershipLease = {
        version: 1,
        pid,
        port,
        executable,
        birthIdentity,
        owner: randomBytes(16).toString('hex'),
        host: this.hostOwner,
        ...(await this.readOwnershipHostIdentity()),
        state: 'active',
        createdAt: Date.now(),
        portMode: 'auto',
        password: selected.lease.password,
        username: selected.lease.username,
      };
      const verifiedAccount = await inspectLocalServerAccount(port);
      if (
        this.url !== url ||
        verifiedAccount.kind === 'different-user' ||
        (verifiedAccount.kind === 'same-user' && !verifiedAccount.identity) ||
        (verifiedAccount.identity !== undefined &&
          (!verifiedAccount.identity.startsWith(`${pid}:${birthIdentity}:`) ||
            (account.identity !== undefined && verifiedAccount.identity !== account.identity))) ||
        !(await this.isRegisteredProcessRetired(current)) ||
        !(await this.matchesOwnershipLease(lease))
      )
        throw new Error(
          'The OpenCode listener changed during shared-service recovery; it was left untouched'
        );
      // The replacement did not inherit Varro's injected config. Do not claim
      // that config or retain the old token which late host cleanup could remove.
      // Unknown account evidence is not same-user proof. Provenance comes from
      // the private retired Varro lease, enforced matching credentials, and the
      // reverified listener/executable/birth identity, not OpenCode discovery alone.
      signal?.throwIfAborted();
      await this.writeOwnershipMarker(lease);
      await this.writeOwnershipLease(lease);
      this.clearLocalOwnership();
      this.adoptManagedServerOwnership(lease);
      this.lastConnectionVerification = Date.now();
      if (signal?.aborted) {
        // Finish the publication as a recoverable registration, not active
        // ownership retained by a cancelled editor connection.
        await this.writeOwnershipLease({ ...lease, state: 'relinquished' });
        this.clearLocalOwnership();
        signal.throwIfAborted();
      }
      logger.info(`Recovered Varro-managed shared OpenCode service PID ${pid} on port ${port}`);
      return true;
    } finally {
      if (claim !== this.startupOwnershipClaim) await this.releaseOwnershipClaim(claim);
    }
  }

  private async isRegisteredProcessRetired(lease: ManagedServerOwnershipLease): Promise<boolean> {
    try {
      process.kill(lease.pid, 0);
    } catch (error) {
      return asRecord(error)?.code === 'ESRCH';
    }
    const birthIdentity = await readProcessBirthIdentity(lease.pid, this.linuxProcRoot);
    return (
      !!birthIdentity && !matchesBirthIdentity(lease.birthIdentity, birthIdentity, lease.createdAt)
    );
  }

  async verifyManagedServerConnection(reconnect = false) {
    const credentialRegistration = this.credentialRegistration;
    if (credentialRegistration) {
      if (
        credentialRegistration.url !== this.url ||
        credentialRegistration.path !== this.ownershipLeasePath
      )
        throw new ManagedServerConnectionChangedError(
          'The registered OpenCode endpoint changed; reconnect to verify it'
        );
      if (!reconnect && Date.now() - this.lastConnectionVerification < 1000) return;
      if (this.connectionVerification) return this.connectionVerification;
      const operation = (async () => {
        if (
          credentialRegistration.url !== this.url ||
          credentialRegistration.path !== this.ownershipLeasePath ||
          !(await this.verifyRegisteredCredentials(
            credentialRegistration.lease,
            undefined,
            credentialRegistration.source,
            credentialRegistration.discovered
          )) ||
          this.credentialRegistration !== credentialRegistration
        )
          throw new ManagedServerConnectionChangedError(
            'The registered OpenCode endpoint or credentials changed; reconnect to verify them'
          );
        this.lastConnectionVerification = Date.now();
      })();
      this.connectionVerification = operation;
      try {
        await operation;
      } finally {
        if (this.connectionVerification === operation) this.connectionVerification = null;
      }
      return;
    }
    const lease = this.ownershipLeaseCandidate ?? this.ownershipLease;
    if (!lease) return;
    if (lease.port !== this._port)
      throw new ManagedServerConnectionChangedError(
        'The managed OpenCode endpoint changed; reconnect to verify its registration'
      );
    if (!reconnect && Date.now() - this.lastConnectionVerification < 1000) return;
    if (this.connectionVerification) return this.connectionVerification;
    const operation = (async () => {
      const verification = await this.inspectOwnershipLease(lease);
      if (!verification.matches) {
        const message = `The managed OpenCode listener could not be verified; its registration was retained for recovery. ${verification.reason}`;
        if (verification.inconclusive) throw new Error(message);
        throw new ManagedServerConnectionChangedError(
          `The managed OpenCode listener changed; its registration was retained for recovery. ${verification.reason}`
        );
      }
      this.lastConnectionVerification = Date.now();
    })();
    this.connectionVerification = operation;
    try {
      await operation;
    } finally {
      if (this.connectionVerification === operation) this.connectionVerification = null;
    }
  }

  get connectionVerificationExpiresAt(): number {
    return this.credentialRegistration || this.ownershipLeaseCandidate || this.ownershipLease
      ? this.lastConnectionVerification + 1000
      : Number.POSITIVE_INFINITY;
  }

  private matchesConnectionRegistration(
    recorded: ManagedServerOwnershipLease | null,
    expected: ManagedServerOwnershipLease
  ): boolean {
    // Host handoff changes lifecycle ownership, not the admitted listener.
    return (
      !!recorded &&
      recorded.owner === expected.owner &&
      recorded.port === expected.port &&
      recorded.pid === expected.pid &&
      recorded.birthIdentity === expected.birthIdentity &&
      normalizeExecutableIdentity(recorded.executable) ===
        normalizeExecutableIdentity(expected.executable)
    );
  }

  /** Quiet attachment requires private provenance verified by process identity or enforced credentials. */
  async verifyManagedServerAdmission(): Promise<boolean> {
    if (this.credentialRegistration) {
      await this.verifyManagedServerConnection(true);
      return true;
    }
    const url = this.url;
    // Registration can be published during editor handoff, or discovered under
    // a different configured-port key. Recover it before requesting consent.
    if (!this.ownershipLeaseCandidate && !this.ownershipLease)
      await this.refreshDiscoveredServerRegistration();
    if (this.url !== url)
      throw new ManagedServerConnectionChangedError(
        'The managed OpenCode endpoint changed during registration recovery'
      );
    if (this.credentialRegistration) {
      await this.verifyManagedServerConnection(true);
      return true;
    }
    const expected = this.ownershipLeaseCandidate ?? this.ownershipLease;
    const path = this.ownershipLeasePath;
    if (!expected) {
      // A surviving private marker still proves Varro launch provenance. Do not
      // claim lifecycle ownership here; normal ownership preparation does that.
      await this.validateOwnershipRecord(this.ownershipMarkerPath);
      const marker = await readJsonFile(this.ownershipMarkerPath, parseInjectedConfigOwner);
      if (!marker?.port || !marker.executable || !marker.birthIdentity) return false;
      const listeners = await findListeningPids(this._port, this.linuxProcRoot);
      const identity: ManagedServerOwnershipLease = {
        version: 1,
        pid: marker.pid,
        port: marker.port,
        executable: marker.executable,
        birthIdentity: marker.birthIdentity,
        owner: marker.owner,
        host: 'marker-admission',
        state: 'relinquished',
        createdAt: marker.createdAt,
      };
      if (marker.port !== this._port || listeners.length !== 1 || listeners[0] !== marker.pid)
        throw new ManagedServerConnectionChangedError(
          `The marked OpenCode listener changed; expected sole PID ${marker.pid} on port ${marker.port}, observed port ${this._port} with listening PIDs: ${listeners.join(', ') || 'none'}. Its ownership evidence was retained for recovery.`
        );
      const verification = await this.inspectOwnershipLease(identity);
      if (
        !verification.matches ||
        this.url !== url ||
        this.ownershipLeasePath !== path ||
        ((this.ownershipLeaseCandidate ?? this.ownershipLease) &&
          !this.matchesConnectionRegistration(
            this.ownershipLeaseCandidate ?? this.ownershipLease,
            identity
          ))
      )
        throw new ManagedServerConnectionChangedError(
          `The marked OpenCode listener changed; its ownership evidence was retained for recovery. ${verification.matches ? 'The endpoint or launch registration changed during verification.' : verification.reason}`
        );
      await this.validateOwnershipRecord(this.ownershipMarkerPath);
      const current = await readJsonFile(this.ownershipMarkerPath, parseInjectedConfigOwner);
      if (
        JSON.stringify(current) !== JSON.stringify(marker) ||
        this.url !== url ||
        this.ownershipLeasePath !== path ||
        ((this.ownershipLeaseCandidate ?? this.ownershipLease) &&
          !this.matchesConnectionRegistration(
            this.ownershipLeaseCandidate ?? this.ownershipLease,
            identity
          ))
      )
        throw new ManagedServerConnectionChangedError(
          'The OpenCode ownership marker changed during verification'
        );
      return true;
    }
    const recorded = await this.readOwnershipLease();
    if (
      !recorded ||
      !this.matchesConnectionRegistration(recorded, expected) ||
      recorded.port !== this._port
    )
      throw new ManagedServerConnectionChangedError(
        'The managed OpenCode registration changed; reconnect to verify it'
      );
    const listeners = await findListeningPids(recorded.port, this.linuxProcRoot);
    if (listeners.length !== 1 || listeners[0] !== recorded.pid)
      throw new ManagedServerConnectionChangedError(
        'The managed OpenCode listener changed; its registration was retained for recovery'
      );
    await this.verifyManagedServerConnection(true);
    if (
      this.url !== url ||
      this.ownershipLeasePath !== path ||
      !this.matchesConnectionRegistration(
        this.ownershipLeaseCandidate ?? this.ownershipLease,
        expected
      )
    )
      throw new ManagedServerConnectionChangedError(
        'The managed OpenCode connection changed during verification'
      );
    return true;
  }

  get connectionIdentity():
    | Pick<ManagedServerOwnershipLease, 'port' | 'pid' | 'birthIdentity' | 'executable'>
    | undefined {
    if (this.credentialRegistration) return undefined;
    const lease = this.ownershipLeaseCandidate ?? this.ownershipLease;
    return lease
      ? {
          port: lease.port,
          pid: lease.pid,
          birthIdentity: lease.birthIdentity,
          executable: lease.executable,
        }
      : undefined;
  }

  async persistManagedServerCredentials(secrets: Pick<vscode.SecretStorage, 'store'>) {
    const lease = this.ownershipLease;
    if (!lease?.password || lease.port !== this._port) return;
    await secrets.store(
      `varro.opencode.managedCredentials:${this.ownershipLeasePath}`,
      JSON.stringify({
        owner: lease.owner,
        username: lease.username || 'opencode',
        password: lease.password,
      })
    );
    // Retain the private lease credential while older builds/other profiles can
    // own this live process. SecretStorage is not a cross-editor lock or registry.
  }

  async restoreManagedServerCredentials(
    secrets: Pick<vscode.SecretStorage, 'get'>,
    signal?: AbortSignal
  ) {
    const lease = this.ownershipLeaseCandidate ?? this.ownershipLease;
    if (!lease || lease.port !== this._port) return;
    // Registration already copied this verified private lease credential. The
    // editor vault can be slow/unavailable on Windows and is only a fallback.
    if (lease.password) return;
    const url = this.url;
    const encoded = await withStartupDeadline(
      () => secrets.get(`varro.opencode.managedCredentials:${this.ownershipLeasePath}`),
      STARTUP_CREDENTIAL_TIMEOUT_MS,
      'Managed credential lookup',
      signal
    );
    signal?.throwIfAborted();
    if (this.url !== url || (this.ownershipLeaseCandidate ?? this.ownershipLease) !== lease) return;
    if (!encoded) return;
    let credentials: Record<string, unknown> | null;
    try {
      credentials = asRecord(JSON.parse(encoded));
    } catch {
      return;
    }
    if (
      credentials?.owner !== lease.owner ||
      typeof credentials.password !== 'string' ||
      !credentials.password ||
      typeof credentials.username !== 'string' ||
      !credentials.username ||
      credentials.username.includes(':') ||
      (lease.username && lease.username !== credentials.username) ||
      (lease.password && lease.password !== credentials.password)
    )
      return;
    this.serverPassword = credentials.password;
    this.serverUsername = credentials.username;
    this.credentialUrl = this.url;
  }

  async acquireManagedServerLaunchClaim(
    signal: AbortSignal,
    onWaiting?: () => void
  ): Promise<() => Promise<void>> {
    signal.throwIfAborted();
    // Recursive startup retries borrow the outer claim rather than deadlocking
    // while their parent waits for the retry to finish.
    if (this.restartOwnershipClaim || this.startupOwnershipClaim) return async () => {};
    const startedAt = Date.now();
    let reportedWaiting = false;
    let failingSince: number | undefined;
    for (;;) {
      signal.throwIfAborted();
      const { claim, error } = await this.tryOwnershipClaim();
      if (claim) {
        if (signal.aborted) {
          await this.releaseOwnershipClaim(claim);
          signal.throwIfAborted();
        }
        this.startupOwnershipClaim = claim;
        let released = false;
        return async () => {
          if (released) return;
          released = true;
          if (this.startupOwnershipClaim === claim) this.startupOwnershipClaim = null;
          await this.releaseOwnershipClaim(claim);
        };
      }
      // Only an existing claim means that another window is busy.
      failingSince = error ? (failingSince ?? Date.now()) : undefined;
      if (
        error &&
        (process.platform !== 'win32' || Date.now() - failingSince! >= WINDOWS_CLAIM_ERROR_GRACE_MS)
      )
        throw this.claimAccessError(error);
      const waitedMs = Date.now() - startedAt;
      if (waitedMs >= LAUNCH_CLAIM_TIMEOUT_MS)
        throw new RetryableStartupError(
          'Another Varro window is still starting OpenCode. Close or reload that window, then retry.'
        );
      if (!reportedWaiting && !error && waitedMs >= LAUNCH_CLAIM_WAIT_NOTICE_MS) {
        reportedWaiting = true;
        signal.throwIfAborted();
        onWaiting?.();
      }
      // Each check can inspect the owning process, so a long wait polls less often.
      await delay(reportedWaiting ? 500 : 100);
    }
  }

  private claimAccessError(cause: Error): Error {
    return new Error(
      `Varro cannot coordinate OpenCode between windows because it cannot create ${this.ownershipLeasePath}.claim: ${cause.message}`,
      { cause }
    );
  }

  selectAutomaticPort(force = false) {
    if (!this.isAutomaticPort || (this.automaticPortSelected && !force)) return;
    let port: number;
    do port = randomInt(49_152, MAX_SERVER_PORT + 1);
    while (port === this._port);
    this._port = port;
    this.automaticPortSelected = true;
  }

  set port(value: number) {
    this._port = validateServerPort(value);
  }

  get url(): string {
    return `http://127.0.0.1:${this._port}`;
  }

  get isAutoStartEnabled(): boolean {
    return this.autoStart;
  }

  updateLaunchSettings(options: { autoStart: boolean; command: string }) {
    const command = options.command.trim();
    if (command !== this.command) {
      this.command = command;
      this.clearResolvedCommandCache();
    }
    this.autoStart = options.autoStart;
  }

  get isAutoUpdateEnabled(): boolean {
    return vscode.workspace.getConfiguration('varro').get<boolean>('server.autoUpdate', true);
  }

  get isAutoRestartEnabled(): boolean {
    return vscode.workspace.getConfiguration('varro').get<boolean>('server.autoRestart', true);
  }

  /**
   * Identifies a published server that a stopped window could attach to. It grants no
   * rights: attaching still verifies the registration and its credentials.
   */
  async readReplacementEvidence(): Promise<string | null> {
    const lease = await this.readOwnershipLease();
    if (lease && isProcessAlive(lease.pid)) return `lease:${lease.owner}`;
    const connection = await this.readManagedConnectionRecord();
    return connection ? `connection:${connection.owner}:${connection.createdAt}` : null;
  }

  private get launchFailurePath(): string {
    return `${this.ownershipLeasePath}.failure`;
  }

  /**
   * Lets every window share one restart budget and the reason only the launching window saw.
   * `at` is when the failure happened, because its report can be delayed.
   */
  async recordLaunchFailure(count: number, reason: string, at = Date.now()): Promise<void> {
    try {
      const current = await readJsonFile(this.launchFailurePath, asRecord);
      if (typeof current?.at === 'number' && current.at > at && current.at <= Date.now()) return;
      await this.writeOwnershipFile(this.launchFailurePath, { count, reason, at });
    } catch {
      // Other windows then use their own budget and a message without the reason.
    }
  }

  async readLaunchFailure(): Promise<LaunchFailureRecord | null> {
    const [record, reset] = await Promise.all([
      readJsonFile(this.launchFailurePath, asRecord),
      readJsonFile(`${this.launchFailurePath}-reset`, asRecord),
    ]);
    if (
      !record ||
      !Number.isSafeInteger(record.count) ||
      typeof record.at !== 'number' ||
      typeof record.reason !== 'string' ||
      record.at > Date.now() ||
      Date.now() - record.at > LAUNCH_FAILURE_LIFETIME_MS ||
      (typeof reset?.at === 'number' && reset.at >= record.at && reset.at <= Date.now())
    )
      return null;
    return { count: record.count as number, at: record.at, reason: record.reason.slice(0, 1000) };
  }

  /**
   * The reset has its own file, so a delayed failure report can never replace it. Call this only
   * while holding the launch claim, before the launch that the user asked for.
   */
  async clearLaunchFailure(): Promise<void> {
    try {
      await this.writeOwnershipFile(`${this.launchFailurePath}-reset`, { at: Date.now() });
    } catch {
      // The explicit restart itself does not use the budget.
    }
  }

  get isSimulatingMissingCli(): boolean {
    return this.simulateMissingCli;
  }

  get process(): ChildProcess | null {
    return this._process;
  }

  set process(value: ChildProcess | null) {
    this._process = value;
  }

  get managedProcess(): boolean {
    return this._managedProcess;
  }

  get hasConfirmedManagedProcess(): boolean {
    return !!this._process && this.processLaunches.get(this._process)?.ownershipConfirmed === true;
  }

  set managedProcess(value: boolean) {
    this._managedProcess = value;
  }

  get managedProcessId(): number | null {
    return this._process?.pid ?? this.ownershipLease?.pid ?? null;
  }

  get isAdoptedManagedServer(): boolean {
    return (
      this._managedProcess &&
      !this._process &&
      this.ownershipLease?.host === this.hostOwner &&
      this.ownershipLease.state === 'active'
    );
  }

  async needsRuntimeConfigRecovery(): Promise<boolean> {
    const lease = this.ownershipLease;
    if (
      !this._managedProcess ||
      !lease ||
      lease.host !== this.hostOwner ||
      lease.state !== 'active'
    )
      return false;
    return !lease.configPath || this.isMissingManagedInjectedConfig(lease);
  }

  async hasRuntimeConfigRecoveryCandidate(): Promise<boolean> {
    const lease = this.ownershipLeaseCandidate ?? this.ownershipLease;
    return !!lease && (!lease.configPath || this.isMissingManagedInjectedConfig(lease));
  }

  get serverOwnership(): OpenCodeServerOwnership {
    if (this._managedProcess) return 'current-host';
    if (this.foreignActiveOwnership && this.ownershipLease) return 'other-host';
    return 'unmanaged';
  }

  get hasOwnershipLeaseCandidate(): boolean {
    return this.ownershipLeaseCandidate !== null;
  }

  get hasForeignActiveOwnership(): boolean {
    return this.foreignActiveOwnership;
  }

  get processStdoutHandler(): ((data: Buffer) => void) | null {
    return this._processStdoutHandler;
  }

  set processStdoutHandler(value: ((data: Buffer) => void) | null) {
    this._processStdoutHandler = value;
  }

  get processStderrHandler(): ((data: Buffer) => void) | null {
    return this._processStderrHandler;
  }

  set processStderrHandler(value: ((data: Buffer) => void) | null) {
    this._processStderrHandler = value;
  }

  get processExitHandler(): ((code: number | null, signal: NodeJS.Signals | null) => void) | null {
    return this._processExitHandler;
  }

  set processExitHandler(
    value: ((code: number | null, signal: NodeJS.Signals | null) => void) | null
  ) {
    this._processExitHandler = value;
  }

  get processErrorHandler(): ((err: Error) => void) | null {
    return this._processErrorHandler;
  }

  set processErrorHandler(value: ((err: Error) => void) | null) {
    this._processErrorHandler = value;
  }

  async prepareForHealthyExistingServer(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.credentialRegistration?.discovered) {
      // This attachment already followed a replacement to another port. Rechecking
      // the retired record via startup temporarily selects its old port and races
      // SSE admission. Verify the selected endpoint without claiming ownership.
      await this.verifyManagedServerConnection(true);
      signal?.throwIfAborted();
      return;
    }
    if (this.credentialRegistration) {
      // Credential fallback can follow one missed OS observation of our original
      // process. Recheck its private lease before making attachment permanent.
      // Changed or still-unverifiable processes retain credential-only attachment.
      await this.refreshStartupRegistration(signal);
      signal?.throwIfAborted();
      if (this.credentialRegistration) return;
    }
    if (this._managedProcess && this.ownershipLease) {
      this.portFallbackAttempts = Math.max(0, this._port - this.originalPort);
      this.portInUseDetected = false;
      return;
    }
    if (await this.takeOwnershipOfExistingServer()) {
      this.portFallbackAttempts = 0;
      this.portInUseDetected = false;
      return;
    }
    this._managedProcess = false;
    this.portFallbackAttempts = 0;
    this.portInUseDetected = false;
    await this.cleanupInjectedConfigFile();
    logger.info(
      'Varro cannot inject its runtime-only Ask agent into an existing shared or externally managed OpenCode server. Only agents already configured on that server are available.'
    );
  }

  async revalidateAdoptedManagedServer(): Promise<boolean> {
    const lease = this.isAdoptedManagedServer ? this.ownershipLease : null;
    if (!lease) return false;
    if (await this.matchesOwnershipLease(lease)) return true;
    if (!this.isAdoptedManagedServer || this.ownershipLease !== lease) return false;
    // One empty listener observation is not proof that the live process retired.
    if (!(await this.isRegisteredProcessRetired(lease))) return true;
    if (!this.isAdoptedManagedServer || this.ownershipLease !== lease) return false;

    await Promise.all([
      this.clearManagedServerOwnership(lease.owner, lease.host),
      this.cleanupInjectedConfigFile(lease.configPath ?? this.injectedConfigPath),
    ]);
    return false;
  }

  async recoverManagedServerOwnership(): Promise<boolean> {
    if (this.credentialRegistration) return false;
    if (this._process && this._managedProcess) return true;
    const lease = this.ownershipLeaseCandidate;
    if (!lease) return false;
    const verification = await this.inspectOwnershipLease(lease);
    if (!verification.matches) {
      if (!(await this.isRegisteredProcessRetired(lease))) {
        logger.warn(
          `Managed OpenCode recovery could not verify the live process; its lease was retained. ${verification.reason}`
        );
        return false;
      }
      await this.removeOwnershipLease(lease.owner, lease.host);
      this._port = this.originalPort;
      return false;
    }
    if (lease.host === this.hostOwner && lease.state === 'active') {
      if (
        lease.configPath &&
        !(await this.matchesInjectedConfigOwner(lease)) &&
        !(await this.isMissingManagedInjectedConfig(lease))
      )
        throw new Error('Managed OpenCode ownership no longer matches its temporary config');
      this.adoptManagedServerOwnership(lease);
      return true;
    }
    if (lease.state === 'active' && (await this.isOwnershipHostAlive(lease))) {
      this.observeForeignManagedServer(lease);
      this.foreignActiveOwnership = true;
      return false;
    }
    return this.claimManagedServerOwnership(lease, true);
  }

  refreshManagedServerOwnership(): Promise<boolean> {
    if (this.credentialRegistration) return Promise.resolve(false);
    if (this.ownershipRefreshOperation) return this.ownershipRefreshOperation;
    const operation = this.runManagedServerOwnershipRefresh();
    this.ownershipRefreshOperation = operation;
    const finish = () => {
      if (this.ownershipRefreshOperation === operation) this.ownershipRefreshOperation = null;
    };
    void operation.then(finish, finish);
    return operation;
  }

  acquireManagedServerRestartOwnership(): (() => Promise<void>) | Promise<() => Promise<void>> {
    if (!this.ownershipLease && !this.foreignActiveOwnership) {
      return () => Promise.resolve();
    }
    return this.runManagedServerRestartOwnershipAcquisition();
  }

  private async runManagedServerRestartOwnershipAcquisition(): Promise<() => Promise<void>> {
    const { claim, error } = await this.tryOwnershipClaim();
    if (error) throw this.claimAccessError(error);
    if (!claim) {
      throw new RestartInProgressError(
        'Another Varro window is already restarting the OpenCode server'
      );
    }

    this.restartOwnershipClaim = claim;
    const release = async () => {
      if (this.restartOwnershipClaim === claim) this.restartOwnershipClaim = null;
      await this.releaseOwnershipClaim(claim);
    };

    try {
      const lease = await this.readOwnershipLease();
      if (!lease) {
        if (!this.ownershipLease) {
          await this.takeOwnershipOfMarkedListener(await this.readOwnershipHostIdentity());
        }
        return release;
      }
      if (!(await this.matchesOwnershipLease(lease))) {
        // Never start a second server beside one that only could not be verified.
        if (!(await this.isRegisteredProcessRetired(lease)))
          throw new Error(
            `OpenCode PID ${lease.pid} is still running but does not listen on port ${lease.port}, so it was left untouched. If it does not exit, stop that process and restart the server.`
          );
        await this.removeOwnershipLease(lease.owner, lease.host);
        return release;
      }
      if (
        lease.configPath &&
        !(await this.matchesInjectedConfigOwner(lease)) &&
        !(await this.isMissingManagedInjectedConfig(lease))
      ) {
        throw new Error('Managed OpenCode ownership no longer matches its temporary config');
      }

      const claimed: ManagedServerOwnershipLease = {
        ...lease,
        host: this.hostOwner,
        state: 'active',
      };
      delete claimed.hostPid;
      delete claimed.hostBirthIdentity;
      Object.assign(claimed, await this.readOwnershipHostIdentity());
      await this.writeOwnershipLease(claimed);
      this.adoptManagedServerOwnership(claimed);
      return release;
    } catch (err) {
      await release();
      throw err;
    }
  }

  hasTransferredManagedServerOwnership(proc: ChildProcess): boolean {
    const launch = this.processLaunches.get(proc);
    if (!launch) return false;
    try {
      const lease = parseManagedServerOwnershipLease(
        JSON.parse(readFileSync(this.ownershipLeasePath, 'utf-8'))
      );
      return !!lease && lease.owner === launch.owner && lease.host !== this.hostOwner;
    } catch {
      return false;
    }
  }

  async takeOwnershipOfExistingServer(): Promise<boolean> {
    if (this.credentialRegistration) return false;
    if (this._managedProcess || this._process) {
      return false;
    }
    if (await this.readOwnershipLease()) {
      await this.refreshManagedServerOwnership();
      if (this._managedProcess || this.foreignActiveOwnership) return this._managedProcess;
      if (await this.readOwnershipLease()) return false;
    }

    const claim = await this.acquireOwnershipClaim();
    if (!claim) return false;

    try {
      if (await this.readOwnershipLease()) return false;
      return await this.takeOwnershipOfMarkedListener(await this.readOwnershipHostIdentity());
    } finally {
      await this.releaseOwnershipClaim(claim);
    }
  }

  private async takeOwnershipOfMarkedListener(
    ownershipHostIdentity: Pick<ManagedServerOwnershipLease, 'hostPid' | 'hostBirthIdentity'>
  ): Promise<boolean> {
    const listeners = await findListeningPids(this._port, this.linuxProcRoot);
    if (listeners.length !== 1) return false;
    const pid = listeners[0]!;
    const [executable, birthIdentity] = await Promise.all([
      readProcessExecutable(pid, this.linuxProcRoot),
      readProcessBirthIdentity(pid, this.linuxProcRoot),
    ]);
    if (!executable || !birthIdentity) return false;
    const processOwner =
      (await this.readMatchingOwnershipMarker(pid, executable, birthIdentity)) ??
      (await this.findInjectedConfigOwner(pid, executable, birthIdentity));
    if (!processOwner) return false;
    const lease: ManagedServerOwnershipLease = {
      version: 1,
      pid,
      port: this._port,
      executable,
      birthIdentity,
      owner: processOwner.owner,
      host: this.hostOwner,
      ...ownershipHostIdentity,
      state: 'active',
      createdAt: processOwner.createdAt,
    };
    if (processOwner.configPath) lease.configPath = processOwner.configPath;
    if (this.serverPassword && this.credentialUrl === this.url) {
      lease.password = this.serverPassword;
      if (this.serverUsername) lease.username = this.serverUsername;
    }
    if (
      !(await this.matchesOwnershipLease(lease)) ||
      !(await this.matchesInjectedConfigOwner(lease))
    ) {
      return false;
    }
    await this.writeOwnershipMarker(lease);
    await this.writeOwnershipLease(lease);
    this.adoptManagedServerOwnership(lease);
    logger.info(`Took ownership of existing OpenCode server PID ${pid}`);
    return true;
  }

  private async runManagedServerOwnershipRefresh(): Promise<boolean> {
    const lease = await this.readOwnershipLease();
    if (!lease) {
      this.foreignActiveOwnership = false;
      const local = this.ownershipLease;
      if (this._managedProcess && local?.host === this.hostOwner && local.state === 'active') {
        const claim = await this.acquireOwnershipClaim();
        if (!claim) return false;
        try {
          if (await this.readOwnershipLease()) return false;
          if (!(await this.matchesOwnershipLease(local))) return false;
          await this.writeOwnershipLease(local);
          return true;
        } finally {
          await this.releaseOwnershipClaim(claim);
        }
      }
      if (!this._managedProcess) {
        this.ownershipLease = null;
        this.ownershipOwner = null;
      }
      return false;
    }
    const verification = await this.inspectOwnershipLease(lease);
    if (!verification.matches) {
      if (!(await this.isRegisteredProcessRetired(lease))) {
        logger.warn(
          `Managed OpenCode ownership refresh could not verify the live process; its lease was retained. ${verification.reason}`
        );
        return false;
      }
      await this.removeOwnershipLease(lease.owner, lease.host);
      this.foreignActiveOwnership = false;
      return false;
    }
    if (lease.host === this.hostOwner && lease.state === 'active') {
      this.adoptManagedServerOwnership(lease);
      return true;
    }
    if (lease.state === 'active' && (await this.isOwnershipHostAlive(lease))) {
      this.observeForeignManagedServer(lease);
      this.foreignActiveOwnership = true;
      return false;
    }
    return this.claimManagedServerOwnership(lease, false);
  }

  private async claimManagedServerOwnership(
    lease: ManagedServerOwnershipLease,
    resetPortOnFailure: boolean
  ) {
    const claimedLease = await this.claimAvailableOwnershipLease(lease);
    if (!claimedLease) {
      const current = await this.readOwnershipLease();
      if (
        current?.host === this.hostOwner &&
        current.state === 'active' &&
        (await this.matchesOwnershipLease(current)) &&
        (!current.configPath || (await this.matchesInjectedConfigOwner(current)))
      ) {
        this.adoptManagedServerOwnership(current);
        return true;
      }
      this.foreignActiveOwnership =
        current?.owner === lease.owner && current.birthIdentity === lease.birthIdentity;
      return false;
    }
    if (claimedLease.configPath && !(await isSafeInjectedConfigPath(claimedLease.configPath))) {
      await this.removeOwnershipLease(claimedLease.owner, claimedLease.host);
      if (resetPortOnFailure) this._port = this.originalPort;
      return false;
    }

    this.adoptManagedServerOwnership(claimedLease);
    return true;
  }

  private adoptManagedServerOwnership(lease: ManagedServerOwnershipLease) {
    this.ownershipLeaseCandidate = null;
    this.ownershipLease = lease;
    this.ownershipOwner = lease.owner;
    this.foreignActiveOwnership = false;
    this._managedProcess = true;
    this._port = lease.port;
    if (lease.configPath) {
      this.injectedConfigPath = lease.configPath;
      this.injectedConfigOwnerPid = lease.pid;
    }
  }

  private observeForeignManagedServer(lease: ManagedServerOwnershipLease) {
    this.ownershipLeaseCandidate = null;
    this.ownershipLease = lease;
    this.ownershipOwner = lease.owner;
    this._managedProcess = false;
    this._port = lease.port;
  }

  async confirmManagedServerOwnership(proc = this._process): Promise<boolean> {
    const launch = proc ? this.processLaunches.get(proc) : undefined;
    const owner = launch?.owner;
    if (!proc?.pid || !owner || this._process !== proc) {
      this.markOwnershipConfirmationFailed(proc);
      return false;
    }

    let listenerPid: number | undefined;
    let executable = '';
    let birthIdentity = '';
    let ownershipHostIdentity: Pick<ManagedServerOwnershipLease, 'hostPid' | 'hostBirthIdentity'> =
      {};
    const attempts = process.platform === 'win32' ? WINDOWS_OWNERSHIP_CONFIRM_ATTEMPTS : 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      listenerPid = undefined;
      executable = '';
      birthIdentity = '';
      if (process.platform === 'win32') {
        const inspection = await inspectWindowsManagedListener(launch.port, proc.pid);
        if (inspection) {
          listenerPid = inspection.pid;
          executable = inspection.executable;
          birthIdentity = inspection.birthIdentity;
          ownershipHostIdentity = inspection.hostBirthIdentity
            ? { hostPid: process.pid, hostBirthIdentity: inspection.hostBirthIdentity }
            : {};
        }
      } else {
        const listeners = await findListeningPids(launch.port, this.linuxProcRoot);
        for (const pid of listeners) {
          if (await isProcessOrDescendant(pid, proc.pid, this.linuxProcRoot)) {
            listenerPid = pid;
            break;
          }
        }
      }
      if (listenerPid) {
        if (process.platform !== 'win32') {
          [executable, birthIdentity, ownershipHostIdentity] = await Promise.all([
            readProcessExecutable(listenerPid, this.linuxProcRoot),
            readProcessBirthIdentity(listenerPid, this.linuxProcRoot),
            this.readOwnershipHostIdentity(),
          ]);
        }
        if (executable && birthIdentity) break;
      }
      if (attempt + 1 < attempts) await delay(WINDOWS_OWNERSHIP_CONFIRM_RETRY_MS);
    }
    if (this._process !== proc || this.processLaunches.get(proc)?.owner !== owner) {
      return false;
    }
    if (!listenerPid) {
      this.markOwnershipConfirmationFailed(proc);
      logger.warn(`Could not bind managed OpenCode ownership to port ${launch.port}`);
      return false;
    }
    if (!executable) {
      this.markOwnershipConfirmationFailed(proc);
      logger.warn(`Could not read executable identity for managed OpenCode PID ${listenerPid}`);
      return false;
    }
    if (!birthIdentity) {
      this.markOwnershipConfirmationFailed(proc);
      logger.warn(`Could not read process birth identity for managed OpenCode PID ${listenerPid}`);
      return false;
    }
    launch.listenerPid = listenerPid;

    const lease: ManagedServerOwnershipLease = {
      version: 1,
      pid: listenerPid,
      port: launch.port,
      executable,
      birthIdentity,
      owner,
      host: this.hostOwner,
      ...ownershipHostIdentity,
      state: 'active',
      createdAt: Date.now(),
      portMode: this.isAutomaticPort ? 'auto' : 'fixed',
    };
    if (launch.configPath) lease.configPath = launch.configPath;
    if (this.serverPassword && this.credentialUrl === this.url) {
      lease.password = this.serverPassword;
      if (this.serverUsername) lease.username = this.serverUsername;
    }
    const claim =
      this.restartOwnershipClaim ??
      this.startupOwnershipClaim ??
      (await this.acquireOwnershipClaim(ownershipHostIdentity));
    if (!claim) {
      this.markOwnershipConfirmationFailed(proc);
      logger.warn('Another Varro window is changing OpenCode ownership during startup');
      return false;
    }
    const releaseClaim =
      claim !== this.restartOwnershipClaim && claim !== this.startupOwnershipClaim;
    try {
      await this.writeOwnershipMarker(lease);
      launch.ownershipMarkerWritten = true;
      if (lease.configPath) {
        if (!(await isSafeInjectedConfigPath(lease.configPath))) {
          this.markOwnershipConfirmationFailed(proc);
          logger.warn(
            `Refusing to persist untrusted temporary OpenCode config path: ${lease.configPath}`
          );
          return false;
        }
        await writeFile(
          join(dirname(lease.configPath), INJECTED_CONFIG_OWNER_FILE),
          `${JSON.stringify({
            pid: lease.pid,
            owner: lease.owner,
            createdAt: lease.createdAt,
            port: lease.port,
            executable: lease.executable,
            birthIdentity: lease.birthIdentity,
          })}\n`,
          'utf-8'
        );
        this.injectedConfigOwnerPid = lease.pid;
      }
      await this.writeOwnershipLease(lease);
      if (this._process !== proc || this.processLaunches.get(proc)?.owner !== owner) {
        await this.removeOwnershipLease(owner, this.hostOwner);
        return false;
      }
      this.ownershipLease = lease;
      this.ownershipOwner = owner;
      this.lastConnectionVerification = Date.now();
      launch.ownershipConfirmed = true;
      this._managedProcess = true;
      return true;
    } catch (err) {
      this.markOwnershipConfirmationFailed(proc);
      logger.warn(
        `Failed to persist managed OpenCode ownership: ${err instanceof Error ? err.message : String(err)}`
      );
      return false;
    } finally {
      if (releaseClaim) await this.releaseOwnershipClaim(claim);
    }
  }

  private markOwnershipConfirmationFailed(proc: ChildProcess | null) {
    if (proc && this._process === proc) this._managedProcess = false;
  }

  resetPortRetryState() {
    this.portFallbackAttempts = 0;
    this.portInUseDetected = false;
  }

  setPortInUseDetected(value: boolean) {
    this.portInUseDetected = value;
  }

  hasPortInUseDetected(): boolean {
    return this.portInUseDetected;
  }

  tryAdvancePort(): boolean {
    if (!this.isAutomaticPort) return false;
    if (this.portFallbackAttempts >= OpenCodeProcess.PORT_FALLBACK_MAX_OFFSET) return false;
    this.portFallbackAttempts += 1;
    this.selectAutomaticPort(true);
    return true;
  }

  async syncInjectedConfigFile() {
    await this.runInjectedConfigOperation(async () => {
      this.injectedConfigServerVersion = null;
      // Age-based cleanup does not prepare this new config. In particular, a
      // slow remote/temp directory scan must not re-enter the launch critical path.
      void sweepStaleInjectedConfigDirectories().catch((error: unknown) => {
        logger.warn(
          `Failed to clean up stale temporary configs: ${error instanceof Error ? error.message : String(error)}`
        );
      });
      if (getEnvironmentValue(process.env, 'OPENCODE_CONFIG')?.trim()) {
        await this.removeInjectedConfigFile(this.injectedConfigPath);
        logger.warn(
          'Preserving caller-provided OPENCODE_CONFIG; Varro runtime settings are not injected for this managed server'
        );
        return;
      }

      if (this.injectedConfigPath && !this._process && !this.injectedConfigOwnerPid) {
        await this.removeInjectedConfigFile(this.injectedConfigPath);
      }
      const directory = await mkdtemp(join(tmpdir(), INJECTED_CONFIG_DIRECTORY_PREFIX));
      const configPath = join(directory, 'opencode.json');
      try {
        await writeFile(configPath, await this.serializeInjectedConfig(), 'utf-8');
        this.injectedConfigPath = configPath;
        this.injectedConfigOwnerPid = null;
      } catch (err) {
        await rm(directory, { recursive: true, force: true }).catch(() => {});
        throw err;
      }
    });
  }

  async serializeInjectedConfig() {
    const config: Record<string, unknown> = {
      experimental: { continue_loop_on_deny: true },
    };
    if (!(await this.hasConfiguredValue(containsAskAgent, 'an existing Ask agent'))) {
      config.agent = { ask: ASK_AGENT };
    }
    const version = this.injectedConfigServerVersion ?? this.installedCliVersionCache?.value ?? '';
    if (openCodeApiVersion(version) === 2 && (await this.shouldDefaultWebSearch()))
      config.websearch = { provider: 'random' };
    if (
      openCodeApiVersion(version) === 2 &&
      compareVersions(version, '2.0.20') >= 0 &&
      !(await this.hasConfiguredValue(
        containsOpenAIStreamTimeout,
        'an OpenAI stream timeout',
        'ancestors'
      ))
    ) {
      // 2.0.20 otherwise waits 30 minutes for a silent WebSocket. This is a
      // no-data bound, not a turn/tool deadline; active reasoning can continue.
      config.providers = { openai: { settings: { chunkTimeout: 5 * 60_000 } } };
    }
    return `${JSON.stringify(config, null, 2)}\n`;
  }

  async shouldRestoreRuntimeAskAgent(): Promise<boolean> {
    if (getEnvironmentValue(process.env, 'OPENCODE_CONFIG')?.trim()) return false;
    return !(await this.hasConfiguredValue(containsAskAgent, 'an existing Ask agent', 'ancestors'));
  }

  rememberRunningServerVersion(version: string) {
    this.injectedConfigServerVersion = version;
  }

  private async shouldDefaultWebSearch(): Promise<boolean> {
    if (
      await this.hasConfiguredValue(
        containsWebSearchPreference,
        'a web search preference',
        'ancestors'
      )
    )
      return false;
    try {
      // A config default outranks OpenCode's saved interactive choice, including false.
      return !(await hasStoredWebSearchPreference());
    } catch (error) {
      logger.warn(
        `Preserving OpenCode web search selection because its saved preference could not be inspected: ${error instanceof Error ? error.message : String(error)}`
      );
      return false;
    }
  }

  /** Recheck global preferences before reload, so an injected default cannot hide a new opt-out. */
  async reconcileInjectedWebSearch(): Promise<void> {
    const version = this.injectedConfigServerVersion ?? this.installedCliVersionCache?.value ?? '';
    if (openCodeApiVersion(version) !== 2) return;
    await this.updateOwnedInjectedConfig(async (config) => {
      const existing = asRecord(config.websearch);
      // Only remove our exact fallback, never an unrelated runtime setting.
      if (
        Object.hasOwn(config, 'websearch') &&
        (!existing || existing.provider !== 'random' || Object.keys(existing).length !== 1)
      )
        return false;
      const useDefault = await this.shouldDefaultWebSearch();
      if (useDefault === Object.hasOwn(config, 'websearch')) return false;
      if (useDefault) config.websearch = { provider: 'random' };
      else delete config.websearch;
      return true;
    });
  }

  async reconcileInjectedStreamTimeout(version: string): Promise<boolean> {
    if (openCodeApiVersion(version) !== 2 || compareVersions(version, '2.0.20') < 0) return false;
    let available = false;
    await this.updateOwnedInjectedConfig(async (config, content) => {
      this.injectedConfigServerVersion = version;
      const providers = asRecord(config.providers) ?? {};
      const openai = asRecord(providers.openai) ?? {};
      const settings = asRecord(openai.settings) ?? {};
      // An existing injected default may still need a reload after a failed
      // attempt. All other explicit policies remain untouched.
      if (containsOpenAIStreamTimeout(content)) {
        available = settings.chunkTimeout === 300000;
        return false;
      }
      if (
        await this.hasConfiguredValue(
          containsOpenAIStreamTimeout,
          'an OpenAI stream timeout',
          'ancestors'
        )
      )
        return false;
      config.providers = {
        ...providers,
        openai: { ...openai, settings: { ...settings, chunkTimeout: 300000 } },
      };
      available = true;
      return true;
    });
    return available;
  }

  private async updateOwnedInjectedConfig(
    update: (config: Record<string, unknown>, content: string) => Promise<boolean>
  ): Promise<void> {
    const lease = this.ownershipLease;
    if (!this._managedProcess || !lease?.configPath || lease.host !== this.hostOwner) return;
    await this.runInjectedConfigOperation(async () => {
      const claim = await this.acquireOwnershipClaim({
        hostPid: lease.hostPid,
        hostBirthIdentity: lease.hostBirthIdentity,
      });
      if (!claim) return;
      try {
        const recorded = await this.readOwnershipLease();
        // Reuse is not ownership. Validate both the live process and its private
        // temporary config before updating it, without claiming another host's lease.
        if (
          this.ownershipLease !== lease ||
          recorded?.host !== this.hostOwner ||
          recorded.owner !== lease.owner ||
          recorded.state !== 'active' ||
          recorded.pid !== lease.pid ||
          recorded.configPath !== lease.configPath ||
          recorded.birthIdentity !== lease.birthIdentity ||
          !(await this.matchesOwnershipLease(lease)) ||
          !(await this.matchesInjectedConfigOwner(lease))
        )
          return;
        const content = await readFile(lease.configPath!, 'utf-8');
        const errors: ParseError[] = [];
        const config = asRecord(parse(content, errors, { allowTrailingComma: true }));
        if (!config || errors.length > 0) return;
        if (!(await update(config, content))) return;
        const temporaryPath = `${lease.configPath}.${randomBytes(8).toString('hex')}.tmp`;
        try {
          await writeFile(temporaryPath, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
          await rename(temporaryPath, lease.configPath!);
        } finally {
          await rm(temporaryPath, { force: true });
        }
      } finally {
        await this.releaseOwnershipClaim(claim);
      }
    });
  }

  private async hasConfiguredValue(
    containsValue: (raw: string) => boolean,
    description: string,
    scope: 'project' | 'ancestors' = 'project'
  ): Promise<boolean> {
    const inherited = getEnvironmentValue(process.env, 'OPENCODE_CONFIG_CONTENT');
    if (inherited?.trim() && containsValue(inherited)) return true;

    const workspaceCwd = this.getWorkspaceCwd();
    const paths = [
      ...getOpenCodeConfigPaths(),
      ...(workspaceCwd ? await resolveProjectConfigPaths(workspaceCwd, scope) : []),
    ];
    for (const path of paths) {
      try {
        if (containsValue(await readFile(path, 'utf-8'))) return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        logger.warn(
          `Could not inspect OpenCode config for ${description}: ${err instanceof Error ? err.message : String(err)}`
        );
        return true;
      }
    }
    return false;
  }

  async cleanupPreparedInjectedConfigFile() {
    await this.cleanupInjectedConfigFile();
  }

  private cleanupInjectedConfigFile(configPath = this.injectedConfigPath) {
    return this.runInjectedConfigOperation(() => this.removeInjectedConfigFile(configPath));
  }

  private async removeInjectedConfigFile(configPath: string | null) {
    if (!configPath) return;
    if (this.injectedConfigPath === configPath) {
      this.injectedConfigPath = null;
      this.injectedConfigOwnerPid = null;
    }
    if (!(await isSafeInjectedConfigPath(configPath))) {
      logger.warn(`Refusing to delete untrusted temporary OpenCode config path: ${configPath}`);
      return;
    }
    try {
      await rm(dirname(configPath), { recursive: true, force: true });
    } catch (err) {
      logger.warn(
        `Failed to clean up temporary OpenCode config: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private runInjectedConfigOperation(operation: () => Promise<void>) {
    const result = this.injectedConfigOperation.then(operation, operation);
    this.injectedConfigOperation = result.catch(() => {});
    return result;
  }

  launchServer(callbacks: LaunchCallbacks): ChildProcess {
    const trackedProcess = this._process;
    if (trackedProcess) {
      if (trackedProcess.exitCode === null && trackedProcess.signalCode === null) {
        throw new Error('Cannot launch OpenCode while a managed child is still running');
      }
      throw new Error('Cannot launch OpenCode before the previous managed process tree is cleaned');
    }

    const command = this.resolveCommand();
    const v2 = openCodeApiVersion(this.installedCliVersionCache?.value ?? '') === 2;
    // Nested CLIs inherit this private service registration. Desktop must not
    // replace our listener when its bundled CLI requires another service version.
    const args = ['serve', ...(v2 ? ['--service'] : []), '--port', String(this._port)];
    this.serverPassword = undefined;
    this.serverUsername = undefined;
    this.credentialUrl = undefined;
    logger.info(`Starting OpenCode server with command: ${command}`);

    const configPath = this.injectedConfigPath;
    const owner = randomBytes(16).toString('hex');
    const launchPort = this._port;
    const useProcessGroup = process.platform !== 'win32';
    this.ownershipOwner = owner;
    this.foreignActiveOwnership = false;
    // Attach-only rules of an earlier server must not decide how this process is cleaned up.
    this.credentialRegistration = null;
    const claim = this.restartOwnershipClaim ?? this.startupOwnershipClaim;
    let proc: ChildProcess;
    try {
      this.recordClaimedLaunch(claim, { owner, port: launchPort });
      const spawnOptions: SpawnOptions = {
        stdio: ['ignore', 'pipe', 'pipe'],
        // Keep POSIX wrappers and descendants in a group that survives the wrapper PID.
        detached: useProcessGroup,
        cwd: callbacks.getWorkspaceCwd(),
        env: this.buildServerEnv(configPath, owner),
        windowsHide: true,
      };
      if (v2) {
        setEnvironmentValue(spawnOptions.env ?? {}, 'XDG_STATE_HOME', this.serviceStateHome);
        this.privateServiceSelected = true;
      }
      const password =
        getEnvironmentValue(spawnOptions.env ?? {}, 'OPENCODE_SERVER_PASSWORD') ||
        randomBytes(32).toString('base64url');
      setEnvironmentValue(spawnOptions.env ?? {}, 'OPENCODE_SERVER_PASSWORD', password);
      this.serverPassword = password;
      this.serverUsername = getEnvironmentValue(spawnOptions.env ?? {}, 'OPENCODE_SERVER_USERNAME');
      this.credentialUrl = this.url;
      proc = spawnOpenCodeServer(command, args, spawnOptions);
    } catch (err) {
      if (this.ownershipOwner === owner) this.ownershipOwner = null;
      void this.cleanupInjectedConfigFile(configPath);
      throw err;
    }

    this._process = proc;
    this.processLaunches.set(proc, {
      configPath,
      listenerPid: null,
      owner,
      ownershipConfirmed: false,
      ownershipMarkerWritten: false,
      port: launchPort,
      processGroupId: useProcessGroup ? (proc.pid ?? null) : null,
      startedAt: Date.now(),
    });
    let bindError: Error | null = null;
    try {
      this.bindInjectedConfigOwner(configPath, proc, owner);
    } catch (err) {
      bindError = err instanceof Error ? err : new Error(String(err));
    }
    this._managedProcess = true;

    const capturePassword = (password: string) => {
      if (this._process !== proc) return;
      this.serverPassword = password;
      this.serverUsername = undefined;
      this.credentialUrl = this.url;
    };
    const stdout = new OpenCodeStartupOutput(capturePassword);
    const stderr = new OpenCodeStartupOutput(capturePassword);
    const listeners: ProcessListeners = {
      stdout: (data) => {
        const text = stdout.write(data);
        if (text.length) callbacks.onStdout(text);
      },
      stderr: (data) => {
        const text = stderr.write(data);
        if (text.length) callbacks.onStderr(text);
      },
      exit: (code, signal) => callbacks.onExit(proc, code, signal),
      error: (err) => callbacks.onError(proc, err),
    };
    this.processListeners.set(proc, listeners);
    this.stderrReaders.set(proc, listeners.stderr);
    if (proc.pid && claim)
      void this.completeClaimedLaunch(claim, proc, { owner, port: launchPort });
    this._processStdoutHandler = listeners.stdout;
    this._processStderrHandler = listeners.stderr;
    this._processExitHandler = listeners.exit;
    this._processErrorHandler = listeners.error;
    proc.once?.('exit', () => {
      void this.releaseExitedProcess(proc).catch((err: unknown) => {
        logger.warn(
          `Failed to clean up exited OpenCode process tree: ${err instanceof Error ? err.message : String(err)}`
        );
      });
    });
    proc.stdout?.on('data', listeners.stdout);
    proc.stderr?.on('data', listeners.stderr);
    proc.on('exit', listeners.exit);
    proc.on('error', listeners.error);
    if (bindError) queueMicrotask(() => listeners.error(bindError));
    return proc;
  }

  /**
   * Reads output still in the pipe after the exit, for a bounded time. It continues the
   * launch's credential filter, so a password split across the exit stays out of the output.
   */
  drainExitedStderr(proc: ChildProcess): Promise<void> {
    const { stderr } = proc;
    const read = this.stderrReaders.get(proc);
    if (!stderr || !read || stderr.readableEnded || stderr.destroyed) return Promise.resolve();
    stderr.on('data', read);
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        proc.off('close', finish);
        // A surviving descendant can hold the pipe open and keep writing to it.
        stderr.off('data', read);
        resolve();
      };
      const timer = setTimeout(finish, EXIT_OUTPUT_DRAIN_MS);
      proc.once('close', finish);
    });
  }

  /**
   * A window can die after spawning OpenCode and before registering it. Its claim then
   * names the orphan, so the next window can stop it instead of running a second server.
   * Written synchronously around the spawn, so no crash can separate the two for long.
   */
  private recordClaimedLaunch(
    claim: ManagedServerOwnershipClaimHandle | null,
    launch: ClaimedLaunch
  ): void {
    if (!claim || !this.activeClaims.has(claim)) return;
    const content = Buffer.from(`${JSON.stringify({ ...claim.claim, launch })}\n`);
    writeSync(claim.handle.fd, content, 0, content.length, 0);
    ftruncateSync(claim.handle.fd, content.length);
    claim.claim.launch = launch;
  }

  private async completeClaimedLaunch(
    claim: ManagedServerOwnershipClaimHandle,
    proc: ChildProcess,
    launch: ClaimedLaunch
  ): Promise<void> {
    const pid = proc.pid!;
    try {
      this.recordClaimedLaunch(claim, { ...launch, pid });
      const birthIdentity = await readProcessBirthIdentity(pid, this.linuxProcRoot);
      // The OS cannot reuse the PID before Node reports the exit, so this is the child's birth.
      if (!birthIdentity || proc.exitCode !== null || proc.signalCode !== null) return;
      const tracked = this.processLaunches.get(proc);
      if (tracked) tracked.birthIdentity = birthIdentity;
      if (claim.claim.launch?.owner === launch.owner)
        this.recordClaimedLaunch(claim, { ...launch, pid, birthIdentity });
    } catch (error) {
      // Without it, the next window needs the launch token to identify an orphan.
      logger.warn(
        `Could not complete the OpenCode launch record: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * Whether the dead window published its server. An unreadable or damaged record is
   * indeterminate, because another window can already be using that server.
   */
  private async readLaunchPublication(
    launch: ClaimedLaunch
  ): Promise<'absent' | 'published' | 'indeterminate'> {
    let result: 'absent' | 'published' | 'indeterminate' = 'absent';
    for (const [path, parseRecord] of [
      [this.ownershipLeasePath, parseManagedServerOwnershipLease],
      [this.ownershipMarkerPath, parseInjectedConfigOwner],
      [`${this.ownershipLeasePath}.credentials`, parseManagedConnectionRecord],
    ] as const) {
      let content: string;
      try {
        content = await readFile(path, 'utf-8');
      } catch (error) {
        if (!isMissingPathError(error)) result = 'indeterminate';
        continue;
      }
      let record: { owner: string; pid?: number } | null = null;
      try {
        record = parseRecord(JSON.parse(content));
      } catch {
        // Judged as indeterminate below.
      }
      if (!record) result = 'indeterminate';
      else if (record.owner === launch.owner || (launch.pid && record.pid === launch.pid))
        return 'published';
    }
    return result;
  }

  /**
   * Stops a launch that its dead window never published. Returns false while that is
   * uncertain, and then signals nothing. Call it only under the reclaim lock.
   */
  private async stopOrphanedLaunch(claim: ManagedServerOwnershipClaim): Promise<boolean> {
    const { launch } = claim;
    if (!launch) return true;
    const publication = await this.readLaunchPublication(launch);
    if (publication === 'published') return true;
    const mayWait = Date.now() - claim.createdAt < UNCERTAIN_ORPHAN_WAIT_MS;
    const listeners = await findListeningPids(launch.port, this.linuxProcRoot);
    // Never launch beside a listener on the port that only this launch was given.
    if (publication === 'indeterminate') return !mayWait && listeners.length === 0;
    // The launch token in its environment proves provenance. Windows cannot read it.
    const launchToken =
      listeners.length === 1
        ? await readProcessEnvironmentValue(listeners[0]!, SERVER_OWNER_ENV, this.linuxProcRoot)
        : '';
    const { pid } = launch;
    // A verified listener is stopped even if it left the group of the process that started it.
    if (
      launchToken === launch.owner &&
      !(await this.stopVerifiedListener(listeners[0]!, launch.owner, pid))
    )
      return false;
    // The window died around the spawn, so its child may exist without listening yet.
    if (!pid) return !mayWait && listeners.length === 0;

    /** Verified, proven to be another process, or neither. */
    const isLaunch = async () => {
      if (isProcessAlive(pid) && launch.birthIdentity) {
        const birthIdentity = await readProcessBirthIdentity(pid, this.linuxProcRoot);
        if (birthIdentity)
          return matchesBirthIdentity(launch.birthIdentity, birthIdentity, claim.createdAt);
      }
      if (process.platform === 'win32' || launchToken !== launch.owner) return undefined;
      const [listener, ...others] = await findListeningPids(launch.port, this.linuxProcRoot);
      if (!listener || others.length) return undefined;
      const [token, group] = await Promise.all([
        readProcessEnvironmentValue(listener, SERVER_OWNER_ENV, this.linuxProcRoot),
        readProcessGroupId(listener),
      ]);
      return token === launch.owner && group === pid ? true : undefined;
    };
    const isRetired = async () => {
      if (isProcessAlive(pid)) return false;
      // Windows has no process group, so a surviving child shows only as the port's listener.
      return process.platform === 'win32'
        ? (await findListeningPids(launch.port, this.linuxProcRoot)).length === 0
        : !isProcessGroupAlive(pid);
    };

    // A survivor outside the group may be unidentifiable for now. The wait is bounded, because
    // an unrelated program can have taken the port since.
    const isPortSettled = async () =>
      !mayWait || (await findListeningPids(launch.port, this.linuxProcRoot)).length === 0;

    if (await isRetired()) return isPortSettled();
    const confirmed = await isLaunch();
    if (confirmed === false) return isPortSettled();
    if (confirmed === undefined) return !mayWait && listeners.length === 0;
    logger.warn(`Stopping OpenCode PID ${pid}: its Varro window exited before registering it`);
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      // Time passed since the last check, so identify the process again before each signal.
      if (await isRetired()) return isPortSettled();
      // A group that outlives its verified leader is still that launch: its ID is not reused.
      const leaderless =
        signal === 'SIGKILL' && process.platform !== 'win32' && !isProcessAlive(pid);
      if (!leaderless && (await isLaunch()) !== true)
        return (await isRetired()) && (await isPortSettled());
      if (process.platform === 'win32') {
        await runProcess('taskkill.exe', ['/PID', String(pid), '/T', '/F']);
      } else if ((await readProcessGroupId(pid)) === pid || !isProcessAlive(pid)) {
        signalProcessGroup(pid, signal);
      } else return false;
      const deadline = Date.now() + PROCESS_STOP_TIMEOUT_MS;
      while (!(await isRetired()) && Date.now() < deadline) await delay(50);
    }
    return (await isRetired()) && (await isPortSettled());
  }

  /** A claim can be lost only to a mistaken reclamation. Never launch beside its new owner. */
  async assertLaunchClaimHeld(): Promise<void> {
    const held = this.restartOwnershipClaim ?? this.startupOwnershipClaim;
    if (!held) return;
    const current = await readJsonFile(held.path, parseManagedServerOwnershipClaim);
    if (!current || !isSameOwnershipClaim(current, held.claim))
      throw new RetryableStartupError('Another Varro window took over starting OpenCode');
  }

  async prepareManagedServerHealth(proc: ChildProcess, signal?: AbortSignal): Promise<boolean> {
    if (openCodeApiVersion(this.installedCliVersionCache?.value ?? '') !== 2) return true;
    const launch = this.processLaunches.get(proc);
    if (!launch || this._process !== proc) return false;
    if (launch.credentialsReady) return true;
    const url = this.url;
    // V2 may choose its persisted service password instead of the launch environment.
    // Its listener opens before service registration is published. Wait for verified
    // discovery before probing with credentials, rather than retrying an auth rejection.
    const endpoint = await this.discoverSharedEndpoint(url, true);
    signal?.throwIfAborted();
    if (this._process !== proc || this.url !== url || !endpoint?.auth?.password) return false;
    this.serverPassword = endpoint.auth.password;
    this.serverUsername = endpoint.auth.username;
    this.credentialUrl = url;
    launch.credentialsReady = true;
    return true;
  }

  private bindInjectedConfigOwner(configPath: string | null, proc: ChildProcess, owner: string) {
    if (!configPath) return;
    // A child without a PID never started, so there is no owner to record. Node still emits the
    // real spawn failure - ENOENT for a bad varro.server.command - on the next tick. Throwing a
    // generic bind error here would be delivered first and would mask that actionable message.
    if (!proc.pid) return;
    writeFileSync(
      join(dirname(configPath), INJECTED_CONFIG_OWNER_FILE),
      `${JSON.stringify({ pid: proc.pid, owner, createdAt: Date.now() })}\n`,
      'utf-8'
    );
    if (this.injectedConfigPath === configPath) this.injectedConfigOwnerPid = proc.pid;
  }

  detachProcessListeners(proc: ChildProcess | null) {
    if (!proc) return;
    const listeners = this.processListeners.get(proc);
    const stdout =
      listeners?.stdout ?? (this._process === proc ? this._processStdoutHandler : null);
    const stderr =
      listeners?.stderr ?? (this._process === proc ? this._processStderrHandler : null);
    const exit = listeners?.exit ?? (this._process === proc ? this._processExitHandler : null);
    const error = listeners?.error ?? (this._process === proc ? this._processErrorHandler : null);
    if (stdout) proc.stdout?.off('data', stdout);
    if (stderr) proc.stderr?.off('data', stderr);
    if (exit) proc.off('exit', exit);
    if (error) proc.off('error', error);
    this.processListeners.delete(proc);
    if (this._process !== proc) return;
    this._processStdoutHandler = null;
    this._processStderrHandler = null;
    this._processExitHandler = null;
    this._processErrorHandler = null;
  }

  releaseExitedProcess(proc: ChildProcess): Promise<void> {
    return this.cleanupLaunchProcess(proc);
  }

  terminateLaunchAttempt(proc: ChildProcess): Promise<void> {
    return this.cleanupLaunchProcess(proc);
  }

  private cleanupLaunchProcess(proc: ChildProcess): Promise<void> {
    if (this.credentialRegistration) {
      this.detachProcessListeners(proc);
      if (this._process === proc) this._process = null;
      return Promise.resolve();
    }
    const existing = this.processCleanupOperations.get(proc);
    if (existing) return existing;

    this.detachProcessListeners(proc);
    const launch = this.processLaunches.get(proc);
    const operation = (async () => {
      // Another window can acquire the lease while this host still holds its
      // original ChildProcess. That reference no longer grants stop authority.
      if (launch?.ownershipConfirmed && this.hasTransferredManagedServerOwnership(proc)) {
        if (this._process === proc) this._process = null;
        this.clearLocalOwnership(launch.owner, this.hostOwner);
        return;
      }
      await this.terminateLaunchOnce(proc, launch);
      await this.cleanupLaunchResources(proc);
      if (this._process === proc) {
        this._process = null;
        this._managedProcess = false;
      }
    })();
    this.processCleanupOperations.set(proc, operation);
    void operation.catch(() => {
      if (this.processCleanupOperations.get(proc) === operation) {
        this.processCleanupOperations.delete(proc);
      }
    });
    return operation;
  }

  /** Cleanup is repeated after a failure, but only its unfinished part. */
  private async terminateLaunchOnce(proc: ChildProcess, launch?: ProcessLaunch): Promise<void> {
    if (launch?.terminated) return;
    const exited = proc.exitCode !== null || proc.signalCode !== null;
    try {
      if (launch?.terminationStarted && exited) await this.confirmLaunchStopped(proc, launch);
      else {
        if (launch) launch.terminationStarted = true;
        await this.terminateManagedProcess(proc, launch);
      }
    } catch (error) {
      if (launch && !launch.ownershipConfirmed) await this.recordUnresolvedLaunch(proc, launch);
      throw error;
    }
    if (launch) launch.terminated = true;
  }

  /**
   * Finishes a stop that failed before. The child has exited, so its numeric IDs prove nothing.
   * A survivor is identified by its launch token, or by the birth identity in its lease.
   */
  private async confirmLaunchStopped(proc: ChildProcess, launch: ProcessLaunch): Promise<void> {
    const lease = this.ownershipLease?.owner === launch.owner ? this.ownershipLease : null;
    /** Undefined when the leased process is there but cannot be identified right now. */
    const hasLeasedBirth = async (pid: number) => {
      if (lease?.pid !== pid) return false;
      const birthIdentity = await readProcessBirthIdentity(pid, this.linuxProcRoot);
      return birthIdentity
        ? matchesBirthIdentity(lease.birthIdentity, birthIdentity, lease.createdAt)
        : undefined;
    };
    const isSurvivor = async (pid: number) =>
      (await this.hasLaunchToken(pid, launch.owner)) || hasLeasedBirth(pid);
    for (const pid of await findListeningPids(launch.port, this.linuxProcRoot)) {
      if (!(await isSurvivor(pid))) continue;
      launch.survivorPid = pid;
      if (await this.hasLaunchToken(pid, launch.owner)) {
        await this.stopVerifiedListener(pid, launch.owner, launch.processGroupId ?? undefined);
        continue;
      }
      if (!(await hasLeasedBirth(pid))) continue;
      if (process.platform === 'win32')
        await runProcess(
          'taskkill.exe',
          ['/PID', String(pid), '/T', '/F'],
          PROCESS_STOP_TIMEOUT_MS
        );
      else {
        try {
          process.kill(pid, 'SIGTERM');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
      const deadline = Date.now() + PROCESS_STOP_TIMEOUT_MS;
      while (isProcessAlive(pid) && Date.now() < deadline) await delay(50);
    }
    for (const pid of await findListeningPids(launch.port, this.linuxProcRoot)) {
      if (process.platform === 'win32') {
        const bornAt = readWindowsBirthTime(await readProcessBirthIdentity(pid));
        if (bornAt !== undefined && bornAt < launch.startedAt - LAUNCH_CLOCK_TOLERANCE_MS) continue;
      } else if (pid !== launch.survivorPid && (await isSurvivor(pid)) === false) continue;
      throw new Error(`PID ${pid} still listens on port ${launch.port}`);
    }
    if (launch.processGroupId && isProcessGroupAlive(launch.processGroupId))
      throw new Error(`Processes of OpenCode PID ${proc.pid} may still be running`);
  }

  /** The token is unique to one launch and inherited by its processes. Windows cannot read it. */
  private async hasLaunchToken(pid: number, owner: string): Promise<boolean> {
    return (
      process.platform !== 'win32' &&
      (await readProcessEnvironmentValue(pid, SERVER_OWNER_ENV, this.linuxProcRoot)) === owner
    );
  }

  /** Checks the launch token again before each signal. */
  private async stopVerifiedListener(
    pid: number,
    owner: string,
    launchGroup: number | undefined
  ): Promise<boolean> {
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      if (!isProcessAlive(pid)) return true;
      if (!(await this.hasLaunchToken(pid, owner))) return !isProcessAlive(pid);
      if (launchGroup && (await readProcessGroupId(pid)) === launchGroup)
        signalProcessGroup(launchGroup, signal);
      else {
        try {
          process.kill(pid, signal);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
      const deadline = Date.now() + PROCESS_STOP_TIMEOUT_MS;
      while (isProcessAlive(pid) && Date.now() < deadline) await delay(50);
    }
    return !isProcessAlive(pid);
  }

  private get unresolvedLaunchPath(): string {
    return `${this.ownershipLeasePath}.unresolved`;
  }

  /** Outlives the launch claim, so no window starts a server beside one that did not stop. */
  private async recordUnresolvedLaunch(proc: ChildProcess, launch: ProcessLaunch): Promise<void> {
    const record: ManagedServerOwnershipClaim = {
      version: 1,
      host: this.hostOwner,
      hostPid: process.pid,
      createdAt: Date.now(),
      launch: { owner: launch.owner, port: launch.port },
    };
    if (proc.pid) record.launch!.pid = proc.pid;
    if (launch.birthIdentity) record.launch!.birthIdentity = launch.birthIdentity;
    try {
      await this.writeOwnershipFile(this.unresolvedLaunchPath, record);
    } catch (error) {
      logger.warn(
        `Could not record an OpenCode process that did not stop: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /** Call it while holding the launch claim, before launching. */
  async settleUnresolvedLaunch(): Promise<void> {
    const path = this.unresolvedLaunchPath;
    let record: ManagedServerOwnershipClaim | null = null;
    try {
      const info = await lstat(path);
      // This record can lead to a signal, so it must come from this OS user alone.
      if (
        !info.isFile() ||
        (process.platform !== 'win32' &&
          (info.uid !== process.geteuid?.() || (info.mode & 0o077) !== 0))
      ) {
        logger.warn(`Ignoring an OpenCode launch record that is not private to this user: ${path}`);
        return;
      }
      record = parseManagedServerOwnershipClaim(JSON.parse(await readFile(path, 'utf-8')));
    } catch (error) {
      if (isMissingPathError(error)) return;
      // Judged as damaged below.
    }
    if (!record?.launch) {
      const age = await readStat(path).then(
        ({ mtimeMs }) => Date.now() - mtimeMs,
        () => 0
      );
      if (age < UNCERTAIN_ORPHAN_WAIT_MS)
        throw new RetryableStartupError('An earlier OpenCode process may not have stopped yet');
      await removeOwnershipFile(path);
      return;
    }
    if (!(await this.stopOrphanedLaunch(record)))
      throw new RetryableStartupError(
        `An earlier OpenCode process on port ${record.launch.port} has not stopped yet`
      );
    await removeOwnershipFile(path);
  }

  private cleanupLaunchResources(proc: ChildProcess): Promise<void> {
    const existing = this.processResourceCleanupOperations.get(proc);
    if (existing) return existing;
    const launch = this.processLaunches.get(proc);
    if (!launch) return Promise.resolve();

    if (!launch.ownershipConfirmed) {
      this.clearLocalOwnership(launch.owner, this.hostOwner);
    }
    const operation = Promise.all([
      launch.configPath ? this.cleanupInjectedConfigFile(launch.configPath) : Promise.resolve(),
      launch.ownershipConfirmed
        ? this.clearManagedServerOwnership(launch.owner, this.hostOwner)
        : launch.ownershipMarkerWritten
          ? this.removeOwnershipMarker(launch.owner)
          : Promise.resolve(),
    ]).then(() => undefined);
    this.processResourceCleanupOperations.set(proc, operation);
    void operation.catch(() => {
      if (this.processResourceCleanupOperations.get(proc) === operation) {
        this.processResourceCleanupOperations.delete(proc);
      }
    });
    return operation;
  }

  async stopManagedProcessForRestart() {
    const proc = this._process;
    const lease = this.ownershipLease;
    if (!proc && !lease) {
      await this.cleanupInjectedConfigFile();
      return;
    }

    if (proc && this.processLaunches.has(proc)) {
      await this.cleanupLaunchProcess(proc);
      return;
    }
    if (proc && !lease) {
      await this.cleanupLaunchProcess(proc);
      await this.cleanupInjectedConfigFile();
      return;
    }

    this.detachProcessListeners(proc);
    if (lease && !(await this.terminateOwnedLease(lease))) {
      throw new Error(
        `Managed OpenCode ownership lease no longer matches the listener on port ${lease.port}`
      );
    }
    if (proc && this._process === proc) this._process = null;
    this._managedProcess = false;
    await Promise.all([
      this.cleanupInjectedConfigFile(lease?.configPath ?? this.injectedConfigPath),
      ...(proc ? [this.cleanupLaunchResources(proc)] : []),
    ]);
  }

  private async terminateManagedProcess(proc: ChildProcess, launch?: ProcessLaunch) {
    if (!proc.pid) {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM');
      return;
    }
    if (process.platform === 'win32') {
      await this.terminateWindowsProcessTree(proc, launch);
      return;
    }
    if (launch?.processGroupId) {
      await this.terminatePosixProcessTree(proc, launch);
      return;
    }

    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM');
    const exited = await waitForProcessExit(proc, PROCESS_STOP_TIMEOUT_MS);
    if (!exited && proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    if (!exited && !(await waitForProcessExit(proc, PROCESS_STOP_TIMEOUT_MS))) {
      throw new Error(`Managed OpenCode process ${proc.pid} did not exit after SIGKILL`);
    }
  }

  private async terminatePosixProcessTree(proc: ChildProcess, launch: ProcessLaunch) {
    const processGroupId = launch.processGroupId!;
    const knownListenerPids = new Set<number>();
    if (launch.listenerPid) knownListenerPids.add(launch.listenerPid);
    await this.findManagedListeningPids(proc, launch, knownListenerPids);

    signalProcessGroup(processGroupId, 'SIGTERM');
    if (
      await this.waitForManagedProcessTreeExit(
        proc,
        launch,
        knownListenerPids,
        PROCESS_STOP_TIMEOUT_MS
      )
    ) {
      return;
    }

    signalProcessGroup(processGroupId, 'SIGKILL');
    const remainingListeners = await this.findManagedListeningPids(proc, launch, knownListenerPids);
    for (const pid of remainingListeners) {
      if ((await readProcessGroupId(pid)) === processGroupId) continue;
      try {
        process.kill(pid, 'SIGKILL');
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ESRCH') throw err;
      }
    }
    if (
      !(await this.waitForManagedProcessTreeExit(
        proc,
        launch,
        knownListenerPids,
        PROCESS_STOP_TIMEOUT_MS
      ))
    ) {
      throw new Error(`Managed OpenCode process tree ${proc.pid} did not exit after SIGKILL`);
    }
  }

  private async terminateWindowsProcessTree(proc: ChildProcess, launch?: ProcessLaunch) {
    const knownListenerPids = new Set<number>();
    if (launch?.listenerPid) knownListenerPids.add(launch.listenerPid);
    const wrapperAlreadyExited = proc.exitCode !== null || proc.signalCode !== null;
    let managedListeners = await this.findManagedListeningPids(proc, launch, knownListenerPids);
    // The child is a cmd.exe wrapper. Ending only that would orphan a server that is not listening yet.
    if (!wrapperAlreadyExited) {
      await runProcess(
        'taskkill.exe',
        ['/PID', String(proc.pid), '/T', '/F'],
        PROCESS_STOP_TIMEOUT_MS
      );
    }
    let wrapperExited = await waitForProcessExit(proc, PROCESS_STOP_TIMEOUT_MS);
    managedListeners = await this.findManagedListeningPids(proc, launch, knownListenerPids);

    if (!wrapperAlreadyExited && !wrapperExited) {
      proc.kill('SIGTERM');
      wrapperExited = await waitForProcessExit(proc, PROCESS_STOP_TIMEOUT_MS);
    }
    for (const pid of managedListeners) {
      if (pid === proc.pid) continue;
      await runProcess('taskkill.exe', ['/PID', String(pid), '/T', '/F'], PROCESS_STOP_TIMEOUT_MS);
    }

    if (!wrapperExited) {
      throw new Error(`Managed OpenCode process ${proc.pid} did not exit after taskkill`);
    }
    if (
      !(await this.waitForManagedListenersToExit(
        proc,
        launch,
        knownListenerPids,
        PROCESS_STOP_TIMEOUT_MS
      ))
    ) {
      throw new Error(
        `Managed OpenCode listener on port ${launch?.port ?? this._port} did not exit after taskkill`
      );
    }
    // An ancestry lookup that failed looks like a foreign process. Only this launch knew its
    // random port, so a younger listener there is its child until proven otherwise.
    if (this.isAutomaticPort && launch && !launch.ownershipConfirmed) {
      for (const pid of await findListeningPids(launch.port)) {
        const bornAt = readWindowsBirthTime(await readProcessBirthIdentity(pid));
        if (bornAt === undefined || bornAt >= launch.startedAt - LAUNCH_CLOCK_TOLERANCE_MS)
          throw new Error(
            `PID ${pid} still listens on port ${launch.port} after OpenCode was stopped`
          );
      }
    }
  }

  private async waitForManagedProcessTreeExit(
    proc: ChildProcess,
    launch: ProcessLaunch,
    knownListenerPids: Set<number>,
    timeoutMs: number
  ) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const listeners = await this.findManagedListeningPids(proc, launch, knownListenerPids);
      if (!isProcessGroupAlive(launch.processGroupId!) && listeners.length === 0) return true;
      await delay(100);
    }
    const listeners = await this.findManagedListeningPids(proc, launch, knownListenerPids);
    return !isProcessGroupAlive(launch.processGroupId!) && listeners.length === 0;
  }

  private async waitForManagedListenersToExit(
    proc: ChildProcess,
    launch: ProcessLaunch | undefined,
    knownListenerPids: Set<number>,
    timeoutMs: number
  ) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if ((await this.findManagedListeningPids(proc, launch, knownListenerPids)).length === 0) {
        return true;
      }
      await delay(100);
    }
    return (await this.findManagedListeningPids(proc, launch, knownListenerPids)).length === 0;
  }

  private async findManagedListeningPids(
    proc: ChildProcess,
    launch: ProcessLaunch | undefined,
    knownListenerPids: Set<number>
  ) {
    const listeners = await findListeningPids(launch?.port ?? this._port, this.linuxProcRoot);
    const managedListeners: number[] = [];
    for (const pid of listeners) {
      let managed = knownListenerPids.has(pid) || launch?.listenerPid === pid;
      if (!managed && launch?.processGroupId) {
        managed = (await readProcessGroupId(pid)) === launch.processGroupId;
      }
      if (!managed && proc.pid) {
        // Walking the ancestry of an exited launch takes many seconds on Windows, and cleanup
        // asks repeatedly. A listener that is older than the launch cannot descend from it.
        const bornAt =
          launch && process.platform === 'win32'
            ? readWindowsBirthTime(await readProcessBirthIdentity(pid))
            : undefined;
        if (bornAt !== undefined && bornAt < launch!.startedAt - LAUNCH_CLOCK_TOLERANCE_MS)
          continue;
        managed = await isProcessOrDescendant(pid, proc.pid, this.linuxProcRoot);
      }
      if (!managed) continue;
      knownListenerPids.add(pid);
      managedListeners.push(pid);
    }
    return managedListeners;
  }

  private async terminateOwnedLease(lease: ManagedServerOwnershipLease): Promise<boolean> {
    if (!(await this.matchesOwnershipLease(lease))) {
      if (!(await this.isRegisteredProcessRetired(lease)))
        throw new Error(
          `OpenCode PID ${lease.pid} is still running but could not be verified, so it was left untouched`
        );
      await this.removeOwnershipLease(lease.owner, lease.host);
      return false;
    }

    if (process.platform === 'win32') {
      await runProcess(
        'taskkill.exe',
        ['/PID', String(lease.pid), '/T', '/F'],
        PROCESS_STOP_TIMEOUT_MS
      );
    } else {
      try {
        process.kill(lease.pid, 'SIGTERM');
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ESRCH') throw err;
      }
    }

    const stillOwned = async (): Promise<boolean> => {
      try {
        return await this.matchesOwnershipLease(lease);
      } catch (error) {
        // After signalling the verified listener, it can exit between the
        // listener query and identity reads. A live, unverifiable PID still fails closed.
        if (!isProcessAlive(lease.pid)) return false;
        throw error;
      }
    };
    // A server closes its port before it finishes shutting down. Its database and sessions are
    // free only once the process itself is gone.
    const waitUntilStopped = async () => {
      const deadline = Date.now() + PROCESS_STOP_TIMEOUT_MS;
      for (;;) {
        if (!(await stillOwned()) && (await this.isRegisteredProcessRetired(lease))) return true;
        if (Date.now() >= deadline) return false;
        await delay(100);
      }
    };
    if (!(await waitUntilStopped())) {
      const notStopped = () =>
        new Error(
          `OpenCode PID ${lease.pid} on port ${lease.port} is still running after it was stopped`
        );
      if (process.platform === 'win32') throw notStopped();
      // Revalidate immediately before escalating so a reused PID is never signalled.
      const birthIdentity = await readProcessBirthIdentity(lease.pid, this.linuxProcRoot);
      if (
        !birthIdentity ||
        !matchesBirthIdentity(lease.birthIdentity, birthIdentity, lease.createdAt)
      )
        throw notStopped();
      try {
        process.kill(lease.pid, 'SIGKILL');
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ESRCH') throw err;
      }
      if (!(await waitUntilStopped())) throw notStopped();
    }

    await this.clearManagedServerOwnership(lease.owner, lease.host);
    return true;
  }

  private async matchesOwnershipLease(lease: ManagedServerOwnershipLease): Promise<boolean> {
    return (await this.inspectOwnershipLease(lease)).matches;
  }

  private async matchesExecutableIdentity(recorded: string, observed: string): Promise<boolean> {
    const recordedPath = normalizeExecutableIdentity(recorded);
    const observedPath = normalizeExecutableIdentity(observed);
    if (recordedPath === observedPath) return true;
    // macOS can report either hard-link path for the same running executable.
    // Compare fresh file identities, not contents or basenames, without caching.
    try {
      const [recordedFile, observedFile] = await Promise.all([
        readStat(recordedPath, { bigint: true }),
        readStat(observedPath, { bigint: true }),
      ]);
      return (
        recordedFile.isFile() &&
        observedFile.isFile() &&
        recordedFile.ino !== 0n &&
        recordedFile.dev === observedFile.dev &&
        recordedFile.ino === observedFile.ino
      );
    } catch {
      // Missing or inaccessible file identity cannot establish path equivalence.
      return false;
    }
  }

  private async inspectOwnershipLease(
    lease: ManagedServerOwnershipLease
  ): Promise<{ matches: true } | { matches: false; reason: string; inconclusive?: boolean }> {
    const listeners = await findListeningPids(lease.port, this.linuxProcRoot);
    if (!listeners.includes(lease.pid))
      return {
        matches: false,
        reason: `Expected PID ${lease.pid} on port ${lease.port}; observed listening PIDs: ${listeners.join(', ') || 'none'}.`,
        // Missing OS visibility is not evidence that a live process was replaced.
        // Startup and lifecycle callers still reject this unverified observation.
        inconclusive: listeners.length === 0 && isProcessAlive(lease.pid),
      };
    const windowsIdentity =
      process.platform === 'win32' ? await readWindowsProcessIdentity(lease.pid) : undefined;
    const executable = windowsIdentity
      ? windowsIdentity.executable
      : await readProcessExecutable(lease.pid, this.linuxProcRoot);
    // The listener can exit between these reads. That is an answer, not a failed inspection.
    const exited = {
      matches: false as const,
      reason: `PID ${lease.pid} on port ${lease.port} exited during inspection.`,
    };
    if (!executable) {
      if (!isProcessAlive(lease.pid)) return exited;
      throw new RetryableStartupError(
        `Cannot verify executable identity for managed OpenCode PID ${lease.pid}`
      );
    }
    if (!(await this.matchesExecutableIdentity(lease.executable, executable))) {
      return {
        matches: false,
        reason: `Executable identity differs for PID ${lease.pid} on port ${lease.port}: expected ${JSON.stringify(lease.executable)}, observed ${JSON.stringify(executable)}.`,
      };
    }
    const birthIdentity = windowsIdentity
      ? windowsIdentity.birthIdentity
      : await readProcessBirthIdentity(lease.pid, this.linuxProcRoot);
    if (!birthIdentity) {
      if (!isProcessAlive(lease.pid)) return exited;
      throw new RetryableStartupError(
        `Cannot verify process start identity for managed OpenCode PID ${lease.pid}`
      );
    }
    if (!matchesBirthIdentity(lease.birthIdentity, birthIdentity, lease.createdAt))
      return {
        matches: false,
        reason: `Process start identity differs for PID ${lease.pid} on port ${lease.port}: expected ${JSON.stringify(lease.birthIdentity)}, observed ${JSON.stringify(birthIdentity)}.`,
      };
    return { matches: true };
  }

  private async readOwnershipHostIdentity() {
    // This process's own birth never changes, and contended claims are polled.
    this.hostBirthIdentity ??= await readProcessBirthIdentity(process.pid, this.linuxProcRoot);
    const { hostBirthIdentity } = this;
    return hostBirthIdentity ? { hostPid: process.pid, hostBirthIdentity } : {};
  }

  private async isOwnershipHostAlive(lease: ManagedServerOwnershipLease) {
    if (lease.host === this.hostOwner) return true;
    if (!lease.hostPid || !lease.hostBirthIdentity) return true;
    if (!isProcessAlive(lease.hostPid)) return false;
    const birthIdentity = await readProcessBirthIdentity(lease.hostPid, this.linuxProcRoot);
    return (
      !birthIdentity ||
      matchesBirthIdentity(lease.hostBirthIdentity, birthIdentity, lease.createdAt)
    );
  }

  private async matchesInjectedConfigOwner(lease: ManagedServerOwnershipLease): Promise<boolean> {
    if (!lease.configPath) return true;
    if (!(await isSafeInjectedConfigPath(lease.configPath))) return false;
    try {
      const owner = JSON.parse(
        await readFile(join(dirname(lease.configPath), INJECTED_CONFIG_OWNER_FILE), 'utf-8')
      ) as { pid?: unknown; owner?: unknown };
      return owner.pid === lease.pid && owner.owner === lease.owner;
    } catch {
      return false;
    }
  }

  private async isMissingManagedInjectedConfig(
    lease: ManagedServerOwnershipLease
  ): Promise<boolean> {
    const configPath = lease.configPath;
    if (!configPath) return false;
    const parent = dirname(configPath);
    const directoryName = basename(parent);
    if (
      basename(configPath) !== 'opencode.json' ||
      !directoryName.startsWith(INJECTED_CONFIG_DIRECTORY_PREFIX) ||
      directoryName.length === INJECTED_CONFIG_DIRECTORY_PREFIX.length
    ) {
      return false;
    }

    const temporaryDirectory = await realpath(tmpdir());
    try {
      const [parentInfo, realParent] = await Promise.all([lstat(parent), realpath(parent)]);
      if (
        !parentInfo.isDirectory() ||
        parentInfo.isSymbolicLink() ||
        dirname(realParent) !== temporaryDirectory
      ) {
        return false;
      }
    } catch (error) {
      if (!isMissingPathError(error) || dirname(resolvePath(parent)) !== temporaryDirectory) {
        return false;
      }
    }

    try {
      await lstat(configPath);
      return false;
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
    }

    // Temp cleanup can remove only opencode.json. A surviving owner file is
    // acceptable only when it still belongs to this independently verified lease.
    const ownerPath = join(parent, INJECTED_CONFIG_OWNER_FILE);
    try {
      const ownerInfo = await lstat(ownerPath);
      if (!ownerInfo.isFile() || ownerInfo.isSymbolicLink()) return false;
      const owner = asRecord(JSON.parse(await readFile(ownerPath, 'utf-8')));
      return owner?.pid === lease.pid && owner.owner === lease.owner;
    } catch (error) {
      if (isMissingPathError(error)) return true;
      if (error instanceof SyntaxError) return false;
      throw error;
    }
  }

  private async findInjectedConfigOwner(
    pid: number,
    executable: string,
    birthIdentity: string
  ): Promise<(InjectedConfigOwner & { configPath: string }) | null> {
    let entries: Dirent[];
    try {
      entries = await readdir(tmpdir(), { withFileTypes: true });
    } catch {
      return null;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(INJECTED_CONFIG_DIRECTORY_PREFIX)) {
        continue;
      }
      const configPath = join(tmpdir(), entry.name, 'opencode.json');
      if (!(await isSafeInjectedConfigPath(configPath))) continue;
      const owner = await readJsonFile(
        join(dirname(configPath), INJECTED_CONFIG_OWNER_FILE),
        parseInjectedConfigOwner
      );
      if (!owner || owner.pid !== pid) continue;
      if (owner.port !== undefined) {
        if (
          owner.port === this._port &&
          (await this.matchesExecutableIdentity(owner.executable!, executable)) &&
          matchesBirthIdentity(owner.birthIdentity!, birthIdentity, owner.createdAt)
        ) {
          return { ...owner, configPath };
        }
        continue;
      }
      const [processConfigPath, processOwner] = await Promise.all([
        readProcessEnvironmentValue(pid, 'OPENCODE_CONFIG', this.linuxProcRoot),
        readProcessEnvironmentValue(pid, SERVER_OWNER_ENV, this.linuxProcRoot),
      ]);
      if (processConfigPath === configPath && processOwner === owner.owner) {
        return { ...owner, configPath };
      }
    }
    return null;
  }

  private async readMatchingOwnershipMarker(
    pid: number,
    executable: string,
    birthIdentity: string
  ): Promise<InjectedConfigOwner | null> {
    const owner = await readJsonFile(this.ownershipMarkerPath, parseInjectedConfigOwner);
    if (
      !owner ||
      owner.pid !== pid ||
      owner.port !== this._port ||
      !(await this.matchesExecutableIdentity(owner.executable!, executable)) ||
      !matchesBirthIdentity(owner.birthIdentity!, birthIdentity, owner.createdAt)
    ) {
      return null;
    }
    if (owner.configPath && !(await isSafeInjectedConfigPath(owner.configPath))) return null;
    return owner;
  }

  private async writeOwnershipMarker(lease: ManagedServerOwnershipLease) {
    const marker: InjectedConfigOwner = {
      pid: lease.pid,
      owner: lease.owner,
      createdAt: lease.createdAt,
      port: lease.port,
      executable: lease.executable,
      birthIdentity: lease.birthIdentity,
    };
    if (lease.configPath) marker.configPath = lease.configPath;
    await this.writeOwnershipFile(this.ownershipMarkerPath, marker);
  }

  private async removeOwnershipMarker(expectedOwner: string) {
    const owner = await readJsonFile(this.ownershipMarkerPath, parseInjectedConfigOwner);
    if (owner?.owner !== expectedOwner) return;
    await rm(this.ownershipMarkerPath, { force: true });
  }

  private async readOwnershipLease(): Promise<ManagedServerOwnershipLease | null> {
    await this.validateOwnershipRecord(this.ownershipLeasePath);
    let raw: string;
    try {
      raw = await readFile(this.ownershipLeasePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        logger.warn(
          `Failed to read managed OpenCode ownership: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      return null;
    }
    try {
      const lease = parseManagedServerOwnershipLease(JSON.parse(raw));
      if (lease) return lease;
    } catch {}
    // A reader must not delete a replacement written after its failed parse.
    return null;
  }

  private async validateOwnershipRecord(path: string) {
    if (!this.checkOwnershipFiles) return;
    let info: Stats;
    try {
      info = await lstat(path);
    } catch (error) {
      if (isMissingPathError(error)) return;
      throw error;
    }
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      (process.platform !== 'win32' &&
        (info.uid !== process.geteuid?.() || (info.mode & 0o077) !== 0))
    )
      throw new Error(
        'OpenCode ownership record is not private to this OS user; it was left untouched'
      );
  }

  private async ensureOwnershipDirectory() {
    const directory = dirname(this.ownershipLeasePath);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!this.checkOwnershipFiles) return;
    const info = await lstat(directory);
    // Legacy temp leases have private files in the existing temp namespace.
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      (directory !== tmpdir() &&
        process.platform !== 'win32' &&
        (info.uid !== process.geteuid?.() || (info.mode & 0o077) !== 0))
    )
      throw new Error(
        'OpenCode ownership directory is not private to this OS user; it was left untouched'
      );
  }

  private async writeOwnershipLease(lease: ManagedServerOwnershipLease) {
    await this.writeOwnershipFile(this.ownershipLeasePath, lease);
  }

  private async writeOwnershipFile(
    path: string,
    value:
      | ManagedServerOwnershipLease
      | ManagedServerOwnershipClaim
      | InjectedConfigOwner
      | ManagedConnectionRecord
      | LaunchFailureRecord
      | Pick<LaunchFailureRecord, 'at'>
  ) {
    await this.ensureOwnershipDirectory();
    const temporaryPath = `${path}.${this.hostOwner}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      await writeFile(temporaryPath, `${JSON.stringify(value)}\n`, {
        encoding: 'utf-8',
        mode: 0o600,
        flag: 'wx',
      });
      for (let attempt = 0; ; attempt += 1) {
        try {
          await rename(temporaryPath, path);
          break;
        } catch (err) {
          if (
            attempt >= 3 ||
            !['EEXIST', 'EPERM', 'EBUSY'].includes((err as NodeJS.ErrnoException)?.code || '')
          )
            throw err;
          // Windows readers and antivirus software can briefly hold the target.
          // Retry replacement rather than exposing a partially written lease.
          await delay(25 * (attempt + 1));
        }
      }
    } finally {
      await rm(temporaryPath, { force: true }).catch(() => {});
    }
  }

  private async acquireOwnershipClaim(
    knownHostIdentity?: Pick<ManagedServerOwnershipLease, 'hostPid' | 'hostBirthIdentity'>
  ): Promise<ManagedServerOwnershipClaimHandle | null> {
    return (await this.tryOwnershipClaim(knownHostIdentity)).claim;
  }

  private async tryOwnershipClaim(
    knownHostIdentity?: Pick<ManagedServerOwnershipLease, 'hostPid' | 'hostBirthIdentity'>
  ): Promise<{ claim: ManagedServerOwnershipClaimHandle | null; error?: Error }> {
    await this.ensureOwnershipDirectory();
    const path = `${this.ownershipLeasePath}.claim`;
    // Read the identity first: a claim must not stay empty while a slow inspection runs.
    const hostIdentity = knownHostIdentity ?? (await this.readOwnershipHostIdentity());
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let handle: Awaited<ReturnType<typeof openFile>>;
      try {
        handle = await openFile(path, 'wx', 0o600);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST')
          return { claim: null, error: err instanceof Error ? err : new Error(String(err)) };
        if (attempt > 0 || !(await this.removeStaleOwnershipClaim(path))) return { claim: null };
        continue;
      }

      try {
        const claim: ManagedServerOwnershipClaim = {
          version: 1,
          host: this.hostOwner,
          hostPid: hostIdentity.hostPid ?? process.pid,
          createdAt: Date.now(),
        };
        if (hostIdentity.hostBirthIdentity) {
          claim.hostBirthIdentity = hostIdentity.hostBirthIdentity;
        }
        await handle.writeFile(`${JSON.stringify(claim)}\n`, { encoding: 'utf-8' });
        const held = { path, handle, claim };
        this.activeClaims.add(held);
        return { claim: held };
      } catch (err) {
        await handle.close().catch(() => {});
        await rm(path, { force: true }).catch(() => {});
        throw err;
      }
    }
    return { claim: null };
  }

  private async removeStaleOwnershipClaim(path: string): Promise<boolean> {
    await this.validateOwnershipRecord(path);
    const readClaim = () => readFile(path, 'utf-8').catch(() => null);
    const observed = await readClaim();
    let claim: ManagedServerOwnershipClaim | null = null;
    try {
      claim = observed === null ? null : parseManagedServerOwnershipClaim(JSON.parse(observed));
    } catch {
      // An empty or damaged claim is judged by its age below.
    }

    if (claim) {
      if (claim.host === this.hostOwner) {
        // A failed release leaves this window's own claim behind with nobody using it.
        for (const held of this.activeClaims)
          if (isSameOwnershipClaim(claim, held.claim)) return false;
      } else if (isProcessAlive(claim.hostPid)) {
        if (claim.hostBirthIdentity) {
          const birthIdentity = await readProcessBirthIdentity(claim.hostPid, this.linuxProcRoot);
          if (
            !birthIdentity ||
            matchesBirthIdentity(claim.hostBirthIdentity, birthIdentity, claim.createdAt)
          )
            return false;
        } else {
          // Age alone cannot distinguish a slow owner from a reused PID.
          return false;
        }
      }
    } else {
      try {
        const info = await readStat(path);
        if (Date.now() - info.mtimeMs < LEGACY_OWNERSHIP_CLAIM_STALE_AGE_MS) return false;
      } catch {
        return true;
      }
    }

    // Several windows can judge the same claim stale. Only the holder of this lock may stop its
    // orphan and delete it, so a slower window cannot act on the claim that replaced it.
    if (observed === null) return true;
    const release = await this.acquireReclaimLock(path, observed);
    if (!release) return false;
    try {
      const current = await readClaim();
      if (current === null) return true;
      if (current !== observed) return false;
      if (claim && !(await this.stopOrphanedLaunch(claim))) return false;
      if ((await readClaim()) !== observed) return false;
      await rm(path);
      logger.info('Removed stale OpenCode server ownership claim');
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === 'ENOENT';
    } finally {
      await release();
    }
  }

  /**
   * The lock names the exact claim it may reclaim, and a dead holder is succeeded by a new
   * name instead of being deleted. So no window can remove a lock that another one just took,
   * and a live holder keeps its lock however long it is suspended.
   */
  private async acquireReclaimLock(
    path: string,
    observed: string
  ): Promise<(() => Promise<void>) | null> {
    const holder: ManagedServerOwnershipClaim = {
      version: 1,
      host: this.hostOwner,
      hostPid: process.pid,
      createdAt: Date.now(),
    };
    const { hostBirthIdentity } = await this.readOwnershipHostIdentity();
    if (hostBirthIdentity) holder.hostBirthIdentity = hostBirthIdentity;
    const prefix = `${path}.reclaim-${createHash('sha256').update(observed).digest('hex').slice(0, 16)}`;
    const locks: string[] = [];
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const lock = `${prefix}-${attempt}`;
      locks.push(lock);
      try {
        await writeFile(lock, `${JSON.stringify(holder)}\n`, { flag: 'wx', mode: 0o600 });
        this.activeReclaimLocks.add(lock);
      } catch (error) {
        if (asRecord(error)?.code !== 'EEXIST') return null;
        if (await this.isReclaimLockHeld(lock)) return null;
        continue;
      }
      return async () => {
        // Locks for a claim that is gone protect nothing. Otherwise later windows still
        // need the dead ones in their place to agree on the next name.
        const finished = (await readFile(path, 'utf-8').catch(() => null)) !== observed;
        this.activeReclaimLocks.delete(lock);
        for (const name of finished ? locks.toReversed() : [lock]) await removeOwnershipFile(name);
      };
    }
    return null;
  }

  private async isReclaimLockHeld(lock: string): Promise<boolean> {
    const holder = await readJsonFile(lock, parseManagedServerOwnershipClaim);
    if (!holder) {
      // Its writer died between creating and filling it, or is doing so right now.
      const age = await readStat(lock).then(
        ({ mtimeMs }) => Date.now() - mtimeMs,
        () => 0
      );
      return age <= RECLAIM_LOCK_STALE_AGE_MS;
    }
    // A failed release leaves this window's own lock behind with nobody using it.
    if (holder.host === this.hostOwner) return this.activeReclaimLocks.has(lock);
    if (!isProcessAlive(holder.hostPid)) return false;
    const birthIdentity = await readProcessBirthIdentity(holder.hostPid, this.linuxProcRoot);
    return (
      !birthIdentity ||
      !holder.hostBirthIdentity ||
      matchesBirthIdentity(holder.hostBirthIdentity, birthIdentity, holder.createdAt)
    );
  }

  private async releaseOwnershipClaim(claim: ManagedServerOwnershipClaimHandle) {
    await claim.handle.close().catch(() => {});
    this.activeClaims.delete(claim);
    // No other window reclaims the claim of a live host, so one failed unlink, which
    // Windows reports while a scanner has the file open, would block every later start.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        const current = parseManagedServerOwnershipClaim(
          JSON.parse(await readFile(claim.path, 'utf-8'))
        );
        if (!current || !isSameOwnershipClaim(current, claim.claim)) return;
        await rm(claim.path, { force: true });
        return;
      } catch (err) {
        if (!isTransientWindowsFileError(err)) return;
        await delay(25 * (attempt + 1));
      }
    }
    logger.warn('Could not remove the OpenCode server ownership claim');
  }

  private async claimAvailableOwnershipLease(
    lease: ManagedServerOwnershipLease
  ): Promise<ManagedServerOwnershipLease | null> {
    const claim = await this.acquireOwnershipClaim();
    if (!claim) return null;

    try {
      const current = await this.readOwnershipLease();
      const ownershipAvailable =
        current?.state === 'relinquished' ||
        (current?.state === 'active' && !(await this.isOwnershipHostAlive(current)));
      if (
        !current ||
        current.owner !== lease.owner ||
        current.host !== lease.host ||
        !ownershipAvailable ||
        current.pid !== lease.pid ||
        current.port !== lease.port ||
        current.executable !== lease.executable ||
        current.birthIdentity !== lease.birthIdentity ||
        current.hostPid !== lease.hostPid ||
        current.hostBirthIdentity !== lease.hostBirthIdentity ||
        current.configPath !== lease.configPath
      ) {
        return null;
      }
      if (!(await this.matchesOwnershipLease(current))) return null;
      let recoveredMissingConfig = false;
      if (current.configPath && !(await this.matchesInjectedConfigOwner(current))) {
        if (!(await this.isMissingManagedInjectedConfig(current))) {
          throw new Error(
            'The live OpenCode server has lost its managed configuration; its ownership evidence was retained'
          );
        }
        recoveredMissingConfig = true;
      }
      const claimed: ManagedServerOwnershipLease = {
        ...current,
        host: this.hostOwner,
        state: 'active',
      };
      if (recoveredMissingConfig) delete claimed.configPath;
      delete claimed.hostPid;
      delete claimed.hostBirthIdentity;
      Object.assign(claimed, await this.readOwnershipHostIdentity());
      if (recoveredMissingConfig) await this.writeOwnershipMarker(claimed);
      await this.writeOwnershipLease(claimed);
      if (recoveredMissingConfig) {
        logger.info(
          `Recovered Varro ownership of OpenCode PID ${claimed.pid} after its temporary runtime configuration was removed`
        );
      }
      return claimed;
    } finally {
      await this.releaseOwnershipClaim(claim);
    }
  }

  private async relinquishManagedServerOwnership() {
    const lease = this.ownershipLease;
    if (!lease || lease.host !== this.hostOwner || lease.state !== 'active') return;
    const claim = await this.acquireOwnershipClaim();
    if (!claim) return;
    try {
      const verification = await this.inspectOwnershipLease(lease);
      if (!verification.matches) {
        if (!(await this.isRegisteredProcessRetired(lease))) {
          logger.warn(
            `Managed OpenCode disconnect could not verify the live process; its lease was retained. ${verification.reason}`
          );
          return;
        }
        await this.removeOwnershipLease(lease.owner, lease.host);
        return;
      }
      const current = await this.readOwnershipLease();
      if (
        !current ||
        current.owner !== lease.owner ||
        current.host !== lease.host ||
        current.state !== 'active' ||
        current.birthIdentity !== lease.birthIdentity
      ) {
        return;
      }
      const relinquished: ManagedServerOwnershipLease = {
        ...current,
        state: 'relinquished',
      };
      await this.writeOwnershipLease(relinquished);
      this.ownershipLease = relinquished;
      this._managedProcess = false;
      this.foreignActiveOwnership = false;
    } finally {
      await this.releaseOwnershipClaim(claim);
    }
  }

  private async removeOwnershipLease(expectedOwner?: string, expectedHost?: string) {
    if (expectedOwner) {
      const current = await this.readOwnershipLease();
      if (
        current &&
        (current.owner !== expectedOwner || (expectedHost && current.host !== expectedHost))
      ) {
        this.clearLocalOwnership(expectedOwner, expectedHost);
        return;
      }
    }
    await rm(this.ownershipLeasePath, { force: true });
    this.clearLocalOwnership(expectedOwner, expectedHost);
  }

  private clearLocalOwnership(expectedOwner?: string, expectedHost?: string) {
    const matches = (lease: ManagedServerOwnershipLease | null) =>
      !!lease &&
      (!expectedOwner || lease.owner === expectedOwner) &&
      (!expectedHost || lease.host === expectedHost);
    const currentLaunchOwner = this._process
      ? this.processLaunches.get(this._process)?.owner
      : undefined;
    let cleared = false;

    if (!expectedOwner || matches(this.ownershipLease)) {
      cleared ||= this.ownershipLease !== null;
      this.ownershipLease = null;
    }
    if (!expectedOwner || matches(this.ownershipLeaseCandidate)) {
      cleared ||= this.ownershipLeaseCandidate !== null;
      this.ownershipLeaseCandidate = null;
    }
    if (!expectedOwner || this.ownershipOwner === expectedOwner) {
      cleared ||= this.ownershipOwner !== null;
      this.ownershipOwner = null;
    }
    if (!expectedOwner || currentLaunchOwner === expectedOwner || (!this._process && cleared)) {
      this._managedProcess = false;
    }
    if (cleared) this.foreignActiveOwnership = false;
  }

  private async clearManagedServerOwnership(expectedOwner: string, expectedHost: string) {
    await Promise.all([
      this.removeOwnershipLease(expectedOwner, expectedHost),
      this.removeOwnershipMarker(expectedOwner),
    ]);
  }

  async stopServerForRestart() {
    const ports = this.isAutomaticPort
      ? [this._port]
      : [...new Set([this._port, this.originalPort])];
    if (this.foreignActiveOwnership) await this.refreshManagedServerOwnership();
    if (this._process || (this._managedProcess && this.ownershipLease)) {
      await this.stopManagedProcessForRestart();
    }

    for (const port of ports) {
      if ((await findListeningPids(port, this.linuxProcRoot)).length > 0) {
        throw new Error(
          `Port ${port} is occupied by a process Varro does not own; stop it explicitly before restarting`
        );
      }
    }

    this._port = this.originalPort;
    this.portFallbackAttempts = 0;
    this.portInUseDetected = false;
    this.automaticPortSelected = false;
  }

  async disposeProcess(options: { stopProcess: boolean }) {
    if (this.credentialRegistration) {
      this.detachProcessListeners(this._process);
      this._process = null;
      this.clearLocalOwnership();
      this.credentialRegistration = null;
      return;
    }
    if (options.stopProcess) {
      this._port = this.originalPort;
      this.automaticPortSelected = false;
      this.portFallbackAttempts = 0;
      this.portInUseDetected = false;
    }
    if (!options.stopProcess) {
      if (this._process) {
        this.detachProcessListeners(this._process);
        this._process = null;
      }
      await this.relinquishManagedServerOwnership();
      this._managedProcess = false;
      if (this.injectedConfigOwnerPid || this.ownershipLease) return;
      await this.cleanupInjectedConfigFile();
      return;
    }
    if (options.stopProcess && (this._process || (this._managedProcess && this.ownershipLease))) {
      await this.stopManagedProcessForRestart();
    } else {
      await this.cleanupInjectedConfigFile();
    }
  }

  startMaintenanceLoop(tick: () => void) {
    if (this.maintenanceTimer) return;
    this.maintenanceTimer = setInterval(() => {
      tick();
    }, OpenCodeProcess.VERSION_CHECK_INTERVAL_MS);
  }

  stopMaintenanceLoop() {
    if (!this.maintenanceTimer) return;
    clearInterval(this.maintenanceTimer);
    this.maintenanceTimer = null;
    this.pendingMaintenanceCheck = null;
  }

  requestMaintenanceCheck(tick: () => void, force = false) {
    if (this.maintenanceInFlight) {
      if (force) this.pendingMaintenanceCheck = tick;
      return;
    }
    const now = Date.now();
    if (
      !force &&
      this.lastMaintenanceCheckAt !== null &&
      now - this.lastMaintenanceCheckAt < OpenCodeProcess.VERSION_CHECK_INTERVAL_MS
    ) {
      return;
    }
    this.lastMaintenanceCheckAt = now;
    tick();
  }

  async runMaintenanceTick(callbacks: MaintenanceCallbacks) {
    if (this.maintenanceInFlight || callbacks.isDisposing()) return;
    this.lastMaintenanceCheckAt = Date.now();
    this.maintenanceInFlight = true;
    try {
      if (
        (callbacks.reusedServer || this.ownershipLease || this.foreignActiveOwnership) &&
        !(await this.refreshManagedServerOwnership())
      )
        return;
      const installedCliVersion = await callbacks.readInstalledCliVersion();
      const health =
        callbacks.getStatus().state === 'running' ? await callbacks.readHealthInfo() : null;
      // Reusing a server permits an owned same-family update and restart, not an
      // implicit migration. Missing version evidence leaves it running.
      if (
        callbacks.reusedServer &&
        (!health?.healthy ||
          !openCodeApiVersion(health.version ?? '') ||
          openCodeApiVersion(health.version ?? '') !==
            openCodeApiVersion(installedCliVersion ?? ''))
      )
        return;
      // Switch to the installed v2 CLI before checking for further updates. The
      // v1 server's upgrade endpoint would update its own binary, not the v2 CLI.
      const switchingToV2 =
        health?.healthy &&
        openCodeApiVersion(health.version ?? '') === 1 &&
        openCodeApiVersion(installedCliVersion ?? '') === 2;
      // Only the verified owner installs CLI updates, so windows sharing a reused
      // server do not race installers. Updates stay within the running family.
      const updatedCliVersion =
        switchingToV2 || (callbacks.reusedServer && !this._managedProcess)
          ? null
          : await callbacks.maybeSuggestCliUpdate(installedCliVersion);
      const restartCliVersion = updatedCliVersion || installedCliVersion;

      if (callbacks.getStatus().state !== 'running' || !restartCliVersion) {
        return;
      }

      const serverVersion = typeof health?.version === 'string' ? health.version.trim() : '';
      if (!health?.healthy || !serverVersion) {
        return;
      }

      if (compareVersions(restartCliVersion, serverVersion) <= 0) {
        this.lastLoggedUnmanagedRestartKey = '';
        return;
      }

      if (await callbacks.hasActiveSessions()) {
        return;
      }

      if (callbacks.reusedServer && !this._managedProcess) return;
      if (!this._managedProcess && this.autoStart) {
        await callbacks.takeOwnershipOfExistingServer();
      }

      if (!this._managedProcess) {
        const key = `${serverVersion}->${restartCliVersion}`;
        if (this.lastLoggedUnmanagedRestartKey !== key) {
          this.lastLoggedUnmanagedRestartKey = key;
          logger.info(
            this.autoStart
              ? `OpenCode CLI ${restartCliVersion} is newer than running server ${serverVersion}, but Varro does not own the server; continuing with the existing server`
              : `OpenCode CLI ${restartCliVersion} is newer than running server ${serverVersion}, but Varro server auto-start is disabled; skipping automatic restart`
          );
        }
        return;
      }

      this.lastLoggedUnmanagedRestartKey = '';
      await callbacks.restartServerForCliUpdate(serverVersion, restartCliVersion);
    } catch (err) {
      logger.warn(
        `OpenCode background maintenance failed: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      this.maintenanceInFlight = false;
      const pendingMaintenanceCheck = this.pendingMaintenanceCheck;
      this.pendingMaintenanceCheck = null;
      if (pendingMaintenanceCheck && !callbacks.isDisposing()) {
        pendingMaintenanceCheck();
      }
    }
  }

  async maybeSuggestCliUpdate(
    installedCliVersion: string | null,
    callbacks: MaybeSuggestCliUpdateCallbacks
  ): Promise<string | null> {
    if (!installedCliVersion) return null;

    const now = Date.now();
    if (now - this.lastCliUpdateCheckAt < OpenCodeProcess.CLI_UPDATE_CHECK_INTERVAL_MS) {
      return null;
    }
    const latestCliVersion = await callbacks.readLatestCliVersion();
    if (!latestCliVersion) {
      this.lastCliUpdateCheckAt =
        now -
        OpenCodeProcess.CLI_UPDATE_CHECK_INTERVAL_MS +
        OpenCodeProcess.CLI_UPDATE_CHECK_FAILURE_RETRY_MS;
      return null;
    }
    this.lastCliUpdateCheckAt = now;
    if (
      openCodeApiVersion(latestCliVersion) !== openCodeApiVersion(installedCliVersion) ||
      compareVersions(latestCliVersion, installedCliVersion) <= 0
    ) {
      return null;
    }

    let backgroundFailure: UpgradeFailureReport | null = null;
    if (
      this.isBackgroundCliAutoUpdateEnabled() &&
      (process.platform !== 'win32' || openCodeApiVersion(installedCliVersion) === 2)
    ) {
      if (this.lastSuggestedCliVersion === latestCliVersion) {
        return null;
      }
      try {
        await this.runBackgroundCliUpgrade(installedCliVersion, latestCliVersion, callbacks);
        this.lastSuggestedCliVersion = latestCliVersion;
        return latestCliVersion;
      } catch (err) {
        backgroundFailure = this.describeUpgradeError(err);
        logger.warn(`Failed to auto-update OpenCode CLI in background: ${backgroundFailure.cause}`);
      }
    }

    if (this.lastSuggestedCliVersion === latestCliVersion) {
      return null;
    }
    this.lastSuggestedCliVersion = latestCliVersion;

    if (backgroundFailure) {
      // The routine "update is available" phrasing would hide the fact that
      // Varro already tried and failed, and the default action would re-run
      // the command that just failed.
      this.reportFailedBackgroundUpgrade(latestCliVersion, backgroundFailure, callbacks);
      return null;
    }

    const upgradeCommand = this.cliUpgradeCommand(latestCliVersion);
    const message = `OpenCode CLI ${latestCliVersion} is available (installed: ${installedCliVersion}). Update with: ${upgradeCommand}`;
    logger.info(message);
    void Promise.resolve(
      vscode.window.showInformationMessage(message, OpenCodeProcess.CLI_UPGRADE_ACTION)
    )
      .then(async (action) => {
        if (action === OpenCodeProcess.CLI_UPGRADE_ACTION) {
          if (await callbacks.upgradeRunningServer(latestCliVersion)) {
            callbacks.requestMaintenanceCheck();
            return;
          }
          await this.runTerminalCliUpgrade(latestCliVersion, callbacks);
        }
      })
      .catch((err: unknown) => {
        logger.warn(
          `Failed to handle OpenCode CLI update notification action: ${err instanceof Error ? err.message : String(err)}`
        );
      });
    return null;
  }

  /**
   * Turns a raw upgrade error into the cause plus the one instruction that
   * actually applies to this install.
   */
  describeUpgradeError(err: unknown): UpgradeFailureReport {
    const cause = err instanceof Error ? err.message : String(err);
    const { installMethod } = this.getInstallInfo();
    const kind = classifyUpgradeFailure(cause, process.platform);
    const packageName =
      openCodeApiVersion(this.installedCliVersionCache?.value ?? '') === 2
        ? '@opencode/cli'
        : 'opencode-ai';
    return {
      cause,
      kind,
      installMethod,
      guidance: describeUpgradeFailure(kind, installMethod, process.platform, packageName),
      suggestedCommand: getRecoveryCommand(kind, installMethod, process.platform, packageName),
    };
  }

  private reportFailedBackgroundUpgrade(
    latestCliVersion: string,
    failure: UpgradeFailureReport,
    callbacks: MaybeSuggestCliUpdateCallbacks
  ) {
    const message = `Varro could not update the OpenCode CLI to ${latestCliVersion} automatically. ${failure.guidance}`;
    logger.warn(message);

    const actions: string[] = [];
    if (failure.suggestedCommand) actions.push(OpenCodeProcess.CLI_UPGRADE_IN_TERMINAL_ACTION);
    actions.push(OpenCodeProcess.SHOW_LOGS_ACTION);

    void Promise.resolve(vscode.window.showWarningMessage(message, ...actions))
      .then(async (action) => {
        if (action === OpenCodeProcess.SHOW_LOGS_ACTION) {
          logger.show();
          return;
        }
        if (action === OpenCodeProcess.CLI_UPGRADE_IN_TERMINAL_ACTION && failure.suggestedCommand) {
          // Same prerequisite as the regular terminal upgrade: on Windows the
          // managed server holds opencode.exe open, and the manual retry would
          // hit the very file lock this guidance is about.
          await callbacks.prepareForWindowsCliUpgrade(latestCliVersion);
          await this.runInTerminal(failure.suggestedCommand, 'OpenCode Update', callbacks);
        }
      })
      .catch((err: unknown) => {
        logger.warn(
          `Failed to handle OpenCode CLI update failure notification action: ${err instanceof Error ? err.message : String(err)}`
        );
      });
  }

  async readInstalledCliVersion(): Promise<string | null> {
    const now = Date.now();
    if (
      this.installedCliVersionCache &&
      now - this.installedCliVersionCache.checkedAt < OpenCodeProcess.VERSION_CHECK_INTERVAL_MS
    ) {
      return this.installedCliVersionCache.value;
    }
    if (this.installedCliVersionOperation) return this.installedCliVersionOperation;

    const operation = this.readInstalledCliVersionUncached();
    this.installedCliVersionOperation = operation;
    try {
      const value = await operation;
      this.installedCliVersionCache = { value, checkedAt: now };
      return value;
    } finally {
      if (this.installedCliVersionOperation === operation) {
        this.installedCliVersionOperation = null;
      }
    }
  }

  rememberInstalledCliVersion(version: string): void {
    const value = extractVersion(version);
    if (!value) return;
    this.installedCliVersionCache = { value, checkedAt: Date.now() };
  }

  private async readInstalledCliVersionUncached(): Promise<string | null> {
    if (this.simulateMissingCli) {
      return null;
    }

    // Re-scan automatic discovery when the version cache expires so a newly
    // installed v2 CLI can replace the cached v1 path on the next idle restart.
    if (!this.command) {
      this.resolvedCommandCache = null;
      const key = this.getResolvedCommandCacheKey();
      const candidates = this.getAutomaticCommandCandidates();
      let fallback: { command: string; version: string | null } | null = null;
      let firstError: Error | null = null;
      for (const command of candidates) {
        this.resolvedCommandCache = { key, value: command, found: true };
        try {
          const version = await this.readResolvedCliVersion();
          // A command named opencode2 can be a wrapper around v1. Its name
          // must not hide a real v2 installation later in the search path.
          if (openCodeApiVersion(version ?? '') === 2) return version;
          fallback ??= { command, version };
        } catch (error) {
          firstError ??= error instanceof Error ? error : new Error(String(error));
        }
      }
      if (fallback) {
        this.resolvedCommandCache = { key, value: fallback.command, found: true };
        return fallback.version;
      }
      this.resolvedCommandCache = null;
      if (firstError) throw firstError;
    }

    return this.readResolvedCliVersion();
  }

  private async readResolvedCliVersion(): Promise<string | null> {
    try {
      const output = await this.runCliCommand(['--version']);
      return extractVersion(output);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (OpenCodeProcess.isMissingCliFailure(message)) {
        return null;
      }
      // The Windows shim reports itself missing through cmd.exe rather than
      // ENOENT, and only counts when the CLI is the command that went missing.
      if (
        !this.resolveCommandInfo().found &&
        OpenCodeProcess.isShellCommandNotFoundFailure(message)
      ) {
        return null;
      }
      throw err;
    }
  }

  async readLatestCliVersion(installedVersion?: string | null): Promise<string | null> {
    try {
      const version = installedVersion ?? (await this.readInstalledCliVersion());
      if (!version) return null;
      const packageName = openCodeApiVersion(version) === 2 ? '@opencode%2Fcli' : 'opencode-ai';
      const res = await fetch(`https://registry.npmjs.org/${packageName}/latest`, {
        signal: AbortSignal.timeout(OpenCodeProcess.CLI_REGISTRY_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`Failed to fetch latest OpenCode CLI version: ${res.status}`);
      }
      const data = (await res.json()) as { version?: unknown };
      const latest = typeof data.version === 'string' ? extractVersion(data.version) : null;
      return latest && openCodeApiVersion(latest) === openCodeApiVersion(version) ? latest : null;
    } catch (err) {
      logger.warn(
        `Failed to check for OpenCode CLI updates: ${err instanceof Error ? err.message : String(err)}`
      );
      return null;
    }
  }

  private isBackgroundCliAutoUpdateEnabled() {
    return this.isAutoUpdateEnabled;
  }

  async upgradeCli(targetVersion: string) {
    // Update failures are platform- and install-specific and hard to reproduce
    // on purpose, so the recovery guidance is exercised by injecting the stderr
    // instead of breaking a real install.
    const simulatedFailure = vscode.workspace
      .getConfiguration('varro')
      .get<string>('debug.simulateUpgradeFailure', '')
      .trim();
    if (simulatedFailure) {
      throw new Error(simulatedFailure);
    }

    const { stdout, stderr } = await this.runCliCommandWithDiagnostics(
      this.cliUpgradeArgs(targetVersion),
      OpenCodeProcess.CLI_BACKGROUND_UPGRADE_TIMEOUT_MS
    );
    // Everything the command printed, so the caller can classify the real cause
    // rather than inventing one after the fact.
    return [stderr, stdout.trim()].filter(Boolean).join('\n');
  }

  private async runBackgroundCliUpgrade(
    installedCliVersion: string,
    latestCliVersion: string,
    callbacks: MaybeSuggestCliUpdateCallbacks
  ) {
    logger.info(
      `Automatically updating OpenCode CLI from ${installedCliVersion} to ${latestCliVersion} in background`
    );
    // V2's Windows updater retains the running image while replacing the install.
    // Use that CLI directly rather than the legacy server upgrade endpoint.
    const windowsV2 = process.platform === 'win32' && openCodeApiVersion(installedCliVersion) === 2;
    if (!windowsV2 && (await callbacks.upgradeRunningServer(latestCliVersion))) {
      logger.info(
        `Updated OpenCode CLI to ${latestCliVersion} through the running OpenCode server`
      );
      await this.verifyUpgradedCli(latestCliVersion, '');
      return;
    }
    const diagnostics = await this.upgradeCli(latestCliVersion);
    await this.verifyUpgradedCli(latestCliVersion, diagnostics);
    logger.info(`Updated OpenCode CLI to ${latestCliVersion} in background`);
  }

  /**
   * A zero exit code is not proof the upgrade happened: `opencode upgrade`
   * handles its own errors and can report failure while exiting successfully.
   * Only the version on disk settles it. Whatever the command printed is what
   * gets thrown, because that text is the only thing that can classify the
   * failure into actionable guidance - a message invented here would always
   * classify as `unknown`.
   */
  private async verifyUpgradedCli(targetVersion: string, diagnostics: string) {
    this.clearResolvedCommandCache();
    const installed = await this.readInstalledCliVersion();
    if (installed && compareVersions(installed, targetVersion) >= 0) return;

    const outcome = `the upgrade reported success but the installed CLI is still ${installed || 'unreadable'}`;
    const reason = diagnostics.trim();
    throw new Error(reason ? `${reason} (${outcome})` : outcome);
  }

  private async runTerminalCliUpgrade(
    targetVersion: string,
    callbacks: MaybeSuggestCliUpdateCallbacks
  ) {
    if (process.platform === 'win32') {
      await callbacks.prepareForWindowsCliUpgrade(targetVersion);
    }
    await this.runInTerminal(
      this.cliUpgradeCommand(targetVersion),
      'OpenCode Upgrade',
      callbacks,
      true
    );
  }

  private cliUpgradeCommand(targetVersion: string): string {
    const command = this.resolveCommand();
    const quoted = `'${command.replace(/'/g, process.platform === 'win32' ? "''" : "'\\''")}'`;
    return `${process.platform === 'win32' ? '& ' : ''}${quoted} ${this.cliUpgradeArgs(targetVersion).join(' ')}`;
  }

  private cliUpgradeArgs(targetVersion: string): string[] {
    const subcommand =
      process.platform === 'win32' && openCodeApiVersion(targetVersion) === 2
        ? 'update'
        : 'upgrade';
    return [subcommand, targetVersion];
  }

  resolveCommand(): string {
    return this.resolveCommandInfo().command;
  }

  /**
   * Drops the memoized lookup so a CLI installed while this window was open is
   * picked up. The cache key only covers the environment, which does not change
   * when the user installs OpenCode from the panel's own terminal button.
   */
  clearResolvedCommandCache() {
    this.resolvedCommandCache = null;
    this.installedCliVersionCache = null;
  }

  /**
   * Resolves the CLI path and reports whether it was actually found on disk.
   * `found` is what separates "OpenCode is not installed" from "the path you
   * configured does not exist" and from "it is installed but not where Varro
   * looked" - three failures that need three different instructions.
   */
  resolveCommandInfo(): { command: string; found: boolean } {
    if (this.command) {
      const looksLikePath = /[\\/]/.test(this.command);
      if (looksLikePath) {
        const pathTools =
          process.platform === 'win32' ? win32 : { isAbsolute, resolve: resolvePath };
        const command = pathTools.isAbsolute(this.command)
          ? this.command
          : pathTools.resolve(this.getWorkspaceCwd() || process.cwd(), this.command);
        return { command, found: existsSync(command) };
      }

      const candidates =
        process.platform === 'win32' && !/\.(?:exe|cmd|bat)$/i.test(this.command)
          ? [this.command, `${this.command}.exe`, `${this.command}.cmd`, `${this.command}.bat`]
          : [this.command];
      for (const dir of this.serverPathEntries()) {
        for (const candidate of candidates) {
          const command = join(dir, candidate);
          if (existsSync(command)) return { command, found: true };
        }
      }
      return { command: this.command, found: false };
    }

    const cacheKey = this.getResolvedCommandCacheKey();
    if (this.resolvedCommandCache?.key === cacheKey) {
      return {
        command: this.resolvedCommandCache.value,
        found: this.resolvedCommandCache.found,
      };
    }

    const command = this.getAutomaticCommandCandidates()[0];
    if (command) {
      this.resolvedCommandCache = { key: cacheKey, value: command, found: true };
      return { command, found: true };
    }

    const fallback = process.platform === 'win32' ? 'opencode.cmd' : 'opencode';
    this.resolvedCommandCache = { key: cacheKey, value: fallback, found: false };
    return { command: fallback, found: false };
  }

  private getAutomaticCommandCandidates(): string[] {
    const commands: string[] = [];
    const directories = this.serverPathEntries();
    for (const name of ['opencode2', 'opencode']) {
      const candidates =
        process.platform === 'win32' ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name];
      for (const dir of directories) {
        for (const candidate of candidates) {
          const fullPath = join(dir, candidate);
          if (existsSync(fullPath)) commands.push(fullPath);
        }
      }
    }

    return [...new Set(commands)];
  }

  getInstallInfo(): {
    resolvedCommand: string;
    configuredCommand: string;
    configuredCommandMissing: boolean;
    found: boolean;
    installMethod: OpenCodeInstallMethod;
    searchedPaths: string[];
  } {
    const { command, found } = this.resolveCommandInfo();
    return {
      resolvedCommand: command,
      configuredCommand: this.command,
      configuredCommandMissing: Boolean(this.command) && !found,
      found,
      installMethod: detectInstallMethod({
        // `/opt/homebrew/bin/opencode` is the same path whether Homebrew or an
        // npm global under Homebrew's Node put it there; only the link target
        // (Cellar vs node_modules) tells them apart, and recommending
        // `brew upgrade` for an npm install fails outright.
        resolvedCommand: found ? this.resolveLinkTarget(command) : command,
        configuredCommand: this.command,
      }),
      searchedPaths: this.command && /[\\/]/.test(this.command) ? [] : this.serverPathEntries(),
    };
  }

  private resolveLinkTarget(command: string): string {
    try {
      return realpathSync(command);
    } catch {
      return command;
    }
  }

  private buildServerEnv(
    configPath = this.injectedConfigPath,
    owner = this.ownershipOwner
  ): NodeJS.ProcessEnv {
    const env = buildServerEnv();
    if (configPath) {
      setEnvironmentValue(env, 'OPENCODE_CONFIG', configPath);
    }
    if (owner) {
      setEnvironmentValue(env, SERVER_OWNER_ENV, owner);
    }
    return env;
  }

  private async runCliCommand(
    args: string[],
    timeoutMs = OpenCodeProcess.CLI_COMMAND_TIMEOUT_MS
  ): Promise<string> {
    return (await this.runCliCommandWithDiagnostics(args, timeoutMs)).stdout;
  }

  /**
   * Same spawn, but keeps stderr on success. `opencode upgrade` handles its own
   * errors and exits 0 after printing the reason, so on that command stderr is
   * the only place the actual cause exists.
   */
  private async runCliCommandWithDiagnostics(
    args: string[],
    timeoutMs = OpenCodeProcess.CLI_COMMAND_TIMEOUT_MS
  ): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let proc: ChildProcess | null = null;
      let handleStdout: ((data: Buffer) => void) | null = null;
      let handleStderr: ((data: Buffer) => void) | null = null;

      const finish = (result: { output?: string; error?: Error }) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (proc) {
          proc.removeAllListeners();
          if (handleStdout) proc.stdout?.off('data', handleStdout);
          if (handleStderr) proc.stderr?.off('data', handleStderr);
          proc = null;
          handleStdout = null;
          handleStderr = null;
        }
        if (result.error) {
          reject(result.error);
          return;
        }
        resolve({ stdout: result.output || '', stderr: stderr.trim() });
      };

      try {
        const command = this.resolveCommand();
        const spawnOptions: SpawnOptions = {
          stdio: ['ignore', 'pipe', 'pipe'],
          cwd: this.getWorkspaceCwd(),
          env: this.buildServerEnv(),
          windowsHide: true,
        };
        proc = spawnOpenCodeCli(command, args, spawnOptions);

        handleStdout = (data: Buffer) => {
          stdout = appendBoundedCliOutput(stdout, data.toString());
        };
        handleStderr = (data: Buffer) => {
          const chunk = data.toString();
          stderr = appendBoundedCliOutput(stderr, chunk);
          if (isPortInUseMessage(chunk)) {
            this.portInUseDetected = true;
          }
        };
        proc.stdout?.on('data', handleStdout);
        proc.stderr?.on('data', handleStderr);
        proc.once('error', (err) => {
          if (timedOut) return;
          finish({
            error: err.message.includes('ENOENT')
              ? new Error(OpenCodeProcess.MISSING_CLI_MESSAGE)
              : err,
          });
        });
        proc.once('close', (code, signal) => {
          if (timedOut) return;
          if (code === 0) {
            finish({ output: stdout.trim() });
            return;
          }
          const message =
            stderr.trim() ||
            stdout.trim() ||
            `OpenCode CLI command failed${signal ? ` (${signal})` : code !== null ? ` (code ${code})` : ''}`;
          finish({ error: new Error(message) });
        });

        timer = setTimeout(() => {
          const runningProc = proc;
          timedOut = true;
          if (!runningProc) {
            finish({ error: new Error('OpenCode CLI command timed out') });
            return;
          }
          void terminateCliProcessTree(runningProc).then(() => {
            finish({ error: new Error('OpenCode CLI command timed out') });
          });
        }, timeoutMs);
      } catch (err) {
        finish({ error: err instanceof Error ? err : new Error(String(err)) });
      }
    });
  }

  private async runInTerminal(
    command: string,
    title: string,
    callbacks: {
      getWorkspaceCwd: () => string | undefined;
      finishWindowsCliUpgrade?: () => void | Promise<void>;
    },
    usePowerShell = false
  ) {
    const text = command.trim();
    if (!text) return;

    try {
      if (process.platform === 'win32' && callbacks.finishWindowsCliUpgrade) {
        await runWindowsCliUpdate(
          text,
          title,
          callbacks.getWorkspaceCwd(),
          callbacks.finishWindowsCliUpgrade
        );
        return;
      }
      const options: vscode.TerminalOptions = {
        name: title,
        cwd: callbacks.getWorkspaceCwd(),
      };
      if (usePowerShell && process.platform === 'win32') options.shellPath = 'powershell.exe';
      const terminal = vscode.window.createTerminal(options);
      terminal.show(false);
      terminal.sendText(text, true);
    } catch (err) {
      await callbacks.finishWindowsCliUpgrade?.();
      throw err;
    }
  }

  getWorkspaceCwd(): string | undefined {
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    const activeFolder = activeUri ? vscode.workspace.getWorkspaceFolder(activeUri) : undefined;
    if (activeFolder) {
      return activeFolder.uri.fsPath;
    }

    const folders = vscode.workspace.workspaceFolders;
    return folders && folders.length > 0
      ? folders[0]!.uri.fsPath
      : getVarroStateDirectory('scratch');
  }

  private serverPathEntries(): string[] {
    return getServerPathEntries();
  }

  private getResolvedCommandCacheKey() {
    return JSON.stringify({
      platform: process.platform,
      pathEntries: this.serverPathEntries(),
      home: process.env.HOME || process.env.USERPROFILE || '',
      pnpmHome: process.env.PNPM_HOME || '',
      appData: process.env.APPDATA || '',
      localAppData: process.env.LOCALAPPDATA || '',
    });
  }
}
