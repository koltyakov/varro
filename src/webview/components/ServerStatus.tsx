import { Match, Show, Switch, createMemo, createSignal, onCleanup } from 'solid-js';
import { OPENCODE_UPDATE_REQUIRED_PREFIX } from '../../shared/opencode-compatibility';
import { describeInstallMethod, OPENCODE_UPGRADE_COMMAND } from '../../shared/opencode-install';
import type { ServerErrorDetail } from '../../shared/protocol';
import { supportsTerminals } from '../host/extensions';
import { postMessage } from '../lib/bridge';
import { defaultAppState } from '../lib/state';
import { statusIcons } from '../lib/status-icons';
import { folderIcon, terminalIcon } from '../lib/ui-icons';
import { OpenCodeSetup, SetupCommand, setupAction } from './OpenCodeSetup';
import { UiIcon } from './UiIcon';

function restartServer() {
  postMessage({ type: 'server/restart' });
}

function showOutput() {
  postMessage({ type: 'vscode/show-output' });
}

function openSettings(query: string) {
  postMessage({ type: 'vscode/open-settings', payload: { query } });
}

function ServiceHeading(props: {
  icon: string;
  tone: 'warning' | 'error' | 'waiting';
  title: string;
  description: string;
}) {
  return (
    <div class="server-status-heading">
      <UiIcon
        source={props.icon}
        class={
          props.tone === 'error'
            ? 'text-vscode-error'
            : props.tone === 'warning'
              ? 'text-vscode-warning'
              : 'text-vscode-accent'
        }
        width={24}
        height={24}
      />
      <h2>{props.title}</h2>
      <p class="whitespace-pre-line">{props.description}</p>
    </div>
  );
}

function Details(props: { message: string }) {
  return (
    <details>
      <summary>Technical details</summary>
      <pre class="server-status-reason">{props.message}</pre>
    </details>
  );
}

function Connecting(props: { waiting: boolean }) {
  const [elapsed, setElapsed] = createSignal(0);
  const start = Date.now();
  const timer = setInterval(() => setElapsed(Math.floor((Date.now() - start) / 1000)), 1000);
  onCleanup(() => clearInterval(timer));
  return (
    <Show
      when={props.waiting || elapsed() >= 5}
      fallback={
        <>
          <div class="flex items-center gap-2" aria-hidden="true">
            <span class="loading-dot" />
            <span class="loading-dot" style={{ 'animation-delay': '0.3s' }} />
            <span class="loading-dot" style={{ 'animation-delay': '0.6s' }} />
          </div>
          <p role="status">Connecting to OpenCode...</p>
        </>
      }
    >
      <div class="server-status-content">
        <ServiceHeading
          icon={statusIcons.clock}
          tone="waiting"
          title={props.waiting ? 'Waiting for another window' : 'Connecting to OpenCode...'}
          description={
            props.waiting
              ? 'OpenCode is starting in another VS Code window. This window will connect as soon as it’s ready.'
              : 'You can keep working in the editor. Chat will open here when OpenCode is ready.'
          }
        />
        <Show
          when={props.waiting}
          fallback={<p class="text-vscode-muted">Still connecting · {elapsed()} seconds</p>}
        >
          <div class="setup-card">
            <strong>If startup seems stuck</strong>
            <p>Check the other window for a prompt. Save your work there before reloading it.</p>
          </div>
        </Show>
        <button type="button" class="setup-link" onClick={showOutput}>
          Show connection log
        </button>
      </div>
    </Show>
  );
}

const serverStatus = () => defaultAppState.state.serverStatus;

/** Older hosts may send only the message. */
function inferDetail(message: string): ServerErrorDetail {
  if (message.includes('not found at the configured path')) {
    return { kind: 'cli-path-invalid', settingId: 'varro.server.command' };
  }
  if (message.includes('OpenCode CLI not found')) return { kind: 'cli-missing' };
  if (message.startsWith(OPENCODE_UPDATE_REQUIRED_PREFIX)) {
    return { kind: 'update-required', suggestedCommand: OPENCODE_UPGRADE_COMMAND };
  }
  return { kind: 'generic' };
}

