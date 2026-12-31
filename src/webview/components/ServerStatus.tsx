import folderWarningIcon from 'iconoir/icons/folder-warning.svg';
import driveIcon from 'iconoir/icons/hard-drive.svg';
import journalIcon from 'iconoir/icons/journal-page.svg';
import linkErrorIcon from 'iconoir/icons/link-xmark.svg';
import windowIcon from 'iconoir/icons/multi-window.svg';
import networkIcon from 'iconoir/icons/network-left.svg';
import restartIcon from 'iconoir/icons/restart.svg';
import serverIcon from 'iconoir/icons/server-connection.svg';
import powerIcon from 'iconoir/icons/system-shut.svg';
import timerOffIcon from 'iconoir/icons/timer-off.svg';
import wifiOffIcon from 'iconoir/icons/wifi-off.svg';
import wifiWarningIcon from 'iconoir/icons/wifi-warning.svg';
import { Match, Show, Switch, createMemo, createSignal, onCleanup } from 'solid-js';
import { OPENCODE_UPDATE_REQUIRED_PREFIX } from '../../shared/opencode-compatibility';
import { describeInstallMethod, OPENCODE_UPGRADE_COMMAND } from '../../shared/opencode-install';
import type { ServerErrorDetail } from '../../shared/protocol';
import { supportsTerminals } from '../host/extensions';
import { postMessage } from '../lib/bridge';
import { defaultAppState } from '../lib/state';
import {
  clockIcon,
  downloadIcon,
  folderIcon,
  refreshIcon,
  searchIcon,
  settingsIcon,
  terminalIcon,
  warningCircleIcon,
} from '../lib/ui-icons';
import { OpenCodeSetup, SetupCommand, setupAction } from './OpenCodeSetup';
import {
  ServiceAction,
  ServiceActivity,
  ServiceDetails,
  ServiceHeading,
  ServiceLoading,
} from './ServiceStatus';

function restartServer() {
  postMessage({ type: 'server/restart' });
}

function showOutput() {
  postMessage({ type: 'vscode/show-output' });
}

function openSettings(query: string) {
  postMessage({ type: 'vscode/open-settings', payload: { query } });
}

