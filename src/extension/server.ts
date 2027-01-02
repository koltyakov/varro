/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type -- Server, process, and extension API values are validated before state transitions. */
/* oxlint-disable anti-slop/no-known-value-widening, anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Server assertions follow lifecycle, process, and response validation. */
import type { ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { existsSync } from 'fs';
import { stat } from 'fs/promises';
import { join } from 'path';
import * as vscode from 'vscode';
import { MINIMUM_SUPPORTED_OPENCODE_VERSION } from '../shared/opencode-compatibility';
import { type OpenCodeInstallMethod } from '../shared/opencode-install';
import {
  parseServerEvent,
  type RestartBlockedState,
  type ServerErrorBlockedBy,
  type ServerErrorDetail,
  type ServerStatus,
} from '../shared/protocol';
import { isMissingWorkspaceDirectoryMessage } from '../shared/workspace-directory-error';
import { normalizeWorkspaceIdentity } from '../shared/workspace-path';
import { asRecord } from '../shared/type-utils';
import {
  measureStartupPhase,
  STARTUP_CREDENTIAL_TIMEOUT_MS,
  withStartupDeadline,
} from '../shared/startup';
import type { StartupPhase } from '../shared/startup';
import {
  OpenCodeProcess,
  type OpenCodePortSetting,
  type OpenCodeServerOwnership,
  type UpgradeFailureReport,
} from './open-code-process';
import {
  OpenCodeTransport,
  type OpenCodeRequestOptions,
  type OpenCodeRescopeResult,
} from './open-code-transport';
import type { BackgroundJudgeModelResolver } from './background-process-judge';
import { readSymlinkedSessionDirectories } from './local-session-directories';
import { logger } from './logger';
import {
  ConnectionDeclinedError,
  LaunchNotAllowedError,
  RetryableStartupError,
  ServerUnresponsiveError,
  START_CANCELLED_MESSAGE,
} from './server-crash';
import { diagnosticTimeline } from './diagnostics';
import { ServerLifecycleStateMachine } from './server-lifecycle';
import { compareVersions, normalizeRunningStatus } from './server-utils';
import { FULL_SESSION_LIST_LIMIT } from './util/session-list';
import { basicAuthorization } from './opencode-connection';
import {
  inspectLocalServerAccount,
  isLoopbackPortRefusing,
  isProcessAlive,
} from './process-inspection';
import {
  ManagedServerConnectionChangedError,
  ProcessInspectionTimeoutError,
  ServerNotListeningError,
} from './process-inspection-error';
import { readLocalServerConnectionInfo } from './server-connection-info';
import type { ServerConnectionInfo } from './server-connection-info';
import { ServerConnectionAdmission } from './server-connection-admission';
import { ServerConnectionMonitor } from './server-connection-monitor';
import { TrustedServers } from './trusted-servers';
import {
  isSupportedOpenCodeVersion,
  minimumVersion,
  createUpdateRequiredError,
} from './server-compatibility';
import { ServerLaunch } from './server-launch';
import { ServerRecovery } from './server-recovery';

export interface OpenCodeServerInfo {
  status: ServerStatus;
  url: string;
  port: number;
  command: string;
  autoStart: boolean;
  managedProcess: boolean;
  ownership: OpenCodeServerOwnership;
  processId: number | null;
  cliVersion: string | null;
  cliVersionError: string | null;
  cliInstalledAt: number | null;
  connections: ServerConnectionInfo;
  installMethod: OpenCodeInstallMethod;
  resolvedCommand: string;
  searchedPaths: string[];
  activeAgentCount: number | null;
  activeAgentError: string | null;
  health: { healthy: boolean; version?: string };
  workspaceCwd: string | undefined;
}

function isSuccessfulUpgradeResult(value: unknown): value is { success: true; version: string } {
  return (
    !!value &&
    typeof value === 'object' &&
    (value as { success?: unknown }).success === true &&
    typeof (value as { version?: unknown }).version === 'string'
  );
}

function getUpgradeErrorMessage(value: unknown) {
  if (!value || typeof value !== 'object') return '';
  const error = (value as { error?: unknown }).error;
  return typeof error === 'string' ? error : '';
}

function addActiveAgentIDs(value: unknown, activeAgentIDs: Set<string>) {
  if (!value || typeof value !== 'object') return;
  for (const [sessionID, status] of Object.entries(value as Record<string, unknown>)) {
    const entry = status && typeof status === 'object' ? (status as Record<string, unknown>) : null;
    const type = typeof entry?.type === 'string' ? entry.type : undefined;
    if (type === 'busy' || type === 'retry') activeAgentIDs.add(sessionID);
  }
}

function getSessionID(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const info =
    record.info && typeof record.info === 'object'
      ? (record.info as Record<string, unknown>)
      : null;
  const id = record.sessionID ?? record.sessionId ?? info?.sessionID ?? info?.sessionId;
  return typeof id === 'string' && id.trim() ? id : null;
}

export class RestartBlockedError extends Error {
  constructor(readonly blockers: RestartBlockedState) {
    super('OpenCode has active sessions; finish them before restarting the server');
    this.name = 'RestartBlockedError';
  }
}

class SeparateAutomaticServerRequested extends Error {
  override readonly name = 'SeparateAutomaticServerRequested';
}

export class OpenCodeServer extends EventEmitter {
  private static readonly START_DISPOSED_MESSAGE = START_CANCELLED_MESSAGE;
  /** Lets the owning window relaunch first; followers then reuse its new registration. */
  private static readonly FOLLOWER_RECOVERY_DELAY_MS = 1000;

  private readonly lifecycle = new ServerLifecycleStateMachine();
  private readonly processManager: OpenCodeProcess;
  private readonly transport: OpenCodeTransport;
  private _status: ServerStatus = { state: 'stopped' };

  private readonly recovery: ServerRecovery;
  private readonly launch: ServerLaunch;
  private startupOperationId = '';

  private measureStartup<T>(phase: StartupPhase, operation: () => PromiseLike<T>): Promise<T> {
    const operationId = this.startupOperationId;
    const generation = this.disposeGeneration;
    const attempt = this.lifecycle.startAttemptId;
    return measureStartupPhase(phase, operation, (timing) => {
      diagnosticTimeline.record({
        event: 'startup-phase',
        operationId,
        generation,
        attempt,
        platform: process.platform,
        arch: process.arch,
        runtime: process.version,
        ...timing,
      });
    });
  }
  /** Counts connections, so a window can tell that it reached a newer server. */
  private connectionEpoch = 0;
  private restartReadyToStart = false;
  private pendingTerminalCliUpgrades = 0;
  private restoreServerAfterTerminalCliUpgrade = false;
  private terminalCliUpgradeWorkspaceIdentity: string | null = null;
  private terminalCliUpgradeTargetVersion: string | null = null;
  private terminalCliUpgradePreparationOperation: Promise<void> | null = null;
  private terminalCliUpgradeFinishOperation: Promise<void> | null = null;
  private lastRestartBlockers: RestartBlockedState | null = null;
  private adoptedServerRecoveryOperation: Promise<void> | null = null;
  private existingServerPreparationOperation: Promise<void> | null = null;
  private streamTimeoutReconciliationOperation: Promise<void> | null = null;
  private askAgentReconciliationOperation: Promise<void> | null = null;
  private runtimeAskRecoveryPending = false;
  private savedServerAuthorization: { url: string; value: string } | undefined;
  private backgroundJudgeModel: BackgroundJudgeModelResolver | undefined;
  private readonly admission: ServerConnectionAdmission;
  private readonly connectionMonitor: ServerConnectionMonitor;
  private readonly trustedServers: TrustedServers | undefined;
  private preserveExistingProcess = false;
  private registeredEndpoint = false;
  private externalEndpoint = false;
  private managedConnection = false;
  private connectedPid: number | undefined;

  constructor(
    port: OpenCodePortSetting,
    autoStart: boolean,
    command?: string,
    simulateMissingCli = false,
    ownershipLeasePath?: string,
    private readonly secrets?: vscode.SecretStorage,
    private readonly legacyDefaultEndpoint = false,
    workspaceState?: Pick<vscode.Memento, 'get' | 'update'>
  ) {
    super();
    this.processManager = new OpenCodeProcess(
      port,
      autoStart,
      command,
      simulateMissingCli,
      ownershipLeasePath
    );
    this.trustedServers =
      workspaceState &&
      new TrustedServers(workspaceState, (hasEntries) => {
        // Hide the forget command while there is nothing to forget.
        void vscode.commands.executeCommand('setContext', 'varro:hasTrustedServers', hasEntries);
      });
    // An automatic port changes, so trust in it would outlive the server it was given to.
    const endpointTrust = this.processManager.isAutomaticPort ? undefined : this.trustedServers;
    this.admission = new ServerConnectionAdmission(
      () => this.url,
      () => inspectLocalServerAccount(this.processManager.port),
      async (account, url) => {
        // Background healing must not interrupt the user. The visible error offers a restart.
        if (this.recovery.quiet) return 'unavailable';
        // Trust applies to an owner that was looked up, so a timeout offers another check instead.
        const offersTrust = endpointTrust && !account.timedOut;
        const description = account.timedOut
          ? 'Checking which OS user owns the listening process timed out, which can happen on a busy computer.'
          : account.kind === 'different-user'
            ? 'The listening process belongs to another OS user.'
            : 'Varro could not verify which OS user owns the listening process.';
        const trustScope =
          account.kind === 'different-user'
            ? 'any server at this address that runs as the same OS user'
            : 'any server at this address whose owner Varro cannot verify, which can include other users';
        const answer = await vscode.window.showWarningMessage(
          `Connect to OpenCode at ${url}? ${description} Connecting can expose that server's sessions and execute tools under its account. Supplied credentials alone do not prove the server enforces authentication.`,
          {
            modal: true,
            ...(offersTrust && {
              detail: `"Always connect in this workspace" also accepts ${trustScope}. Undo it with "Varro: Forget Trusted Servers".`,
            }),
          },
          ...(this.processManager.isAutomaticPort &&
          !this.registeredEndpoint &&
          this._status.state !== 'running'
            ? ['Start my server on another port']
            : []),
          ...(account.timedOut ? ['Check again'] : []),
          'Connect anyway',
          ...(offersTrust ? ['Always connect in this workspace'] : [])
        );
        if (answer === 'Start my server on another port')
          throw new SeparateAutomaticServerRequested();
        // Startup repeats an attempt that ends with an inspection timeout.
        if (answer === 'Check again')
          throw new ProcessInspectionTimeoutError(
            `Checking which OS user owns the OpenCode server at ${url} timed out`
          );
        if (answer === 'Always connect in this workspace') return 'trust';
        return answer === 'Connect anyway' ? 'connect' : 'cancel';
      },
      async () => {
        const url = this.url;
        const generation = this.disposeGeneration;
        const managed = await this.processManager.verifyManagedServerAdmission();
        if (
          managed &&
          this.url === url &&
          this.disposeGeneration === generation &&
          !this.isDisposing
        )
          this.registeredEndpoint = true;
        return managed;
      },
      (url, account) => endpointTrust?.has(url, account) ?? false,
      (url, account) => {
        // Neither the write nor its notification may hold up the approved connection.
        endpointTrust?.remember(url, account).catch((error: unknown) => {
          const message = `Varro could not save this server as trusted and may ask again: ${error instanceof Error ? error.message : String(error)}`;
          logger.warn(message);
          void vscode.window.showWarningMessage(message);
        });
      }
    );
    this.connectionMonitor = new ServerConnectionMonitor({
      getUrl: () => this.url,
      getManagedIdentity: () => this.processManager.connectionIdentity,
      getAccount: () => this.admission.confirmedAccount,
      isProcessAlive,
      inspectAccount: () => inspectLocalServerAccount(this.processManager.port),
      verifyManagedConnection: () => this.processManager.verifyManagedServerConnection(true),
      reportDiagnostic: (message) => logger.warn(message),
    });
    this.transport = new OpenCodeTransport({
      authorizeConnection: async (reconnect) => {
        const url = this.url;
        const generation = this.disposeGeneration;
        if (
          !reconnect &&
          this._status.state === 'running' &&
          !this.processManager.hasCredentialVerifiedConnection &&
          this.connectionMonitor.canReuse()
        ) {
          // A short adapter ticket, not another OS inspection. The confirmed
          // connection remains monitored independently of request frequency.
          return { expiresAt: Date.now() + 1000 };
        }
        if (reconnect) this.connectionMonitor.invalidate();
        const force = this.connectionMonitor.requiresVerification;
        const monitorGeneration = this.connectionMonitor.generation;
        try {
          // Both independent checks must succeed before transport use. Serial
          // Windows inspections can expire the other's one-second cache.
          await Promise.all([
            this.processManager.verifyManagedServerConnection(
              force || (reconnect && this._status.state === 'running')
            ),
            this.admission.verify(reconnect, force),
          ]);
          if (url !== this.url || generation !== this.disposeGeneration)
            throw new Error('OpenCode connection changed during verification');
          if (this._status.state === 'running' && !this.isDisposing)
            this.connectionMonitor.confirm(this.admission.confirmedAccount, monitorGeneration);
          return {
            expiresAt: Math.min(
              this.processManager.connectionVerificationExpiresAt,
              this.admission.verificationExpiresAt
            ),
          };
        } catch (error) {
          if (
            this._status.state === 'running' &&
            url === this.url &&
            generation === this.disposeGeneration &&
            !this.isDisposing &&
            !(error instanceof ProcessInspectionTimeoutError)
          ) {
            if (
              (error instanceof ServerNotListeningError ||
                error instanceof ManagedServerConnectionChangedError) &&
              this.followsManagedRegistration
            ) {
              // A failed credential check is not evidence that the server process stopped.
              this.recoverLostRegisteredServer(
                error.message,
                this.processManager.hasCredentialVerifiedConnection &&
                  !(error instanceof ServerNotListeningError)
                  ? this.processManager.port
                  : undefined
              );
            } else {
              this.stopEventStream();
              this.setStatus({
                state: 'error',
                message: error instanceof Error ? error.message : String(error),
              });
              this.recovery.healLostConnection(this.managedConnection);
            }
          }
          throw error;
        }
      },
      getUrl: () => this.url,
      getWorkspaceCwd: () => this.processManager.getWorkspaceCwd(),
      canAliasWorkspacePaths: () => !this.isAttachOnly,
      isWorkspaceFolder: (directory) =>
        vscode.workspace.workspaceFolders?.some((folder) => folder.uri.fsPath === directory) ??
        false,
      readSymlinkedDirectories: (apiVersion) => readSymlinkedSessionDirectories(apiVersion),
      getStatus: () => this._status,
      // A restart publishes the new server before it finishes. Its stream must connect then,
      // and a refused restart must not cancel the reconnect of the server it left running.
      isDisposing: () => this.isDisposing && !this.isRunningDuringRestart,
      updateEventStreamState: (eventStream) => this.updateEventStreamState(eventStream),
      emitEvent: (event) => this.handleServerEvent(event),
      resolveBackgroundJudgeModel: (sessionModel, directory) =>
        this.backgroundJudgeModel
          ? this.backgroundJudgeModel(sessionModel, directory)
          : Promise.resolve(sessionModel),
      getAuthorization: () =>
        this.savedServerAuthorization?.url === this.url
          ? this.savedServerAuthorization.value
          : this.processManager.serverAuthorization,
      refreshAuthorization: () => this.processManager.discoverServerCredentials(),
      openExternal: async (value) => {
        const url = new URL(value);
        if (url.protocol !== 'http:' && url.protocol !== 'https:')
          throw new Error('Unsupported OpenCode authentication URL');
        return vscode.env.openExternal(vscode.Uri.parse(url.href));
      },
    });

    const connection = {
      getStatus: () => this._status,
      getConnectionEpoch: () => this.connectionEpoch,
      setStatus: (next: ServerStatus) => this.setStatus(next),
    };
    this.recovery = new ServerRecovery(this.lifecycle, this.processManager, this.transport, {
      ...connection,
      terminalUpgradePending: () => this.pendingTerminalCliUpgrades > 0,
      terminalUpgradePreparing: () => !!this.terminalCliUpgradePreparationOperation,
      startOperation: (preserve) => this.startOperation(preserve),
      performRestart: (options) => this.performRestart(options),
    });
    this.launch = new ServerLaunch(this.lifecycle, this.processManager, this.recovery, {
      ...connection,
      healthError: () => this.transport.healthError,
      getWorkspaceCwd: () => this.getWorkspaceCwd(),
      getCancellationError: (signal) => this.getCancellationError(signal),
      throwIfStartCancelled: (generation, signal) => this.throwIfStartCancelled(generation, signal),
      buildMissingCliError: () => this.buildMissingCliError(),
      measureStartup: (phase, operation) => this.measureStartup(phase, operation),
      launchManagedServer: (generation, preserve, signal) =>
        this.launchManagedServer(generation, preserve, signal),
      readHealthInfo: (signal) => this.readHealthInfo(signal),
      admitManagedServer: (signal) => this.admitManagedServer(signal),
      beginRunningEventStream: () => this.beginRunningEventStream(),
      stopEventStream: () => this.stopEventStream(),
    });
  }

  private handleServerEvent(event: unknown) {
    const parsed = parseServerEvent(event);
    this.emit('event', event);
    if (parsed?.type !== 'session.status') return;
    const status = (parsed.properties as { status?: unknown } | undefined)?.status;
    if (status && typeof status === 'object' && (status as { type?: unknown }).type === 'idle') {
      this.requestMaintenanceCheck(this.runtimeAskRecoveryPending);
    }
  }

  get status(): ServerStatus {
    return this._status;
  }

  /** Lets the background process judge reuse the auto-approve reviewer model. */
  setBackgroundJudgeModelResolver(resolver: BackgroundJudgeModelResolver | undefined): void {
    this.backgroundJudgeModel = resolver;
  }

  /** Lets a Stop end when another Varro app continues the chat. */
  setStopCheck(isStopped: (sessionID: string) => boolean): void {
    this.transport.setStopCheck(isStopped);
  }

  get apiVersion() {
    return this.transport.version;
  }

  get supportsEditorMcp() {
    return (
      this.transport.supportsEditorMcp && !this.isAttachOnly && this.serverOwnership !== 'unmanaged'
    );
  }

  /**
   * Identifies the current state of OpenCode's session list. A list loaded at the same revision is
   * still current. Undefined while changes could be missed.
   */
  get sessionListRevision(): number | undefined {
    return this._status.state === 'running' && this._status.eventStream === 'healthy'
      ? this.transport.sessionListRevision
      : undefined;
  }

  get connectionGeneration() {
    return this.connectionEpoch;
  }

  editorDirectory(directory: string) {
    return this.transport
      .editorDirectory(directory)
      .replace(/^[a-z]:[\\/]/, (drive) => drive.toUpperCase());
  }

  /** The workspace spelling of a directory read from OpenCode's own storage. */
  workspaceDirectory(directory: string) {
    return this.transport.workspaceDirectory(directory);
  }

  /** Other spellings of a directory that sessions were saved under. */
  savedDirectories(directory: string) {
    return this.transport.savedDirectories(directory);
  }

  /** Matches sessions in loaded v2 locations to their workspace before a pending snapshot. */
  learnLoadedDirectories(signal?: AbortSignal) {
    return this.transport.learnLoadedDirectories(signal);
  }

  get url(): string {
    return this.processManager.url;
  }

  /** PID of the connected server, from its health response or Varro's launch record. */
  get connectedProcessId(): number | null {
    return this.transport.serverPid ?? this.processManager.managedProcessId;
  }

  private get startAttemptId(): number {
    return this.lifecycle.startAttemptId;
  }

  private set startAttemptId(value: number) {
    this.lifecycle.startAttemptId = value;
  }

  private get disposeGeneration(): number {
    return this.lifecycle.disposeGeneration;
  }

  private set disposeGeneration(value: number) {
    this.lifecycle.disposeGeneration = value;
  }

  private get isDisposing(): boolean {
    return this.lifecycle.isDisposing;
  }

  private get isRunningDuringRestart(): boolean {
    return this.lifecycle.phase === 'restarting' && this._status.state === 'running';
  }

  private get process(): ChildProcess | null {
    return this.processManager.process;
  }

  private set process(value: ChildProcess | null) {
    this.processManager.process = value;
  }

  private get managedProcess(): boolean {
    return this.processManager.managedProcess;
  }

  private set managedProcess(value: boolean) {
    this.processManager.managedProcess = value;
  }

  private setStatus(s: ServerStatus) {
    if (this.recovery.deferStatus(s)) return;
    const previousStatus = this._status;
    const nextStatus = normalizeRunningStatus(s, this._status);
    if (previousStatus.state !== nextStatus.state) {
      diagnosticTimeline.record({ event: 'server-state', state: nextStatus.state });
    }
    this._status = nextStatus;
    if (nextStatus.state !== 'running') this.connectionMonitor.reset();
    if (nextStatus.state === 'running') {
      this.recovery.connected();
      if (previousStatus.state !== 'running') {
        this.connectionEpoch += 1;
        this.connectedPid = this.processManager.connectionIdentity?.pid;
      }
      if (previousStatus.state !== 'running')
        this.managedConnection =
          !this.externalEndpoint && (this.registeredEndpoint || this.process !== null);
      this.startMaintenanceLoop();
    } else if (previousStatus.state === 'running') {
      this.stopMaintenanceLoop();
    }
    this.emit('status', nextStatus);
  }

  private setRunningStatus(url = this.url, eventStream?: 'healthy' | 'degraded') {
    const status: Extract<ServerStatus, { state: 'running' }> = {
      state: 'running',
      url,
      apiVersion: this.apiVersion,
    };
    if (eventStream) status.eventStream = eventStream;
    this.setStatus(status);
  }

  private updateEventStreamState(eventStream: 'healthy' | 'degraded') {
    if (this._status.state !== 'running') return;
    if (eventStream === 'degraded') {
      this.requestAdoptedServerRecovery();
      this.recoverExitedRegisteredServer();
    }
    if (this._status.state !== 'running' || this._status.eventStream === eventStream) return;
    this.setRunningStatus(this._status.url, eventStream);
  }

  /** Varro registrations are followed across restarts; external endpoints are never relaunched implicitly. */
  private get followsManagedRegistration(): boolean {
    return (
      !this.externalEndpoint &&
      !this.admission.isExternal &&
      // Handing lifecycle ownership to another window clears this window's identity, not
      // the fact that it uses a Varro server and must follow that window's replacement.
      (this.managedConnection || this.processManager.connectionIdentity !== undefined)
    );
  }

  /**
   * Windows that do not own the server get no exit event. An exited registered
   * PID is checked with one signal-0 probe, without OS inspection commands.
   */
  private recoverExitedRegisteredServer() {
    if (this.process || this.managedProcess || !this.followsManagedRegistration) return;
    // Background ownership checks can drop the identity of a server that just stopped. Another
    // program can then take its port, so the process this window connected to decides.
    const pid = this.processManager.connectionIdentity?.pid ?? this.connectedPid;
    if (!pid || isProcessAlive(pid)) return;
    this.recoverLostRegisteredServer(`Registered OpenCode server PID ${pid} exited`);
  }

  /**
   * A closed or replaced registered listener is a restart, not a new server
   * that needs consent. Startup rereads the registration under the launch claim,
   * so followers reattach to the owner's replacement instead of prompting.
   */
  private recoverLostRegisteredServer(reason: string, unverifiedPort?: number) {
    logger.warn(`${reason}; reconnecting through the Varro server registration`);
    // Cancels any consent prompt an in-flight admission could still reach.
    this.admission.reset();
    this.stopEventStream();
    this.recovery.handleRuntimeProcessExit(
      { code: null, signal: null },
      this.startAttemptId,
      this.disposeGeneration,
      Promise.resolve(),
      this.managedProcess ? 0 : OpenCodeServer.FOLLOWER_RECOVERY_DELAY_MS
    );

    if (unverifiedPort !== undefined)
      this.recovery.requireVerifiedStop({
        reason: `OpenCode on port ${unverifiedPort} no longer accepts the saved credentials`,
        isStopped: () => isLoopbackPortRefusing(unverifiedPort),
        checkedAt: 0,
      });
  }

  private requestAdoptedServerRecovery() {
    if (this.adoptedServerRecoveryOperation || !this.processManager.isAdoptedManagedServer) return;
    const startAttemptId = this.startAttemptId;
    const disposeGeneration = this.disposeGeneration;
    const operation = this.recoverDegradedAdoptedServer(startAttemptId, disposeGeneration);
    this.adoptedServerRecoveryOperation = operation;
    const finish = () => {
      if (this.adoptedServerRecoveryOperation === operation) {
        this.adoptedServerRecoveryOperation = null;
      }
    };
    void operation.then(finish, (err: unknown) => {
      logger.warn(
        `Failed to recover degraded adopted OpenCode server: ${err instanceof Error ? err.message : String(err)}`
      );
      finish();
    });
  }

  private async recoverDegradedAdoptedServer(startAttemptId: number, disposeGeneration: number) {
    const serverStillAlive = await this.processManager.revalidateAdoptedManagedServer();
    if (!this.lifecycle.isCurrentStartAttempt(startAttemptId, disposeGeneration)) return;
    if (this._status.state !== 'running') return;
    if (serverStillAlive) return;

    logger.warn('Adopted OpenCode server became unavailable; scheduling managed recovery');
    this.stopEventStream();
    this.recovery.handleRuntimeProcessExit(
      { code: null, signal: null },
      startAttemptId,
      disposeGeneration,
      Promise.resolve()
    );
  }

  private async waitForAdoptedServerRecovery() {
    try {
      await this.adoptedServerRecoveryOperation;
    } catch {
      // Recovery reports its own failure and lifecycle operations can continue safely.
    }
  }

  private startExistingServerPreparation(disposeGeneration: number, signal: AbortSignal) {
    if (this.isAttachOnly && !this.processManager.hasCredentialVerifiedConnection) return;
    if (this.existingServerPreparationOperation) return;
    const operation = (async () => {
      try {
        if (this.processManager.hasOwnershipLeaseCandidate) {
          try {
            await this.processManager.recoverManagedServerOwnership();
          } catch (err) {
            // Preparation below rereads and verifies the retained registration
            // once. A transient inspection failure must not require an editor reload.
            logger.warn(
              `Existing OpenCode ownership recovery failed; retrying with fresh registration: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }
        if (signal.aborted || disposeGeneration !== this.disposeGeneration) return;
        await this.processManager.prepareForHealthyExistingServer(signal);
        if (signal.aborted || disposeGeneration !== this.disposeGeneration) return;
        this.requestMaintenanceCheck();
      } catch (err) {
        logger.warn(
          `Failed to prepare existing OpenCode server ownership: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    })();
    this.existingServerPreparationOperation = operation;
    void operation.finally(() => {
      if (this.existingServerPreparationOperation === operation) {
        this.existingServerPreparationOperation = null;
      }
    });
  }

  private setStartPromise(factory: (signal: AbortSignal) => Promise<string>): Promise<string> {
    return this.lifecycle.setStartPromise(factory);
  }

  /** Implicit starts respect a refused connection. `askAgain` marks a start the user asked for. */
  start(options: { askAgain?: boolean } = {}): Promise<string> {
    if (!this.restartReadyToStart && this.pendingTerminalCliUpgrades > 0) {
      return Promise.reject(
        new Error('OpenCode is being updated in a terminal; restart the server after it finishes')
      );
    }
    if (options.askAgain) this.admission.allowPrompt();
    // A recovery that already runs answers its callers itself, including with a new prompt.
    else if (this.admission.isDeclined && !this.recovery.pending)
      return Promise.reject(new ConnectionDeclinedError());
    if (!this.restartReadyToStart) return this.recovery.start();
    return this.startOperation(false);
  }

  private async recoverServerAuthentication(signal: AbortSignal) {
    const url = this.url;
    const secrets = this.secrets;
    if (!secrets) return { healthy: false };
    const key = `varro.opencode.serverCredentials:${url}`;
    const checkCurrent = () => {
      signal.throwIfAborted();
      if (this.url !== url)
        throw new Error('OpenCode server address changed during authentication');
    };
    const stored = await withStartupDeadline(
      () => secrets.get(key),
      STARTUP_CREDENTIAL_TIMEOUT_MS,
      'Server credential lookup',
      signal
    );
    checkCurrent();
    let username = 'opencode';
    if (stored) {
      try {
        const credentials: unknown = JSON.parse(stored);
        if (
          credentials &&
          typeof credentials === 'object' &&
          'username' in credentials &&
          typeof credentials.username === 'string' &&
          'password' in credentials &&
          typeof credentials.password === 'string' &&
          credentials.password
        ) {
          username = credentials.username;
          this.savedServerAuthorization = {
            url,
            value: basicAuthorization(credentials.password, username),
          };
        }
      } catch {
        logger.warn('Could not parse saved OpenCode server credentials');
      }
      if (this.savedServerAuthorization?.url === url) {
        logger.info('Using OpenCode server credentials from VS Code secret storage; password=*');
        const health = await this.transport.readHealthInfo(signal);
        checkCurrent();
        if (health.healthy || !this.transport.healthError?.includes('authentication'))
          return health;
      }
    }

    const enteredUsername = await vscode.window.showInputBox({
      title: 'Connect to OpenCode server',
      prompt: `Authentication required for ${url}. Enter the server username.`,
      value: username,
      ignoreFocusOut: true,
      validateInput: (value) =>
        !value.trim()
          ? 'Enter a username'
          : value.includes(':')
            ? 'Username cannot contain :'
            : null,
    });
    checkCurrent();
    if (enteredUsername === undefined) return { healthy: false };
    const password = await vscode.window.showInputBox({
      title: 'Connect to OpenCode server',
      prompt: `Enter the password for ${url}. Verified credentials are saved in VS Code secret storage.`,
      password: true,
      ignoreFocusOut: true,
      validateInput: (value) => (value ? null : 'Enter a password'),
    });
    checkCurrent();
    if (!password) return { healthy: false };
    this.savedServerAuthorization = {
      url,
      value: basicAuthorization(password, enteredUsername),
    };
    const health = await this.transport.readHealthInfo(signal);
    checkCurrent();
    if (health.healthy) {
      void withStartupDeadline(
        () => secrets.store(key, JSON.stringify({ username: enteredUsername, password })),
        STARTUP_CREDENTIAL_TIMEOUT_MS,
        'Server credential persistence'
      ).catch(() =>
        logger.warn('Could not persist verified OpenCode credentials in secret storage')
      );
    } else {
      this.savedServerAuthorization = undefined;
    }
    return health;
  }

  private startOperation(preserveRetryCount: boolean): Promise<string> {
    return this.setStartPromise(async (signal) => {
      this.startupOperationId = diagnosticTimeline.nextId('startup');
      try {
        this.launch.clearRestartTimer();
        const disposeGeneration = this.lifecycle.beginStart();
        this.throwIfStartCancelled(disposeGeneration, signal);
        if (!preserveRetryCount) {
          this.recovery.resetRetries();
        }
        if (this.processManager.isSimulatingMissingCli) {
          this.stopEventStream();
          this.launch.cancelPollHealth();
          const { message, detail } = this.buildMissingCliError();
          this.setStatus({ state: 'error', message, detail });
          throw new Error(message);
        }

        if (
          this.process &&
          this._status.state !== 'running' &&
          !this.processManager.hasConfirmedManagedProcess
        ) {
          await this.processManager.stopServerForRestart();
          this.throwIfStartCancelled(disposeGeneration, signal);
        }
        if (this.secrets) {
          try {
            await this.processManager.recoverLegacyConnectionCredentials(this.secrets, signal);
          } catch (error) {
            signal?.throwIfAborted();
            logger.warn(
              `Could not recover legacy OpenCode connection credentials: ${error instanceof Error ? error.message : String(error)}`
            );
          }
        }
        this.throwIfStartCancelled(disposeGeneration, signal);
        // A recovering follower must wait for the owner's replacement lease and
        // credentials, not probe the listener halfway through their publication.
        if (this.followsManagedRegistration && this.processManager.isAutoStartEnabled) {
          this.setStatus({ state: 'starting' });
          return await this.launchManagedServer(
            disposeGeneration,
            preserveRetryCount,
            signal,
            preserveRetryCount
          );
        }
        let registered = await this.measureStartup('registration', () =>
          this.processManager.refreshStartupRegistration(signal)
        );
        this.registeredEndpoint = registered;
        if (registered) await this.restoreRegistrationCredentials(signal);
        this.throwIfStartCancelled(disposeGeneration, signal);
        const probeExistingEndpoint =
          registered ||
          !this.processManager.isAutomaticPort ||
          (this.legacyDefaultEndpoint && !this.processManager.hasHistoricalRegistration) ||
          !this.processManager.isAutoStartEnabled;
        let health = probeExistingEndpoint
          ? await this.measureStartup('health', () => this.readHealthInfo(signal))
          : { healthy: false };
        this.throwIfStartCancelled(disposeGeneration, signal);
        if (
          !health.healthy &&
          probeExistingEndpoint &&
          this.transport.healthError?.includes('authentication')
        ) {
          // A previous editor can publish its lease after our first read. Recover
          // verified credentials and classification before asking for a password.
          registered = await this.measureStartup('registration', () =>
            this.processManager.refreshStartupRegistration(signal)
          );
          this.registeredEndpoint = registered;
          this.throwIfStartCancelled(disposeGeneration, signal);
          if (registered) {
            this.savedServerAuthorization = undefined;
            await this.restoreRegistrationCredentials(signal);
            this.throwIfStartCancelled(disposeGeneration, signal);
            health = await this.measureStartup('health', () => this.readHealthInfo(signal));
            this.throwIfStartCancelled(disposeGeneration, signal);
          }
        }
        if (
          !health.healthy &&
          probeExistingEndpoint &&
          this.transport.healthError?.includes('authentication') &&
          this.secrets &&
          !this.recovery.quiet
        ) {
          health = await this.recoverServerAuthentication(signal);
          this.throwIfStartCancelled(disposeGeneration, signal);
          if (!health.healthy) {
            const message =
              this.transport.healthError ?? 'Could not verify OpenCode server credentials.';
            this.setStatus({ state: 'error', message });
            throw new Error(message);
          }
        }
        if (
          probeExistingEndpoint &&
          this.transport.healthError?.startsWith('Unsupported OpenCode')
        ) {
          const message = this.transport.healthError;
          this.setStatus({ state: 'error', message });
          throw new Error(message);
        }
        if (
          probeExistingEndpoint &&
          !health.healthy &&
          this.transport.healthError?.includes('authentication')
        ) {
          const message = this.transport.healthError;
          this.setStatus({ state: 'error', message });
          throw new Error(message);
        }
        if (health.healthy && (await this.admitExistingEndpoint())) {
          this.throwIfStartCancelled(disposeGeneration, signal);
          this.preserveExistingProcess = true;
          this.externalEndpoint = !this.registeredEndpoint;
          if (isSupportedOpenCodeVersion(health.version)) {
            logger.info(`Found existing OpenCode server at ${this.url}`);
            const restored = await this.restoreManagedRuntimeConfigAtStartup(
              disposeGeneration,
              signal
            );
            if (restored) return restored;
            this.beginRunningEventStream();
            this.startExistingServerPreparation(disposeGeneration, signal);
            return this.url;
          }

          if (this.preserveExistingProcess || this.admission.isExternal)
            throw new Error(
              'The existing OpenCode server is unsupported and was left running. Update it explicitly when its sessions have finished.'
            );
          await this.replaceIncompatibleServer(health.version, disposeGeneration, signal);
          this.throwIfStartCancelled(disposeGeneration, signal);
        }

        if (registered)
          throw this.unusableRegistrationError(
            health,
            'The registered OpenCode process is still running but unavailable; it was left untouched.'
          );

        if (!this.processManager.isAutoStartEnabled) {
          this.setStatus({
            state: 'error',
            message: this.recovery.autoStartDisabledMessage,
          });
          throw new Error(this.recovery.autoStartDisabledMessage);
        }

        this.setStatus({ state: 'starting' });

        if (this.managedProcess || this.process) {
          await this.processManager.stopServerForRestart();
          this.throwIfStartCancelled(disposeGeneration, signal);
        }

        this.throwIfStartCancelled(disposeGeneration, signal);
        return await this.launchManagedServer(
          disposeGeneration,
          preserveRetryCount,
          signal,
          preserveRetryCount
        );
      } catch (error) {
        if (!signal.aborted && !this.isDisposing && !this.recovery.hasReportedError) {
          this.setStatus({
            state: 'error',
            message: error instanceof Error ? error.message : String(error),
          });
        }
        throw error;
      }
    });
  }

  private async launchManagedServer(
    disposeGeneration: number,
    preserveRetryCount: boolean,
    signal: AbortSignal,
    chargeLaunch = false
  ): Promise<string> {
    this.throwIfStartCancelled(disposeGeneration, signal);
    const release = await this.measureStartup('claim', () =>
      this.processManager.acquireManagedServerLaunchClaim(signal, () => {
        logger.info('Waiting for another Varro window to start OpenCode');
        this.setStatus({ state: 'starting', waitingForWindow: true });
      })
    );
    try {
      if (this._status.state === 'starting' && this._status.waitingForWindow)
        this.setStatus({ state: 'starting' });
      // Another window may have published a server while this window waited.
      const registered = await this.processManager.refreshStartupRegistration(signal);
      this.registeredEndpoint = registered;
      if (registered) await this.restoreRegistrationCredentials(signal);
      this.throwIfStartCancelled(disposeGeneration, signal);
      if (registered) {
        const health = await this.measureStartup('health', () => this.readHealthInfo(signal));
        this.throwIfStartCancelled(disposeGeneration, signal);
        if (!health.healthy || !isSupportedOpenCodeVersion(health.version))
          throw this.unusableRegistrationError(
            health,
            'The registered OpenCode process could not be reused and was left untouched'
          );
        await release();
        await this.admission.admit();
        this.throwIfStartCancelled(disposeGeneration, signal);
        this.preserveExistingProcess = true;
        this.externalEndpoint = false;
        await release();
        const restored = await this.restoreManagedRuntimeConfigAtStartup(disposeGeneration, signal);
        if (restored) return restored;
        this.beginRunningEventStream();
        this.startExistingServerPreparation(disposeGeneration, signal);
        return this.url;
      }
      // Recheck registration under the launch claim before any CLI update. A
      // window that lost the startup race must reuse the winner without updating it.
      if (!this.recovery.attachOnly) await this.recovery.resolveUncertainStop();
      this.throwIfStartCancelled(disposeGeneration, signal);
      const mayLaunch = !this.recovery.launchRefusal();
      if (mayLaunch)
        await this.measureStartup('cli', () =>
          this.ensureCompatibleCliForLaunch(undefined, disposeGeneration, signal)
        );
      this.throwIfStartCancelled(disposeGeneration, signal);
      const sharedServer = this.processManager.discoverSharedServer();
      if (sharedServer && (await sharedServer)) {
        this.throwIfStartCancelled(disposeGeneration, signal);
        const managedRegistration =
          await this.processManager.refreshDiscoveredServerRegistration(signal);
        this.registeredEndpoint = managedRegistration;
        if (managedRegistration) await this.restoreRegistrationCredentials(signal);
        this.throwIfStartCancelled(disposeGeneration, signal);
        const health = await this.measureStartup('health', () => this.readHealthInfo(signal));
        this.throwIfStartCancelled(disposeGeneration, signal);
        if (!health.healthy || !isSupportedOpenCodeVersion(health.version)) {
          throw this.unusableRegistrationError(
            health,
            'The registered OpenCode service is unavailable or unsupported'
          );
        }
        logger.info(`Found shared OpenCode service at ${this.url}`);
        await release();
        await this.admission.admit();
        this.throwIfStartCancelled(disposeGeneration, signal);
        this.preserveExistingProcess = true;
        this.externalEndpoint = !this.registeredEndpoint;
        await release();
        const restored = await this.restoreManagedRuntimeConfigAtStartup(disposeGeneration, signal);
        if (restored) return restored;
        this.beginRunningEventStream();
        this.startExistingServerPreparation(disposeGeneration, signal);
        return this.url;
      }
      // Attaching was still allowed. Settings can change while this window waited.
      const refusal =
        this.recovery.launchRefusal() ?? (mayLaunch ? null : new LaunchNotAllowedError());
      if (refusal) throw refusal;
      await this.processManager.settleUnresolvedLaunch();
      await this.recovery.admitLaunch(chargeLaunch);
      this.processManager.selectAutomaticPort();
      this.preserveExistingProcess = false;
      this.externalEndpoint = false;
      this.admission.reset();
      this.connectionMonitor.reset();
      await this.measureStartup('configuration', () => this.syncInjectedConfigFile());
      try {
        this.throwIfStartCancelled(disposeGeneration, signal);
      } catch (err) {
        await this.processManager.cleanupPreparedInjectedConfigFile();
        throw err;
      }
      try {
        await this.processManager.assertLaunchClaimHeld();
        this.throwIfStartCancelled(disposeGeneration, signal);
        // Nothing may be awaited between this check and the spawn.
        const lateRefusal = this.recovery.launchRefusal();
        if (lateRefusal) throw lateRefusal;
      } catch (err) {
        await this.processManager.cleanupPreparedInjectedConfigFile();
        throw err;
      }
      return await this.launch.launchPrepared(disposeGeneration, preserveRetryCount, signal);
    } finally {
      await release();
    }
  }

  private async hasMissingRuntimeAskAgent(signal?: AbortSignal): Promise<boolean> {
    if (
      this.isAttachOnly ||
      !(await this.processManager.needsRuntimeConfigRecovery()) ||
      !(await this.processManager.shouldRestoreRuntimeAskAgent())
    ) {
      signal?.throwIfAborted();
      this.runtimeAskRecoveryPending = false;
      return false;
    }
    signal?.throwIfAborted();
    const agents = await this.transport.request(
      'GET',
      '/agent',
      undefined,
      signal ? { signal } : undefined
    );
    signal?.throwIfAborted();
    if (
      !Array.isArray(agents) ||
      agents.some((value) => {
        const name = asRecord(value)?.name;
        return typeof name !== 'string' || !name.trim();
      })
    )
      throw new Error('OpenCode returned an invalid agent catalog');
    this.runtimeAskRecoveryPending = !agents.some((value) => {
      const name = asRecord(value)?.name;
      return typeof name === 'string' && name.toLowerCase() === 'ask';
    });
    return this.runtimeAskRecoveryPending;
  }

  private async restoreManagedRuntimeConfigAtStartup(
    disposeGeneration: number,
    signal: AbortSignal
  ): Promise<string | undefined> {
    // A service replacement or temp cleanup can remove our runtime config.
    // Restore the runtime before publishing running state and routing catalogs.
    // Ordinary reuse keeps the background ownership-preparation fast path.
    // Repair stops and relaunches the server, which an attach-only start must not do.
    if (this.isAttachOnly || this.recovery.launchRefusal()) return;
    try {
      const candidate = await withStartupDeadline(
        () => this.processManager.hasRuntimeConfigRecoveryCandidate(),
        2000,
        'OpenCode runtime config inspection',
        signal
      );
      this.throwIfStartCancelled(disposeGeneration, signal);
      if (!candidate) return;
      this.startExistingServerPreparation(disposeGeneration, signal);
      await this.existingServerPreparationOperation;
      this.throwIfStartCancelled(disposeGeneration, signal);
      const missingAsk = await withStartupDeadline(
        (recoverySignal) => this.hasMissingRuntimeAskAgent(recoverySignal),
        2000,
        'OpenCode Ask agent preparation',
        signal
      );
      if (!missingAsk) return;
    } catch (error) {
      this.throwIfStartCancelled(disposeGeneration, signal);
      logger.warn(
        `Deferring optional OpenCode runtime config recovery: ${error instanceof Error ? error.message : String(error)}`
      );
      return;
    }
    this.throwIfStartCancelled(disposeGeneration, signal);
    if ((await this.readRestartBlockers()).totalSessionCount > 0) return;
    this.throwIfStartCancelled(disposeGeneration, signal);
    const release = await this.processManager.acquireManagedServerRestartOwnership();
    try {
      this.throwIfStartCancelled(disposeGeneration, signal);
      // The claim protects ownership, not work submitted by other clients.
      if ((await this.readRestartBlockers()).totalSessionCount > 0) return;
      this.throwIfStartCancelled(disposeGeneration, signal);
      // Do not stop a healthy server that the current settings would not start again.
      if (this.recovery.launchRefusal()) return;
      logger.info('Restoring Varro runtime Ask agent on the managed OpenCode server');
      await this.stopServerForRestart(true);
    } finally {
      await release();
    }
    this.throwIfStartCancelled(disposeGeneration, signal);
    return this.launchManagedServer(disposeGeneration, false, signal);
  }

  private unusableRegistrationError(health: { healthy: boolean }, message: string): Error {
    const reason = this.transport.healthError;
    // A busy or starting process can become healthy. Versions and credentials do not.
    if (health.healthy || (reason && /authentication|^Unsupported OpenCode/i.test(reason)))
      return new Error(reason ? `${message}: ${reason}` : message);
    return new ServerUnresponsiveError(
      'OpenCode is running but does not answer. It was left untouched because it can still have work in progress.'
    );
  }

  async request(
    method: string,
    path: string,
    body?: unknown,
    options?: OpenCodeRequestOptions
  ): Promise<unknown> {
    if (this.isTerminalCliUpgradeActive()) {
      throw new Error('OpenCode server is not accepting requests while the CLI is being updated');
    }
    const restartPromise = this.lifecycle.getRestartPromise<string>();
    if (restartPromise) {
      await restartPromise;
      // The replacement can stop while the restart finishes. Wait for its recovery too.
      if (this._status.state !== 'running') await this.recovery.pending;
    }
    if (
      this.isTerminalCliUpgradeActive() ||
      this.lifecycle.phase === 'disposing' ||
      this.lifecycle.phase === 'restarting'
    ) {
      throw new Error('OpenCode server is not accepting requests while stopping');
    }
    if (method === 'GET' && new URL(path, 'http://localhost').pathname === '/agent') {
      // Catalog reads must observe a completed runtime repair, not a fake agent
      // which the server would reject when selected.
      options?.signal?.throwIfAborted();
      await this.reconcileManagedAskAgent();
      options?.signal?.throwIfAborted();
    }
    if (
      method === 'POST' &&
      /^\/session\/[^/]+\/(?:prompt_async|prompt|message|command|resume-steering)$/.test(
        new URL(path, 'http://localhost').pathname
      )
    ) {
      options?.signal?.throwIfAborted();
      // Do not leave the first send after editor reload waiting for the
      // five-minute maintenance interval to protect an owned idle backend.
      try {
        await this.reconcileManagedAskAgent();
      } catch (err) {
        logger.warn(
          `OpenCode Ask agent preflight failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      try {
        await this.reconcileManagedStreamTimeout();
      } catch (err) {
        logger.warn(
          `OpenCode stream timeout preflight failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      options?.signal?.throwIfAborted();
      if (
        this.isDisposing ||
        this.isTerminalCliUpgradeActive() ||
        this.lifecycle.getRestartPromise<string>()
      )
        throw new Error('OpenCode server is not accepting requests while stopping');
    }
    if (method === 'POST' && new URL(path, 'http://localhost').pathname === '/global/dispose') {
      options?.signal?.throwIfAborted();
      await this.processManager.reconcileInjectedWebSearch();
      options?.signal?.throwIfAborted();
    }
    return this.transport.request(method, path, body, options);
  }

  async rescopeEventStream(directory?: string): Promise<OpenCodeRescopeResult> {
    const result = await this.transport.rescopeEventStream(directory);
    return this._status.state === 'running' ? result : { state: 'inactive', directory };
  }

  async readServerInfo(options?: {
    includeActiveAgentCount?: boolean;
  }): Promise<OpenCodeServerInfo> {
    // About/diagnostics must not report a verified lease as unmanaged while its
    // asynchronous ownership observation or handoff is still being prepared.
    if (this.existingServerPreparationOperation) await this.existingServerPreparationOperation;
    let cliVersion: string | null = null;
    let cliVersionError: string | null = null;
    let activeAgentCount: number | null = null;
    let activeAgentError: string | null = null;

    try {
      // Local version inspection does not grant lifecycle rights to the connected server.
      cliVersion = await this.readInstalledCliVersion();
    } catch (err) {
      cliVersionError = err instanceof Error ? err.message : String(err);
    }
    // Status-bar and ownership reads do not need activity. Enumerating historical
    // directories for it can boot unrelated V2 locations while chat is starting.
    if (this._status.state === 'running' && options?.includeActiveAgentCount !== false) {
      try {
        activeAgentCount = await this.readActiveAgentCount();
      } catch (err) {
        activeAgentError = err instanceof Error ? err.message : String(err);
      }
    }

    const install = this.processManager.getInstallInfo();
    const health = await this.readHealthInfo();
    const connectionUrl = this.url;
    const serverPid = this.transport.serverPid ?? this.processManager.managedProcessId;
    let processId = health.healthy && this._status.state === 'running' ? serverPid : null;
    let connections: ServerConnectionInfo = {
      startedAt: null,
      vscodeClients: null,
      otherClients: null,
    };
    if (health.healthy && this._status.state === 'running') {
      connections = await readLocalServerConnectionInfo(this.processManager.port, serverPid);
    }
    let cliInstalledAt: number | null = null;
    if (install.found) {
      try {
        // stat follows CLI symlinks. Modification times can be package build dates,
        // so only use the local file creation time as an installation estimate.
        const { birthtimeMs } = await stat(install.resolvedCommand);
        if (Number.isFinite(birthtimeMs) && birthtimeMs > 0) cliInstalledAt = birthtimeMs;
      } catch {
        // Installation dates are best-effort when the CLI is missing or inaccessible.
      }
    }
    if (
      this.url !== connectionUrl ||
      this._status.state !== 'running' ||
      (this.transport.serverPid ?? this.processManager.managedProcessId) !== serverPid
    ) {
      connections = { startedAt: null, vscodeClients: null, otherClients: null };
      processId = null;
    }

    return {
      status: this._status,
      url: this.url,
      port: this.processManager.port,
      command: this.resolveCommand(),
      installMethod: install.installMethod,
      resolvedCommand: install.resolvedCommand,
      searchedPaths: install.searchedPaths,
      autoStart: this.processManager.isAutoStartEnabled,
      managedProcess: this.managedProcess,
      ownership: this.processManager.serverOwnership,
      processId,
      cliVersion,
      cliVersionError,
      cliInstalledAt,
      connections,
      activeAgentCount,
      activeAgentError,
      health,
      workspaceCwd: this.getWorkspaceCwd(),
    };
  }

  private async readActiveAgentCount() {
    const sessions = await this.request('GET', '/experimental/session?limit=100', undefined, {
      unscoped: true,
    });
    if (!Array.isArray(sessions)) {
      throw new Error('OpenCode returned an invalid global session list');
    }

    const directories = new Set<string>();
    for (const value of sessions) {
      if (!value || typeof value !== 'object') continue;
      const directory = (value as Record<string, unknown>).directory;
      if (typeof directory === 'string' && directory.trim()) directories.add(directory);
    }
    const workspaceCwd = this.getWorkspaceCwd();
    if (workspaceCwd) directories.add(workspaceCwd);

    const activeAgentIDs = new Set<string>();
    const values = [...directories];
    let missingDirectoryError: Error | null = null;
    let hasStatus = false;
    for (let index = 0; index < values.length; index += 8) {
      const statuses = await Promise.all(
        values.slice(index, index + 8).map(async (directory) => {
          try {
            return await this.request(
              'GET',
              `/session/status?directory=${encodeURIComponent(directory)}`
            );
          } catch (error) {
            // History outlives removed worktrees and temporary folders. Count the rest.
            if (!(error instanceof Error) || !isMissingWorkspaceDirectoryMessage(error.message))
              throw error;
            missingDirectoryError = error;
            return null;
          }
        })
      );
      for (const status of statuses) {
        if (status === null) continue;
        hasStatus = true;
        addActiveAgentIDs(status, activeAgentIDs);
      }
    }
    // Without any readable directory, zero would be a guess.
    if (!hasStatus && missingDirectoryError) throw missingDirectoryError;
    return activeAgentIDs.size;
  }

  private async startEventStream() {
    await this.measureStartup('sse', () => this.transport.startEventStream());
  }

  private async admitExistingEndpoint(): Promise<boolean> {
    try {
      await this.measureStartup('admission', () => this.admission.admit());
      return true;
    } catch (error) {
      if (error instanceof SeparateAutomaticServerRequested) return false;
      this.setStatus({
        state: 'error',
        message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  private async admitManagedServer(signal?: AbortSignal) {
    this.registeredEndpoint = true;
    await this.measureStartup('admission', () => this.admission.admit());
    signal?.throwIfAborted();
    if (this.secrets) {
      const persistence = this.processManager.persistManagedServerCredentials(this.secrets);
      // Private lease credentials are already durable. This redundant vault copy
      // cannot retain the launch claim or alter connection state on completion.
      void this.measureStartup('credentials', () =>
        withStartupDeadline(
          () => persistence,
          STARTUP_CREDENTIAL_TIMEOUT_MS,
          'Managed credential persistence'
        )
      ).catch((error: unknown) => {
        logger.warn(
          `Could not copy managed credentials to secret storage; the private lease was retained: ${error instanceof Error ? error.message : String(error)}`
        );
      });
    }
    signal?.throwIfAborted();
  }

  private async restoreRegistrationCredentials(signal?: AbortSignal) {
    if (!this.secrets) return;
    const secrets = this.secrets;
    try {
      await this.measureStartup('credentials', () =>
        this.processManager.restoreManagedServerCredentials(secrets, signal)
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (!this.processManager.serverAuthorization) throw error;
      logger.warn(
        `Managed secret storage unavailable; retaining the private lease credential: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private beginRunningEventStream() {
    // Start the subscription request before publishing running state so snapshot
    // reads triggered by that status cannot get ahead of the SSE subscription.
    const stream = this.startEventStream();
    this.setRunningStatus(this.url, 'degraded');
    void stream.catch((error: unknown) => {
      // Admission failure already published its outcome, including follow recovery.
      if ((this.isDisposing && !this.isRunningDuringRestart) || this._status.state !== 'running')
        return;
      this.setStatus({
        state: 'error',
        message: error instanceof Error ? error.message : String(error),
      });
      this.recovery.healLostConnection(this.managedConnection);
    });
  }

  private stopEventStream() {
    this.transport.stopEventStream();
  }

  private startMaintenanceLoop() {
    this.processManager.startMaintenanceLoop(() => this.runMaintenanceTickSafely());
  }

  private stopMaintenanceLoop() {
    this.processManager.stopMaintenanceLoop();
  }

  private requestMaintenanceCheck(force = false) {
    this.processManager.requestMaintenanceCheck(() => this.runMaintenanceTickSafely(), force);
  }

  private runMaintenanceTickSafely() {
    void this.runMaintenanceTick().catch((err: unknown) => {
      logger.warn(
        `OpenCode maintenance check failed: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  }

  private reconcileManagedStreamTimeout(): Promise<void> {
    if (this.streamTimeoutReconciliationOperation) return this.streamTimeoutReconciliationOperation;
    const operation = this.runManagedStreamTimeoutReconciliation();
    this.streamTimeoutReconciliationOperation = operation;
    const finish = () => {
      if (this.streamTimeoutReconciliationOperation === operation)
        this.streamTimeoutReconciliationOperation = null;
    };
    void operation.then(finish, finish);
    return operation;
  }

  private reconcileManagedAskAgent(): Promise<void> {
    if (this.askAgentReconciliationOperation) return this.askAgentReconciliationOperation;
    const operation = this.runManagedAskAgentReconciliation();
    this.askAgentReconciliationOperation = operation;
    const finish = () => {
      if (this.askAgentReconciliationOperation === operation)
        this.askAgentReconciliationOperation = null;
    };
    void operation.then(finish, finish);
    return operation;
  }

  private async runManagedAskAgentReconciliation() {
    if (this.isDisposing || this.isTerminalCliUpgradeActive() || this._status.state !== 'running')
      return;
    const generation = this.disposeGeneration;
    const url = this.url;
    const current = () =>
      !this.isDisposing &&
      !this.isTerminalCliUpgradeActive() &&
      generation === this.disposeGeneration &&
      url === this.url &&
      this._status.state === 'running';
    const prepared = await withStartupDeadline(
      async (signal) => {
        if (this.existingServerPreparationOperation) await this.existingServerPreparationOperation;
        signal.throwIfAborted();
        if (!current() || !(await this.hasMissingRuntimeAskAgent(signal)) || !current())
          return false;
        const blockers = await this.readRestartBlockers(signal);
        signal.throwIfAborted();
        return current() && blockers.totalSessionCount === 0;
      },
      2000,
      'OpenCode Ask agent preparation'
    );
    if (!prepared || !current()) return;
    if (!(await this.processManager.refreshManagedServerOwnership()) || !current()) return;
    // runRestart reserves the lifecycle, drains requests, rechecks global work
    // and acquires verified ownership before stopping. Never force this repair.
    await this.runRestart(async () => {
      logger.info('Restoring Varro runtime Ask agent on the managed OpenCode server');
      await this.processManager.stopServerForRestart();
    });
    this.runtimeAskRecoveryPending = false;
  }

  private async runManagedStreamTimeoutReconciliation() {
    if (
      this.isAttachOnly ||
      this.isDisposing ||
      this.isTerminalCliUpgradeActive() ||
      this._status.state !== 'running'
    )
      return;
    if (this.transport.version !== 2) return;
    const generation = this.disposeGeneration;
    const url = this.url;
    const current = () =>
      !this.isDisposing &&
      !this.isTerminalCliUpgradeActive() &&
      generation === this.disposeGeneration &&
      url === this.url &&
      this._status.state === 'running';
    // This best-effort repair also runs before sends. Only its read-only
    // preparation may time out; never race an owned config write or reload.
    const version = await withStartupDeadline(
      async (signal) => {
        if (this.existingServerPreparationOperation) await this.existingServerPreparationOperation;
        signal.throwIfAborted();
        if (!current() || !this.managedProcess || this.isAttachOnly) return undefined;
        const health = await this.readHealthInfo(signal);
        signal.throwIfAborted();
        if (
          !current() ||
          !health.healthy ||
          !health.version ||
          compareVersions(health.version, '2.0.20') < 0
        )
          return undefined;
        const directory = this.getWorkspaceCwd();
        const query = directory ? `?location[directory]=${encodeURIComponent(directory)}` : '';
        const provider = asRecord(
          asRecord(
            await this.transport.request('GET', `/api/provider/openai${query}`, undefined, {
              signal,
            })
          )?.data
        );
        signal.throwIfAborted();
        const settings = asRecord(provider?.settings);
        if (!settings)
          throw new Error('Could not inspect the effective OpenAI stream timeout policy');
        if ('chunkTimeout' in settings || 'timeout' in settings) return undefined;
        const blockers = await this.readRestartBlockers(signal);
        signal.throwIfAborted();
        return current() && blockers.totalSessionCount === 0 ? health.version : undefined;
      },
      2000,
      'OpenCode stream timeout preparation'
    );
    if (!version || !current()) return;
    if (!(await this.processManager.reconcileInjectedStreamTimeout(version))) return;
    // Reload cancels pending attention, so it must never be used as a way to
    // unstick an active execution. Recheck all workspaces and ownership first.
    const blockers = await withStartupDeadline(
      (signal) => this.readRestartBlockers(signal),
      2000,
      'OpenCode stream timeout reload verification'
    );
    if (!current() || blockers.totalSessionCount > 0) return;
    if (!(await this.processManager.refreshManagedServerOwnership()) || !current()) return;
    await this.transport.request('POST', '/global/dispose');
    logger.info(
      'Applied five-minute OpenAI stream silence protection to the reused managed server'
    );
  }

  private async runMaintenanceTick() {
    try {
      await this.reconcileManagedAskAgent();
    } catch (err) {
      logger.warn(
        `OpenCode Ask agent reconciliation failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    try {
      await this.reconcileManagedStreamTimeout();
    } catch (err) {
      logger.warn(
        `OpenCode stream timeout reconciliation failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (this.isAttachOnly) return;
    await this.processManager.runMaintenanceTick({
      reusedServer: this.preserveExistingProcess,
      isDisposing: () => this.isDisposing,
      getStatus: () => this._status,
      readInstalledCliVersion: () => this.readInstalledCliVersion(),
      maybeSuggestCliUpdate: (installedCliVersion) =>
        this.maybeSuggestCliUpdate(installedCliVersion),
      readHealthInfo: async () => {
        const health = await this.readHealthInfo();
        // Covers servers Varro launched itself, which never pass through the
        // existing-server branch in startOperation.
        return health;
      },
      hasActiveSessions: () => this.hasActiveSessions(),
      takeOwnershipOfExistingServer: () => this.processManager.takeOwnershipOfExistingServer(),
      restartServerForCliUpdate: (serverVersion, installedCliVersion) =>
        this.restartServerForCliUpdate(serverVersion, installedCliVersion),
    });
  }

  private async replaceIncompatibleServer(
    serverVersion: string | undefined,
    disposeGeneration: number,
    signal: AbortSignal
  ) {
    const observed = serverVersion
      ? `the running server is ${serverVersion}`
      : 'the running server version could not be determined';

    if (this.isAttachOnly) {
      const message = `OpenCode update required: ${observed}. Update OpenCode on the server host or rebuild the Docker image, then reconnect Varro. Local updates are not supported in attach-only mode.`;
      this.setStatus({ state: 'error', message, detail: { kind: 'generic' } });
      throw new Error(message);
    }

    if (!this.processManager.isAutoUpdateEnabled) {
      this.failForRequiredUpdate(observed, 'Automatic updates are disabled.', {
        blockedBy: 'auto-update-disabled',
        settingId: 'varro.server.autoUpdate',
      });
    }
    if (!this.processManager.isAutoStartEnabled) {
      this.failForRequiredUpdate(
        observed,
        'Varro server auto-start is disabled, so Varro cannot safely replace the running server.',
        { blockedBy: 'auto-start-disabled', settingId: 'varro.server.autoStart' }
      );
    }

    await this.ensureOldServerIsIdle(observed, disposeGeneration, signal);

    logger.info(
      `OpenCode server ${serverVersion || 'unknown'} is older than required ${MINIMUM_SUPPORTED_OPENCODE_VERSION}; attempting a safe update`
    );
    this.throwIfStartCancelled(disposeGeneration, signal);
    await this.upgradeRunningServer(minimumVersion(serverVersion));
    this.throwIfStartCancelled(disposeGeneration, signal);
    // The upgrade request can take long enough for another client to start
    // work, so the initial check is not sufficient authorization to stop.
    await this.ensureOldServerIsIdle(observed, disposeGeneration, signal);
    this.throwIfStartCancelled(disposeGeneration, signal);
    await this.stopServerForRestart();
    this.throwIfStartCancelled(disposeGeneration, signal);
    await this.ensureCompatibleCliForLaunch(observed, disposeGeneration, signal);
    this.throwIfStartCancelled(disposeGeneration, signal);
  }

  private async ensureCompatibleCliForLaunch(
    observedServer: string | undefined,
    disposeGeneration: number,
    signal: AbortSignal
  ) {
    let installedVersion: string | null;
    try {
      this.throwIfStartCancelled(disposeGeneration, signal);
      // The connected server can predate an install or use a different CLI.
      // Every new launch must select its executable and flags from disk.
      this.processManager.clearResolvedCommandCache();
      installedVersion = await this.readInstalledCliVersion();
      this.throwIfStartCancelled(disposeGeneration, signal);
    } catch (err) {
      this.throwIfStartCancelled(disposeGeneration, signal);
      logger.warn(
        `Could not verify the installed OpenCode CLI version before startup: ${err instanceof Error ? err.message : String(err)}`
      );
      return;
    }

    if (!installedVersion || isSupportedOpenCodeVersion(installedVersion)) return;
    if (Number(installedVersion.split('.')[0]) > 2) {
      const message = `Unsupported OpenCode CLI version: ${installedVersion}. Varro supports the v1 and v2 APIs.`;
      this.setStatus({ state: 'error', message });
      throw new Error(message);
    }

    const observed = observedServer || `the installed CLI is ${installedVersion}`;
    if (!this.processManager.isAutoUpdateEnabled) {
      this.failForRequiredUpdate(observed, 'Automatic updates are disabled.', {
        blockedBy: 'auto-update-disabled',
        settingId: 'varro.server.autoUpdate',
      });
    }

    const refusal = this.recovery.launchRefusal();
    if (refusal) throw refusal;
    logger.info(
      `Updating OpenCode CLI ${installedVersion} to meet Varro's minimum ${minimumVersion(installedVersion)}`
    );
    // Kept for the case below: `opencode upgrade` can print why it failed and
    // still exit 0, and that text is the only basis for actionable guidance.
    let upgradeDiagnostics = '';
    try {
      this.throwIfStartCancelled(disposeGeneration, signal);
      upgradeDiagnostics = await this.processManager.upgradeCli(minimumVersion(installedVersion));
      this.throwIfStartCancelled(disposeGeneration, signal);
    } catch (err) {
      this.throwIfStartCancelled(disposeGeneration, signal);
      const failure = this.processManager.describeUpgradeError(err);
      logger.warn(`Automatic OpenCode CLI update failed (${failure.kind}): ${failure.cause}`);
      this.failForRequiredUpdate(observed, 'The automatic update failed.', { failure });
    }

    let updatedVersion: string | null;
    try {
      this.throwIfStartCancelled(disposeGeneration, signal);
      // The upgrade may have replaced a binary Varro resolved before it ran.
      this.processManager.clearResolvedCommandCache();
      updatedVersion = await this.readInstalledCliVersion();
      this.throwIfStartCancelled(disposeGeneration, signal);
    } catch (err) {
      this.throwIfStartCancelled(disposeGeneration, signal);
      this.failForRequiredUpdate(
        observed,
        `The update finished, but Varro could not verify it: ${err instanceof Error ? err.message : String(err)}.`,
        { blockedBy: 'verify-failed' }
      );
    }
    if (!updatedVersion || !isSupportedOpenCodeVersion(updatedVersion)) {
      // The upgrade command reported success but the on-disk CLI did not move,
      // so say the part the user cannot see: an older shim earlier on PATH is
      // what usually shadows the freshly installed binary.
      this.failForRequiredUpdate(
        observed,
        `The automatic update did not install a compatible CLI${updatedVersion ? ` (found ${updatedVersion})` : ''}, which usually means an older OpenCode earlier on PATH is shadowing it.`,
        {
          failure: this.processManager.describeUpgradeError(
            new Error(upgradeDiagnostics.trim() || 'the updated CLI was not picked up')
          ),
        }
      );
    }

    logger.info(`OpenCode CLI updated successfully to ${updatedVersion}`);
  }

  private failForRequiredUpdate(
    observed: string,
    reason: string,
    options: {
      blockedBy?: ServerErrorBlockedBy;
      settingId?: string;
      failure?: UpgradeFailureReport;
    } = {}
  ): never {
    const { installMethod } = this.processManager.getInstallInfo();
    const { message, detail } = createUpdateRequiredError({
      observed,
      reason,
      installMethod,
      ...options,
    });
    this.launch.cancelPollHealth();
    this.stopEventStream();
    this.setStatus({ state: 'error', message, detail });
    throw new Error(message);
  }

  /** Only check the filesystem during setup. Normal startup still verifies the executable. */
  detectInstalledCli(): boolean {
    if (this.processManager.isSimulatingMissingCli) return false;
    this.processManager.clearResolvedCommandCache();
    return this.processManager.resolveCommandInfo().found;
  }

  /**
   * "Not installed" and "installed somewhere Varro did not look" need opposite
   * instructions, and telling someone with a working CLI to reinstall it is the
   * most misleading thing Varro can say. Split them on what actually resolved.
   */
  private buildMissingCliError(): { message: string; detail: ServerErrorDetail } {
    const install = this.processManager.getInstallInfo();

    if (install.configuredCommandMissing) {
      return {
        message: `OpenCode CLI not found at the configured path: ${install.configuredCommand}. Update varro.server.command to point at your OpenCode executable, or clear it to let Varro search PATH.`,
        detail: {
          kind: 'cli-path-invalid',
          configuredCommand: install.configuredCommand,
          settingId: 'varro.server.command',
        },
      };
    }

    return {
      message: OpenCodeProcess.MISSING_CLI_MESSAGE,
      detail: {
        kind: 'cli-missing',
        installHost: {
          platform: process.platform,
          arch:
            process.platform === 'win32' &&
            (
              process.env.PROCESSOR_ARCHITEW6432 ?? process.env.PROCESSOR_ARCHITECTURE
            )?.toLowerCase() === 'arm64'
              ? 'arm64'
              : process.arch,
          remote: vscode.env?.remoteName,
          distribution: process.env.WSL_DISTRO_NAME,
          hasNpm:
            process.platform !== 'win32' &&
            install.searchedPaths.some((dir) => existsSync(join(dir, 'npm'))),
          attachOnly: this.isAttachOnly,
        },
        settingId: 'varro.server.command',
        searchedPaths: install.searchedPaths,
      },
    };
  }

  private async restartServerForCliUpdate(serverVersion: string, installedCliVersion: string) {
    await this.runRestart(async () => {
      logger.info(
        `Restarting OpenCode server to use CLI ${installedCliVersion} instead of server ${serverVersion}`
      );
      await this.stopServerForRestart(true);
    });
  }

  private async stopManagedProcessForRestart(ownershipAcquired = false) {
    const ownership = ownershipAcquired
      ? null
      : this.processManager.acquireManagedServerRestartOwnership();
    const releaseOwnership =
      ownership === null ? null : typeof ownership === 'function' ? ownership : await ownership;
    try {
      this.launch.clearRestartTimer();
      this.recovery.clearRetryResetTimer();
      this.launch.cancelPollHealth();
      this.stopEventStream();
      this.transport.abortRequests();
      await this.processManager.stopManagedProcessForRestart();
    } finally {
      await releaseOwnership?.();
    }
  }

  private async stopServerForRestart(ownershipAcquired = false) {
    if (ownershipAcquired) {
      this.launch.clearRestartTimer();
      this.recovery.clearRetryResetTimer();
      this.launch.cancelPollHealth();
      this.stopEventStream();
      this.transport.abortRequests();
      await this.processManager.stopServerForRestart();
      return;
    }
    const ownership = this.processManager.acquireManagedServerRestartOwnership();
    const releaseOwnership = typeof ownership === 'function' ? ownership : await ownership;
    try {
      this.launch.clearRestartTimer();
      this.recovery.clearRetryResetTimer();
      this.launch.cancelPollHealth();
      this.stopEventStream();
      this.transport.abortRequests();
      await this.processManager.stopServerForRestart();
    } finally {
      await releaseOwnership();
    }
  }

  async readRestartBlockers(signal?: AbortSignal): Promise<RestartBlockedState> {
    // Use the transport directly: restart preflight runs after the lifecycle
    // has reserved the restart operation, while public request() intentionally
    // waits behind that operation.
    const observedSessionDirectories = this.transport.getObservedSessionDirectories();
    const blockingSessionIDs = new Set<string>();
    const directoriesBySessionID = new Map(observedSessionDirectories);
    const readSnapshot = async (directory?: string) => {
      signal?.throwIfAborted();
      // Loaded v2 locations use OpenCode's spelling, including saved symlink paths.
      const scope = directory
        ? this.transport.hasGlobalSessionStatus
          ? { directory, exactDirectory: true }
          : { directory }
        : { unscoped: true };
      const options = signal ? { ...scope, signal } : scope;
      const [statuses, questions, permissions] = await Promise.all([
        this.transport.request('GET', '/session/status', undefined, options),
        this.transport.request('GET', '/question', undefined, options),
        this.transport.request('GET', '/permission', undefined, options),
      ]);
      signal?.throwIfAborted();
      return { directory, statuses, questions, permissions };
    };
    const collectSnapshot = (snapshot: Awaited<ReturnType<typeof readSnapshot>>) => {
      const { directory, statuses, questions, permissions } = snapshot;
      if (!statuses || typeof statuses !== 'object' || Array.isArray(statuses)) {
        throw new Error('OpenCode returned an invalid session status response');
      }
      if (!Array.isArray(questions)) {
        throw new Error('OpenCode returned an invalid pending question response');
      }
      if (!Array.isArray(permissions)) {
        throw new Error('OpenCode returned an invalid pending permission response');
      }
      for (const [sessionID, value] of Object.entries(statuses)) {
        const status =
          value && typeof value === 'object' && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : null;
        if (
          !sessionID.trim() ||
          !status ||
          (status.type !== 'idle' && status.type !== 'busy' && status.type !== 'retry')
        ) {
          throw new Error('OpenCode returned an invalid session status response');
        }
        if (directory && !directoriesBySessionID.has(sessionID)) {
          directoriesBySessionID.set(sessionID, directory);
        }
        if (status.type === 'busy' || status.type === 'retry') blockingSessionIDs.add(sessionID);
      }
      for (const question of questions) {
        const sessionID = getSessionID(question);
        if (!sessionID) throw new Error('OpenCode returned an invalid pending question response');
        if (directory && !directoriesBySessionID.has(sessionID)) {
          directoriesBySessionID.set(sessionID, directory);
        }
        blockingSessionIDs.add(sessionID);
      }
      for (const permission of permissions) {
        const sessionID = getSessionID(permission);
        if (!sessionID) {
          throw new Error('OpenCode returned an invalid pending permission response');
        }
        if (directory && !directoriesBySessionID.has(sessionID)) {
          directoriesBySessionID.set(sessionID, directory);
        }
        blockingSessionIDs.add(sessionID);
      }
    };

    collectSnapshot(await readSnapshot());

    const sessionInventory = await this.transport.request(
      'GET',
      `/experimental/session?limit=${FULL_SESSION_LIST_LIMIT}`,
      undefined,
      signal ? { unscoped: true, signal } : { unscoped: true }
    );
    signal?.throwIfAborted();
    if (!Array.isArray(sessionInventory)) {
      throw new Error('OpenCode returned an invalid global session list');
    }
    if (sessionInventory.length >= FULL_SESSION_LIST_LIMIT) {
      throw new Error('OpenCode global session list exceeded the restart safety limit');
    }

    const probeDirectories = new Map<string, string>();
    for (const directory of observedSessionDirectories.values()) {
      const identity = normalizeWorkspaceIdentity(directory);
      if (identity) probeDirectories.set(identity, directory);
    }
    for (const value of sessionInventory) {
      if (!value || typeof value !== 'object') {
        throw new Error('OpenCode returned an invalid global session list');
      }
      const session = value as Record<string, unknown>;
      const id = typeof session.id === 'string' && session.id.trim() ? session.id : null;
      const directory = typeof session.directory === 'string' ? session.directory : null;
      const directoryIdentity = normalizeWorkspaceIdentity(directory);
      if (!id || !directory || !directoryIdentity) {
        throw new Error('OpenCode returned an invalid global session list');
      }
      directoriesBySessionID.set(id, directory);
      probeDirectories.set(directoryIdentity, directory);
    }

    if (this.transport.hasGlobalSessionStatus) {
      // V2 attention and shells belong to loaded location services, not session
      // history. Do not stat or initialize historical paths (including UNC shares).
      // Global status and observed attention still cover their blocking sessions.
      const locations = await this.transport.request(
        'GET',
        '/api/debug/location',
        undefined,
        signal ? { unscoped: true, signal } : { unscoped: true }
      );
      signal?.throwIfAborted();
      if (!Array.isArray(locations)) {
        throw new Error('OpenCode returned an invalid loaded location list');
      }
      probeDirectories.clear();
      for (const location of locations) {
        const directory = asRecord(location)?.directory;
        const identity =
          typeof directory === 'string' ? normalizeWorkspaceIdentity(directory) : null;
        if (typeof directory !== 'string' || !identity) {
          throw new Error('OpenCode returned an invalid loaded location list');
        }
        probeDirectories.set(identity, directory);
      }
    }

    const directories = [...probeDirectories.values()];
    for (let index = 0; index < directories.length; index += 8) {
      const snapshots = await Promise.all(
        directories.slice(index, index + 8).map((directory) => readSnapshot(directory))
      );
      for (const snapshot of snapshots) collectSnapshot(snapshot);
    }
    for (const sessionID of this.transport.getPendingAttentionSessionIDs()) {
      blockingSessionIDs.add(sessionID);
    }

    if (blockingSessionIDs.size === 0) {
      const result = { totalSessionCount: 0, directories: [] };
      this.lastRestartBlockers = result;
      return result;
    }

    const grouped = new Map<string, { directory: string | null; sessionCount: number }>();
    for (const sessionID of blockingSessionIDs) {
      const directory = directoriesBySessionID.get(sessionID) ?? null;
      const key = normalizeWorkspaceIdentity(directory) ?? '';
      const current = grouped.get(key);
      if (current) current.sessionCount += 1;
      else grouped.set(key, { directory, sessionCount: 1 });
    }

    const result = {
      totalSessionCount: blockingSessionIDs.size,
      directories: [...grouped.values()].toSorted((left, right) => {
        if (left.directory === null) return 1;
        if (right.directory === null) return -1;
        return left.directory.localeCompare(right.directory);
      }),
    };
    this.lastRestartBlockers = result;
    return result;
  }

  private async hasActiveSessions(): Promise<boolean> {
    return (await this.readRestartBlockers()).totalSessionCount > 0;
  }

  private async ensureOldServerIsIdle(
    observed: string,
    disposeGeneration: number,
    signal: AbortSignal
  ) {
    let activeSessions: boolean;
    try {
      this.throwIfStartCancelled(disposeGeneration, signal);
      activeSessions = await this.hasActiveSessions();
      this.throwIfStartCancelled(disposeGeneration, signal);
    } catch (err) {
      this.throwIfStartCancelled(disposeGeneration, signal);
      this.failForRequiredUpdate(
        observed,
        `Varro could not verify that the old server is idle: ${err instanceof Error ? err.message : String(err)}.`,
        { blockedBy: 'verify-failed' }
      );
    }
    if (activeSessions) {
      this.failForRequiredUpdate(
        observed,
        'The old server has active sessions and was not stopped to avoid interrupting work.',
        { blockedBy: 'active-sessions' }
      );
    }
  }

  private async ensureSafeToStopLiveServer(allowUnresponsiveManagedProcess = false) {
    const health = await this.readHealthInfo();
    if (!health.healthy) {
      if (this.managedProcess && !allowUnresponsiveManagedProcess) {
        throw new Error(
          'Varro could not verify that the managed OpenCode server is idle; retry when the server is responding'
        );
      }
      return;
    }

    let activeSessions: boolean;
    try {
      activeSessions = await this.hasActiveSessions();
    } catch (err) {
      // The server can stop during this check. Recovery then continues instead of failing.
      throw new RetryableStartupError(
        `Varro could not verify that the OpenCode server is idle: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err }
      );
    }
    if (activeSessions) {
      throw new RestartBlockedError(
        this.lastRestartBlockers ?? {
          totalSessionCount: 1,
          directories: [{ directory: null, sessionCount: 1 }],
        }
      );
    }
  }

  private async maybeSuggestCliUpdate(installedCliVersion: string | null) {
    return this.processManager.maybeSuggestCliUpdate(installedCliVersion, {
      readLatestCliVersion: () => this.readLatestCliVersion(installedCliVersion),
      upgradeRunningServer: (targetVersion) => this.upgradeRunningServer(targetVersion),
      requestMaintenanceCheck: () => this.requestMaintenanceCheck(true),
      getWorkspaceCwd: () => this.getWorkspaceCwd(),
      prepareForWindowsCliUpgrade: (targetVersion) =>
        this.prepareForWindowsCliUpgrade(targetVersion),
      finishWindowsCliUpgrade: () => this.finishWindowsCliUpgrade(),
    });
  }

  private async upgradeRunningServer(targetVersion: string) {
    try {
      const result = await this.request('POST', '/global/upgrade', { target: targetVersion });
      if (isSuccessfulUpgradeResult(result)) {
        logger.info(`Requested OpenCode upgrade to ${result.version} through the running server`);
        return true;
      }
      logger.warn(
        `OpenCode server upgrade failed: ${getUpgradeErrorMessage(result) || 'unknown error'}`
      );
      return false;
    } catch (err) {
      logger.warn(
        `OpenCode server upgrade unavailable, falling back to CLI upgrade: ${err instanceof Error ? err.message : String(err)}`
      );
      return false;
    }
  }

  /**
   * Releases the Windows file lock on the OpenCode binary before something
   * tries to replace it. Public because the webview's one-click update runs the
   * command in a terminal, which needs the same prerequisite as Varro's own
   * upgrade path. No-op off Windows and when Varro owns no process.
   */
  async prepareForWindowsCliUpgrade(targetVersion?: string) {
    if (process.platform !== 'win32') return;
    if (this.terminalCliUpgradePreparationOperation) {
      await this.terminalCliUpgradePreparationOperation;
    }
    if (this.terminalCliUpgradeFinishOperation) {
      await this.terminalCliUpgradeFinishOperation;
    }
    if (this.pendingTerminalCliUpgrades > 0) {
      throw new Error('An OpenCode update terminal is already open; close it before retrying');
    }

    const operation = this.prepareWindowsCliUpgrade(targetVersion);
    this.terminalCliUpgradePreparationOperation = operation;
    try {
      await operation;
    } finally {
      if (this.terminalCliUpgradePreparationOperation === operation) {
        this.terminalCliUpgradePreparationOperation = null;
      }
    }
  }

  private async prepareWindowsCliUpgrade(targetVersion?: string) {
    if (this.processManager.hasForeignActiveOwnership) {
      throw new Error(
        'The running OpenCode server is owned by another Varro window; close that window or stop its server before updating OpenCode'
      );
    }

    const shouldRestore = this.managedProcess;
    const workspaceIdentity = normalizeWorkspaceIdentity(this.getWorkspaceCwd());
    await this.transport.waitForRequestsToSettle();
    if (!this.managedProcess) {
      const health = await this.readHealthInfo();
      if (this._status.state === 'running' || health.healthy) {
        throw new Error(
          'A running OpenCode server is not owned by this Varro window; stop it before updating OpenCode'
        );
      }
    } else {
      await this.ensureSafeToStopLiveServer();
      await this.stopManagedProcessForRestart();
      this.setStatus({ state: 'stopped' });
    }

    this.restoreServerAfterTerminalCliUpgrade = shouldRestore;
    this.terminalCliUpgradeWorkspaceIdentity = workspaceIdentity;
    this.terminalCliUpgradeTargetVersion = targetVersion ?? null;
    this.pendingTerminalCliUpgrades = 1;
  }

  private isTerminalCliUpgradeActive(): boolean {
    return (
      this.terminalCliUpgradePreparationOperation !== null ||
      this.pendingTerminalCliUpgrades > 0 ||
      // Restoration publishes running before the finish operation resolves.
      // Snapshot requests triggered by that status must reach the restored server.
      (this.terminalCliUpgradeFinishOperation !== null && this._status.state !== 'running')
    );
  }

  async finishWindowsCliUpgrade() {
    if (process.platform !== 'win32') return;
    if (this.pendingTerminalCliUpgrades === 0) {
      if (this.terminalCliUpgradeFinishOperation) {
        await this.terminalCliUpgradeFinishOperation;
      }
      return;
    }

    this.pendingTerminalCliUpgrades -= 1;
    if (this.pendingTerminalCliUpgrades > 0) return;

    const shouldRestore = this.restoreServerAfterTerminalCliUpgrade;
    const workspaceIdentity = this.terminalCliUpgradeWorkspaceIdentity;
    const targetVersion = this.terminalCliUpgradeTargetVersion;
    this.restoreServerAfterTerminalCliUpgrade = false;
    this.terminalCliUpgradeWorkspaceIdentity = null;
    this.terminalCliUpgradeTargetVersion = null;

    const operation = (async () => {
      this.processManager.clearResolvedCommandCache();
      try {
        const installedVersion = await this.readInstalledCliVersion();
        if (!installedVersion) {
          logger.warn(
            'Windows OpenCode terminal update closed, but the installed CLI is unreadable'
          );
        } else if (targetVersion && compareVersions(installedVersion, targetVersion) < 0) {
          logger.warn(
            `Windows OpenCode terminal update closed, but CLI ${installedVersion} is older than requested ${targetVersion}`
          );
        } else {
          logger.info(`Verified installed OpenCode CLI ${installedVersion} after terminal update`);
        }
      } catch (err) {
        logger.warn(
          `Could not verify OpenCode CLI after terminal update: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      if (
        shouldRestore &&
        this.processManager.isAutoStartEnabled &&
        this.lifecycle.phase !== 'disposing' &&
        normalizeWorkspaceIdentity(this.getWorkspaceCwd()) === workspaceIdentity
      ) {
        try {
          await this.start();
        } catch (err) {
          logger.warn(
            `Failed to restore OpenCode server after terminal update: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    })();
    this.terminalCliUpgradeFinishOperation = operation;
    try {
      await operation;
    } finally {
      if (this.terminalCliUpgradeFinishOperation === operation) {
        this.terminalCliUpgradeFinishOperation = null;
      }
    }
  }

  /** Cached local CLI version. Reading it does not grant lifecycle rights to any server. */
  async readInstalledCliVersion(): Promise<string | null> {
    return this.processManager.readInstalledCliVersion();
  }

  private async readLatestCliVersion(installedVersion?: string | null): Promise<string | null> {
    return this.processManager.readLatestCliVersion(installedVersion);
  }

  private async readHealthInfo(
    signal?: AbortSignal
  ): Promise<{ healthy: boolean; version?: string }> {
    const url = this.url;
    const generation = this.disposeGeneration;
    const health = await this.transport.readHealthInfo(signal);
    signal?.throwIfAborted();
    if (
      health.healthy &&
      health.version &&
      url === this.url &&
      generation === this.disposeGeneration
    )
      this.processManager.rememberRunningServerVersion(health.version);
    return health;
  }

  async dispose() {
    await this.disposeResources({ stopProcess: true });
  }

  async disconnect() {
    await this.disposeResources({ stopProcess: false });
  }

  async forgetTrustedServers(): Promise<void> {
    this.admission.invalidateConsent();
    await this.trustedServers?.clear();
  }

  updateLaunchSettings(options: { autoStart: boolean; command: string }) {
    this.processManager.updateLaunchSettings(options);
  }

  /** Which host runs the connected server: this window, another Varro window, or neither. */
  get serverOwnership(): OpenCodeServerOwnership {
    return this.processManager.serverOwnership;
  }

  /** Whether the user refused this connection, so only an explicit action may ask again. */
  get isConnectionDeclined(): boolean {
    return this.admission.isDeclined;
  }

  /** Attach-only endpoints may be Docker ports or tunnels, even on loopback. */
  get isAttachOnly(): boolean {
    return (
      this.externalEndpoint ||
      this.processManager.hasCredentialVerifiedConnection ||
      this.admission.isExternal ||
      (!this.processManager.isAutoStartEnabled && !this.managedProcess)
    );
  }

  restart(options: { force?: boolean } = {}): Promise<string> {
    if (this.isAttachOnly && this.existingServerPreparationOperation) {
      return this.existingServerPreparationOperation.then(() => this.restart(options));
    }
    if (this.isAttachOnly && this._status.state === 'running') {
      return Promise.reject(
        new Error(
          'Restart is not supported in attach-only mode because Varro has not established ownership of this server. Restart it using the terminal or service that launched it, then reconnect Varro.'
        )
      );
    }
    if (!this.isAttachOnly && this.pendingTerminalCliUpgrades > 0) {
      return Promise.reject(
        new Error('OpenCode is being updated in a terminal; close it before restarting the server')
      );
    }

    this.admission.allowPrompt();
    return this.recovery.restart(options);
  }
  private performRestart(options: { force?: boolean }): Promise<string> {
    if (this.isAttachOnly) return this.startOperation(false);
    if (this._status.state === 'error' && !this.managedProcess && !this.process) {
      return this.recoverOwnershipAndRestart(options);
    }
    return this.startRestart(options);
  }

  /** Keep ownership and restart admission reserved until offline database work settles. */
  async withStoppedServer<T>(operation: () => Promise<T>): Promise<T> {
    if (this.isAttachOnly)
      throw new Error('Offline database maintenance requires a verified local managed server.');
    if (this.lifecycle.getRestartPromise<string>() || this.pendingTerminalCliUpgrades > 0)
      throw new Error('OpenCode is already restarting or updating. Retry after it finishes.');
    if (this._status.state !== 'running')
      throw new Error('Connect to the local OpenCode server before offline database maintenance.');
    const outcome: { result?: { ok: true; value: T } | { ok: false; error: unknown } } = {};
    await this.runRestart(async () => {
      await this.processManager.stopServerForRestart();
      try {
        outcome.result = { ok: true, value: await operation() };
      } catch (error) {
        outcome.result = { ok: false, error };
      }
      // A failed/cancelled VACUUM must still restore the server before surfacing its error.
    });
    const result = outcome.result;
    if (!result)
      throw new Error('Database maintenance did not run. Retry after the current restart.');
    if (!result.ok) throw result.error;
    return result.value;
  }

  private async recoverOwnershipAndRestart(options: { force?: boolean }): Promise<string> {
    const generation = this.disposeGeneration;
    const owned = await this.processManager.takeOwnershipOfExistingServer();
    if (generation !== this.disposeGeneration || this.lifecycle.phase === 'disposing')
      throw new Error(OpenCodeServer.START_DISPOSED_MESSAGE);
    // An error can mean attachment failed, not that a managed process needs
    // replacement. Retry startup so an existing service can authenticate and attach.
    if (!owned && !this.managedProcess && !this.process) return this.startOperation(false);
    return this.startRestart(options);
  }

  private startRestart(options: { force?: boolean }): Promise<string> {
    return this.runRestart(
      async () => {
        await this.processManager.stopServerForRestart();
      },
      { allowUnresponsiveManagedProcess: true, force: options.force }
    );
  }

  private runRestart(
    stop: () => Promise<void>,
    options: { allowUnresponsiveManagedProcess?: boolean; force?: boolean } = {}
  ): Promise<string> {
    const existingRestart = this.lifecycle.getRestartPromise<string>();
    if (existingRestart) return existingRestart;

    const operation = this.lifecycle.setRestartPromise(async (signal) => {
      this.throwIfOperationCancelled(signal);
      if (this.existingServerPreparationOperation) {
        await this.existingServerPreparationOperation;
        this.throwIfOperationCancelled(signal);
      }
      if (this.adoptedServerRecoveryOperation) {
        await this.waitForAdoptedServerRecovery();
        this.throwIfOperationCancelled(signal);
      }
      await this.transport.waitForRequestsToSettle();
      this.throwIfOperationCancelled(signal);
      const checked = this.processManager.connectionIdentity;
      if (!options.force) {
        await this.ensureSafeToStopLiveServer(options.allowUnresponsiveManagedProcess);
      }
      this.throwIfOperationCancelled(signal);
      const ownership = this.processManager.acquireManagedServerRestartOwnership();
      const releaseOwnership = typeof ownership === 'function' ? ownership : await ownership;
      const owned = this.processManager.connectionIdentity;
      // Another window replaced the server after the idle check. The new one can already
      // have work, and it is the restart that was asked for, so only connect to it.
      const replaced =
        !!checked &&
        !!owned &&
        (checked.pid !== owned.pid || checked.birthIdentity !== owned.birthIdentity);
      try {
        this.setStatus({ state: 'starting' });
        this.launch.clearRestartTimer();
        this.recovery.clearRetryResetTimer();
        this.launch.cancelPollHealth();
        this.stopEventStream();
        this.transport.clearPendingAttentionRequests();
        this.transport.abortRequests();
        try {
          if (!replaced) await stop();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.setStatus({
            state: 'error',
            message: `Failed to stop OpenCode server for restart: ${message}`,
          });
          throw err;
        }
        this.throwIfOperationCancelled(signal);
        this.restartReadyToStart = true;
        try {
          const url = await this.start();
          this.throwIfOperationCancelled(signal);
          return url;
        } finally {
          this.restartReadyToStart = false;
        }
      } finally {
        await releaseOwnership();
      }
    }, OpenCodeServer.START_DISPOSED_MESSAGE);

    void operation.then(
      () => this.recovery.restartFinished(),
      (err: unknown) => this.recovery.recoverFailedRestart(err)
    );
    // Reserve the lifecycle first so no new public request can start, then
    // cancel and drain requests that crossed the reservation boundary before
    // taking the idle snapshot above.
    this.transport.abortRequests();
    return operation;
  }

  private async disposeResources(options: { stopProcess: boolean }) {
    this.connectionMonitor.reset();
    this.admission.reset();
    this.pendingTerminalCliUpgrades = 0;
    this.restoreServerAfterTerminalCliUpgrade = false;
    this.terminalCliUpgradeWorkspaceIdentity = null;
    this.terminalCliUpgradeTargetVersion = null;
    this.lifecycle.beginDispose(OpenCodeServer.START_DISPOSED_MESSAGE);
    this.launch.clearRestartTimer();
    this.recovery.cancel();
    this.stopMaintenanceLoop();
    this.launch.cancelPollHealth();
    this.stopEventStream();
    this.transport.clearPendingAttentionRequests();
    this.transport.abortRequests();
    await this.lifecycle.waitForOperationsSettlement();
    if (this.existingServerPreparationOperation) {
      await this.existingServerPreparationOperation;
    }
    if (this.adoptedServerRecoveryOperation) await this.waitForAdoptedServerRecovery();
    await this.processManager.disposeProcess(options);
    this.setStatus({ state: 'stopped' });
  }

  getWorkspaceCwd(): string | undefined {
    return this.transport.getWorkspaceDirectory();
  }

  resolveCommand(): string {
    return this.processManager.resolveCommand();
  }

  private async syncInjectedConfigFile() {
    await this.processManager.syncInjectedConfigFile();
  }

  private throwIfStartCancelled(disposeGeneration: number, signal: AbortSignal) {
    this.throwIfOperationCancelled(signal);
    this.lifecycle.throwIfStartCancelled(disposeGeneration, OpenCodeServer.START_DISPOSED_MESSAGE);
  }

  private throwIfOperationCancelled(signal: AbortSignal) {
    if (!signal.aborted) return;
    throw this.getCancellationError(signal);
  }

  private getCancellationError(signal?: AbortSignal) {
    return signal?.reason instanceof Error
      ? signal.reason
      : new Error(OpenCodeServer.START_DISPOSED_MESSAGE);
  }
}