export function ServerStatus() {
  const waitingForWindow = () => {
    const status = serverStatus();
    return status.state === 'starting' && status.waitingForWindow === true;
  };
  const message = () => {
    const status = serverStatus();
    return status.state === 'error' ? status.message.trim() : '';
  };
  const detail = createMemo<ServerErrorDetail>(() => {
    const status = serverStatus();
    return status.state === 'error'
      ? (status.detail ?? inferDetail(message()))
      : { kind: 'generic' };
  });

  return (
    <div class="server-status-surface">
      <Show when={serverStatus().state === 'starting'}>
        <Connecting waiting={waitingForWindow()} />
      </Show>
      <Show when={serverStatus().state === 'stopped'}>
        <div role="status" aria-label="Detecting OpenCode server">
          <Show when={defaultAppState.state.emptyStateLogoUri}>
            <img
              class="server-status-detecting-logo animate-pulse-soft"
              src={defaultAppState.state.emptyStateLogoUri}
              alt="Varro"
            />
          </Show>
        </div>
      </Show>
      <Show when={serverStatus().state === 'error'}>
        <Switch fallback={<FailureState message={message()} detail={detail()} />}>
          <Match when={detail().kind === 'cli-missing'}>
            <OpenCodeSetup detail={detail()} />
          </Match>
          <Match when={detail().kind === 'cli-path-invalid'}>
            <div class="server-status-content">
              <ServiceHeading
                icon={folderIcon}
                tone="warning"
                title="Can’t find OpenCode"
                description="The saved path no longer points to an OpenCode file. If you moved it, choose its new location."
              />
              <Show when={detail().configuredCommand}>
                <SetupCommand label="Saved path" text={detail().configuredCommand ?? ''} path />
              </Show>
              <button
                type="button"
                class="server-status-action-button"
                onClick={() => setupAction('choose')}
              >
                Choose OpenCode file <UiIcon source={folderIcon} />
              </button>
              <button type="button" class="setup-link" onClick={() => setupAction('automatic')}>
                Use automatic detection
              </button>
              <div class="server-status-recovery-actions">
                <button type="button" onClick={() => openSettings('varro.server.command')}>
                  Open Settings
                </button>
                <button type="button" onClick={showOutput}>
                  Show Output
                </button>
              </div>
              <Details message={message()} />
            </div>
          </Match>
          <Match
            when={
              detail().kind === 'update-required' ||
              detail().kind === 'update-blocked' ||
              detail().kind === 'update-failed'
            }
          >
            <UpdateState message={message()} detail={detail()} />
          </Match>
        </Switch>
      </Show>
    </div>
  );
}

function UpdateState(props: { message: string; detail: ServerErrorDetail }) {
  const waiting = () => props.detail.blockedBy === 'active-sessions';
  const locked = () =>
    props.detail.cause === 'windows-file-locked' ||
    props.message.includes('Windows could not replace opencode.exe');
  const failed = () => props.detail.kind === 'update-failed';
  const command = () => {
    const { blockedBy, suggestedCommand, kind } = props.detail;
    if ((kind === 'update-blocked' || blockedBy) && blockedBy !== 'auto-update-disabled') return;
    if (failed() && suggestedCommand === OPENCODE_UPGRADE_COMMAND) return;
    return suggestedCommand;
  };
  const description = () => {
    if (waiting())
      return 'OpenCode still has active sessions. Varro left them running so they can finish.';
    if (locked())
      return 'Windows could not replace opencode.exe because it is still running. Let active work finish, then close other Varro windows and OpenCode terminals.';
    const message = props.message
      .replace(OPENCODE_UPDATE_REQUIRED_PREFIX, '')
      .trim()
      .replace(
        /(Varro requires OpenCode \S+ or newer), but the (?:installed CLI|running server) is \S+\./,
        '$1.'
      );
    if (props.detail.blockedBy === 'auto-update-disabled' && command()) {
      const version =
        props.detail.required ?? message.match(/requires OpenCode (\S+) or newer/)?.[1];
      return `${version ? `Varro requires OpenCode ${version} or newer. ` : ''}You can update once and keep automatic updates off.`;
    }
    if (props.detail.blockedBy === 'auto-start-disabled')
      return 'Update OpenCode on the server host, then restart it there and reconnect.';
    if (failed()) {
      return (
        message
          .replace(/^.*?The automatic update failed\.\s*/, '')
          .replace(/Update it manually with: .+$/, '')
          .trim() || 'Check the update log for the cause before trying again.'
      );
    }
    return message.replace(/ Run ".*", stop any running OpenCode server.*$/, '');
  };
  return (
    <div class="server-status-content">
      <ServiceHeading
        icon={waiting() ? statusIcons.clock : statusIcons.download}
        tone={waiting() ? 'waiting' : 'warning'}
        title={
          waiting()
            ? 'Update on hold'
            : locked()
              ? 'Windows can’t update OpenCode'
              : failed()
                ? 'OpenCode update failed'
                : 'OpenCode needs an update'
        }
        description={description()}
      />
      <Show when={waiting()}>
        <div class="setup-card">
          <strong>When the sessions finish</strong>
          <p>Choose Check again to retry the update. Varro checks for running sessions first.</p>
        </div>
        <button type="button" class="server-status-action-button" onClick={restartServer}>
          Check again
        </button>
      </Show>
      <Show when={command()}>
        {(text) => (
          <>
            <SetupCommand
              label={
                props.detail.installMethod
                  ? `Installed with ${describeInstallMethod(props.detail.installMethod)}`
                  : 'Manual update'
              }
              text={text()}
            />
            <Show when={supportsTerminals()}>
              <button
                type="button"
                class="server-status-action-button"
                onClick={() =>
                  postMessage({
                    type: 'terminal/run',
                    payload: { command: text(), title: 'OpenCode Update' },
                  })
                }
              >
                Run update in terminal <UiIcon source={terminalIcon} />
              </button>
            </Show>
            <p class="text-vscode-muted">
              {locked()
                ? supportsTerminals()
                  ? 'Close the update terminal when it finishes so Varro can start OpenCode again.'
                  : 'When the manual update finishes, select Restart OpenCode.'
                : 'When the command finishes, restart OpenCode to use the new version.'}
            </p>
          </>
        )}
      </Show>
      <div class="server-status-recovery-actions">
        <Show when={!waiting()}>
          <button type="button" onClick={restartServer}>
            Restart OpenCode
          </button>
        </Show>
        <Show when={!waiting() && props.detail.settingId}>
          <button
            type="button"
            onClick={() => openSettings(props.detail.settingId ?? 'varro.server')}
          >
            Open Settings
          </button>
        </Show>
        <button type="button" onClick={showOutput}>
          Show update log
        </button>
      </div>
      <Show when={!waiting()}>
        <Details message={props.message} />
      </Show>
    </div>
  );
}