function RecoveryActions(props: {
  settings?: string;
  restart?: string;
  log?: string;
  details?: string;
}) {
  return (
    <div class="server-status-recovery-actions">
      <Show when={props.restart}>
        <ServiceAction variant="link" icon={restartIcon} onClick={restartServer}>
          {props.restart}
        </ServiceAction>
      </Show>
      <Show when={props.settings}>
        {(setting) => (
          <ServiceAction variant="link" icon={settingsIcon} onClick={() => openSettings(setting())}>
            Open Settings
          </ServiceAction>
        )}
      </Show>
      <Show when={props.log}>
        <ServiceAction
          variant="link"
          icon={props.log === 'Show Output' ? terminalIcon : journalIcon}
          onClick={showOutput}
        >
          {props.log}
        </ServiceAction>
      </Show>
      <Show when={props.details !== undefined}>
        <ServiceDetails message={props.details ?? ''} />
      </Show>
    </div>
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
        <ServiceLoading>
          <span>Connecting to OpenCode...</span>
        </ServiceLoading>
      }
    >
      <div class="server-status-content">
        <ServiceHeading
          icon={props.waiting ? windowIcon : serverIcon}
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
          fallback={<ServiceActivity quiet>Still connecting · {elapsed()} seconds</ServiceActivity>}
        >
          <div class="setup-card">
            <strong>If startup seems stuck</strong>
            <p>Check the other window for a prompt. Save your work there before reloading it.</p>
          </div>
        </Show>
        <RecoveryActions log="Show connection log" />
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
    <div class={['server-status-surface', { 'is-loading': serverStatus().state !== 'error' }]}>
      <Show when={serverStatus().state === 'starting'}>
        <Connecting waiting={waitingForWindow()} />
      </Show>
      <Show when={serverStatus().state === 'stopped'}>
        <ServiceLoading
          ariaLabel="Detecting OpenCode server"
          above={
            <Show when={defaultAppState.state.emptyStateLogoUri}>
              <img
                class="server-status-detecting-logo animate-pulse-soft"
                src={defaultAppState.state.emptyStateLogoUri}
                alt="Varro"
              />
            </Show>
          }
        >
          <strong>Looking for OpenCode</strong>
        </ServiceLoading>
      </Show>
      <Show when={serverStatus().state === 'error'}>
        <Switch fallback={<FailureState message={message()} detail={detail()} />}>
          <Match when={detail().kind === 'cli-missing'}>
            <OpenCodeSetup detail={detail()} />
          </Match>
          <Match when={detail().kind === 'cli-path-invalid'}>
            <div class="server-status-content">
              <ServiceHeading
                icon={folderWarningIcon}
                tone="warning"
                title="Can’t find OpenCode"
                description="The saved path no longer points to an OpenCode file. If you moved it, choose its new location."
              />
              <Show when={detail().configuredCommand}>
                <SetupCommand label="Saved path" text={detail().configuredCommand ?? ''} path />
              </Show>
              <ServiceAction icon={folderIcon} onClick={() => setupAction('choose')}>
                Choose OpenCode file
              </ServiceAction>
              <ServiceAction
                variant="link"
                icon={searchIcon}
                onClick={() => setupAction('automatic')}
              >
                Use automatic detection
              </ServiceAction>
              <RecoveryActions
                settings="varro.server.command"
                log="Show Output"
                details={message()}
              />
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
  const timedOut = () => failed() && !locked() && props.detail.cause === 'timeout';
  const version = createMemo(() => {
    const { observed, required } = props.detail;
    if (!observed || !required) return;
    const match = /^(?:the (installed CLI|running server) is )?(v?\d+\.\d+\.\d+\S*)$/.exec(
      observed
    );
    if (!match) return;
    return {
      label: match[1] === 'running server' ? 'Running server' : 'Installed',
      value: match[2],
      required,
    };
  });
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
    if (timedOut())
      return 'Varro stopped waiting for the installer. Check the update log to see whether it finished before you restart OpenCode.';
    if (props.detail.kind === 'update-required' && version() && command())
      return 'Run the update in a terminal, then restart OpenCode when it finishes.';
    const message = props.message
      .replace(OPENCODE_UPDATE_REQUIRED_PREFIX, '')
      .trim()
      .replace(
        /(Varro requires OpenCode \S+ or newer), but the (?:installed CLI|running server) is \S+\./,
        '$1.'
      );
    if (props.detail.blockedBy === 'auto-update-disabled' && command()) {
      const minimum =
        props.detail.required ?? message.match(/requires OpenCode (\S+) or newer/)?.[1];
      return `${minimum && !version() ? `Varro requires OpenCode ${minimum} or newer. ` : ''}You can update once and keep automatic updates off.`;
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
        icon={
          waiting()
            ? clockIcon
            : timedOut()
              ? timerOffIcon
              : failed()
                ? warningCircleIcon
                : downloadIcon
        }
        tone={waiting() ? 'waiting' : failed() && !locked() ? 'error' : 'warning'}
        title={
          waiting()
            ? 'Update on hold'
            : locked()
              ? 'Windows can’t update OpenCode'
              : timedOut()
                ? 'Update timed out'
                : failed()
                  ? 'OpenCode update failed'
                  : props.detail.kind === 'update-required'
                    ? 'Update OpenCode'
                    : 'OpenCode needs an update'
        }
        description={description()}
      />
      <Show when={timedOut()}>
        <ServiceAction icon={journalIcon} onClick={showOutput}>
          Show update log
        </ServiceAction>
      </Show>
      <Show when={waiting()}>
        <div class="setup-card">
          <strong>When the sessions finish</strong>
          <p>Choose Check again to retry the update. Varro checks for running sessions first.</p>
        </div>
        <ServiceAction icon={refreshIcon} onClick={restartServer}>
          Check again
        </ServiceAction>
      </Show>
      <Show when={command()}>
        {(text) => (
          <>
            <div class={{ 'service-update-info': !!version() }}>
              <Show when={version()}>
                {(info) => (
                  <dl>
                    <div>
                      <dt>{info().label}</dt>
                      <dd>{info().value}</dd>
                    </div>
                    <div>
                      <dt>Required</dt>
                      <dd>{info().required} or newer</dd>
                    </div>
                  </dl>
                )}
              </Show>
              <SetupCommand
                compact={!!version() && !props.detail.installMethod}
                label={
                  props.detail.installMethod
                    ? `Installed with ${describeInstallMethod(props.detail.installMethod)}`
                    : 'Manual update'
                }
                text={text()}
              />
            </div>
            <Show when={supportsTerminals()}>
              <ServiceAction
                icon={terminalIcon}
                variant={timedOut() ? 'secondary' : 'primary'}
                onClick={() =>
                  postMessage({
                    type: 'terminal/run',
                    payload: { command: text(), title: 'OpenCode Update' },
                  })
                }
              >
                Run update in terminal
              </ServiceAction>
            </Show>
            <Show when={props.detail.kind !== 'update-required' || !version()}>
              <p class="service-hint">
                {locked()
                  ? supportsTerminals()
                    ? 'Close the update terminal when it finishes so Varro can start OpenCode again.'
                    : 'When the manual update finishes, select Restart OpenCode.'
                  : 'When the command finishes, restart OpenCode to use the new version.'}
              </p>
            </Show>
          </>
        )}
      </Show>
      <RecoveryActions
        restart={waiting() ? undefined : 'Restart OpenCode'}
        settings={waiting() ? undefined : props.detail.settingId}
        log={timedOut() ? undefined : 'Show update log'}
        details={waiting() ? undefined : props.message}
      />
    </div>
  );
}

function FailureState(props: { message: string; detail: ServerErrorDetail }) {
  const port = () => /failed to bind (?:local server )?port|EADDRINUSE/i.test(props.message);
  const disk = () => /disk is full|no space left on device/i.test(props.message);
  const heading = () => {
    if (port()) return { title: 'OpenCode couldn’t start', icon: networkIcon };
    switch (props.detail.kind) {
      case 'server-crashed':
        return {
          title: 'OpenCode stopped',
          icon: props.detail.retrying ? restartIcon : warningCircleIcon,
        };
      case 'server-unresponsive':
        return {
          title: 'OpenCode is not responding',
          icon: props.detail.retrying ? wifiWarningIcon : wifiOffIcon,
        };
      case 'server-not-starting':
        return { title: 'OpenCode is not starting', icon: powerIcon };
      default:
        return { title: 'OpenCode is unavailable', icon: linkErrorIcon };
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
        icon={disk() ? driveIcon : heading().icon}
        tone={props.detail.retrying ? 'warning' : 'error'}
        title={heading().title}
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
        <ServiceAction icon={settingsIcon} onClick={() => openSettings('varro.server.port')}>
          Open port setting
        </ServiceAction>
      </Show>
      <Show when={props.detail.retrying}>
        <ServiceActivity>
          {props.detail.kind === 'server-unresponsive'
            ? 'Waiting for OpenCode to respond. Varro will reconnect automatically.'
            : 'Trying to restart automatically'}
        </ServiceActivity>
      </Show>
      <Show when={!port()}>
        <ServiceAction
          icon={props.detail.retrying ? terminalIcon : restartIcon}
          onClick={() => (props.detail.retrying ? showOutput() : restartServer())}
        >
          {props.detail.retrying ? 'Show Output' : 'Restart OpenCode'}
        </ServiceAction>
      </Show>
      <RecoveryActions
        restart={port() && !props.detail.retrying ? 'Retry startup' : undefined}
        settings={port() ? undefined : 'varro.server'}
        log={port() || !props.detail.retrying ? 'Show Output' : undefined}
        details={port() || disk() ? props.message : undefined}
      />
    </div>
  );
}