function FailureState(props: { message: string; detail: ServerErrorDetail }) {
  const port = () => /failed to bind (?:local server )?port|EADDRINUSE/i.test(props.message);
  const disk = () => /disk is full|no space left on device/i.test(props.message);
  const title = () => {
    if (port()) return 'OpenCode couldn’t start';
    switch (props.detail.kind) {
      case 'server-crashed':
        return 'OpenCode stopped';
      case 'server-unresponsive':
        return 'OpenCode is not responding';
      case 'server-not-starting':
        return 'OpenCode is not starting';
      default:
        return 'OpenCode is unavailable';
    }
  };
  const description = () => {
    if (port())
      return 'OpenCode couldn’t use its local port. Check the port setting, then try again.';
    if (disk())
      return 'OpenCode reported that the disk is full. Free some space on the computer running OpenCode.';
    return props.message.replace('. The server', '.\nThe server');
  };
  return (
    <div class="server-status-content">
      <ServiceHeading
        icon={statusIcons.warningCircle}
        tone="error"
        title={title()}
        description={description()}
      />
      <Show when={port()}>
        <div class="setup-card">
          <strong>What to check</strong>
          <p>
            If you chose a port, make sure it’s available. Leave it empty to let Varro choose one.
            Reload the window after changing it.
          </p>
        </div>
        <button
          type="button"
          class="server-status-action-button"
          onClick={() => openSettings('varro.server.port')}
        >
          Open port setting
        </button>
      </Show>
      <Show when={props.detail.retrying}>
        <div class="setup-card" role="status">
          {props.detail.kind === 'server-unresponsive'
            ? 'Waiting for OpenCode to respond. Varro will reconnect automatically.'
            : 'Trying to restart automatically'}
        </div>
      </Show>
      <Show when={!port()}>
        <button
          type="button"
          class="server-status-action-button"
          onClick={() => (props.detail.retrying ? showOutput() : restartServer())}
        >
          {props.detail.retrying ? 'Show Output' : 'Restart OpenCode'}
        </button>
      </Show>
      <div class="server-status-recovery-actions">
        <Show when={port() && !props.detail.retrying}>
          <button type="button" onClick={restartServer}>
            Retry startup
          </button>
        </Show>
        <Show when={!port()}>
          <button type="button" onClick={() => openSettings('varro.server')}>
            Open Settings
          </button>
        </Show>
        <Show when={port() || !props.detail.retrying}>
          <button type="button" onClick={showOutput}>
            Show Output
          </button>
        </Show>
      </div>
      <Show when={port() || disk()}>
        <Details message={props.message} />
      </Show>
    </div>
  );
}
