import arrowRightIcon from 'iconoir/icons/arrow-right.svg';
import serverIcon from 'iconoir/icons/server.svg';
import windowsIcon from 'iconoir/icons/windows.svg';
import { Match, Show, Switch, createSignal, onCleanup } from 'solid-js';
import {
  OPENCODE_INSTALL_COMMAND,
  OPENCODE_INSTALL_DOCS_URL,
  OPENCODE_SCRIPT_INSTALL_COMMAND,
} from '../../shared/opencode-install';
import type { ServerErrorDetail, SetupAction } from '../../shared/protocol';
import flight from '../assets/onboarding-flight.svg';
import { supportsTerminals } from '../host/extensions';
import { postMessage } from '../lib/bridge';
import { state } from '../lib/state';
import {
  folderIcon,
  navArrowLeftIcon,
  openNewWindowIcon,
  refreshIcon,
  searchIcon,
  terminalIcon,
} from '../lib/ui-icons';
import { CopyIconButton } from './CopyIconButton';
import { ServiceAction, ServiceActivity, ServiceDetails, ServiceHeading } from './ServiceStatus';
import { UiIcon } from './UiIcon';

export function setupAction(action: SetupAction) {
  postMessage({ type: 'server/setup', payload: { action } });
}

export function SetupLink(props: { url: string; label: string; primary?: boolean }) {
  return (
    <ServiceAction
      icon={openNewWindowIcon}
      variant={props.primary ? 'primary' : 'link'}
      onClick={() => postMessage({ type: 'vscode/open-external', payload: { url: props.url } })}
    >
      {props.label}
    </ServiceAction>
  );
}

export function SetupStep(props: { connect?: boolean; back?: () => void }) {
  return (
    <div class="setup-step">
      <span>
        <b>{props.connect ? '2 of 2' : '1 of 2'}</b> {props.connect ? 'Connect' : 'Install'}
      </span>
      <Show when={props.back}>
        <button type="button" onClick={() => props.back?.()}>
          <UiIcon source={navArrowLeftIcon} width={12} height={12} /> Back
        </button>
      </Show>
    </div>
  );
}

export function SetupCommand(props: {
  label: string;
  text: string;
  path?: boolean;
  compact?: boolean;
  hint?: string;
}) {
  return (
    <div class="server-status-command">
      <Show when={!props.compact}>
        <strong class="flex items-center gap-2">
          <UiIcon source={props.path ? folderIcon : terminalIcon} width={16} height={16} />
          {props.label}
        </strong>
      </Show>
      <div
        class="server-status-command-field"
        role="group"
        aria-label={props.path ? props.label : `${props.label} command`}
      >
        <Show when={props.compact}>
          <UiIcon source={terminalIcon} width={16} />
        </Show>
        <pre class="server-status-command-text" title={props.text}>
          {props.text}
        </pre>
        <CopyIconButton text={props.text} label={props.path ? 'path' : 'command'} />
      </div>
      <Show when={props.hint}>
        <p class="service-hint">{props.hint}</p>
      </Show>
    </div>
  );
}

function CheckingInstall(props: { locate: () => void }) {
  const [checking, setChecking] = createSignal(true);
  // Bound installation checks to this visit. Never submit the install command again.
  const deadline = Date.now() + 120_000;
  const timer = setInterval(() => {
    if (Date.now() >= deadline) {
      clearInterval(timer);
      setChecking(false);
    } else if (document.visibilityState === 'visible') setupAction('detect');
  }, 3000);
  onCleanup(() => clearInterval(timer));
  return (
    <>
      <ServiceHeading
        icon={searchIcon}
        tone={checking() ? 'waiting' : 'warning'}
        title={checking() ? 'Looking for OpenCode...' : 'Still can’t find OpenCode'}
        description={
          <>
            Watch the install in the <strong>OpenCode Install</strong> terminal. You can keep
            working while it runs.
          </>
        }
      />
      <Show
        when={checking()}
        fallback={
          <p class="service-hint" role="status">
            Automatic checks have stopped. When the install finishes, check again or choose the
            installed file.
          </p>
        }
      >
        <ServiceActivity>Checking for OpenCode every 3 seconds</ServiceActivity>
      </Show>
      <ServiceAction icon={terminalIcon} onClick={() => setupAction('show-terminal')}>
        Show terminal
      </ServiceAction>
      <div class="server-status-recovery-actions">
        <ServiceAction variant="link" icon={refreshIcon} onClick={() => setupAction('check')}>
          Check again
        </ServiceAction>
        <ServiceAction variant="link" icon={folderIcon} onClick={props.locate}>
          Choose an installed copy
        </ServiceAction>
      </div>
    </>
  );
}

type Step = 'welcome' | 'install' | 'locate' | 'checking';

export function OpenCodeSetup(props: { detail: ServerErrorDetail }) {
  const [step, setStep] = createSignal<Step>('welcome');
  const host = () => props.detail.installHost;
  const windows = () => host()?.platform === 'win32';
  const wsl = () => host()?.remote === 'wsl' || !!host()?.distribution;
  const location = () => {
    const platform = windows()
      ? 'Windows'
      : host()?.platform === 'darwin'
        ? 'macOS'
        : host()?.platform === 'linux'
          ? 'Linux'
          : 'This computer';
    if (wsl()) return host()?.distribution ? `WSL · ${host()?.distribution}` : 'WSL';
    return host()?.remote ? `${platform} · ${host()?.remote}` : platform;
  };
  const download = () => {
    const arch = host()?.arch;
    return arch === 'x64' || arch === 'arm64'
      ? `https://opencode.ai/update/api/latest/cli/opencode/opencode-windows-${arch}.zip`
      : OPENCODE_INSTALL_DOCS_URL;
  };
  const command = () =>
    host()?.hasNpm === false ? OPENCODE_SCRIPT_INSTALL_COMMAND : OPENCODE_INSTALL_COMMAND;
  const choose = () => setupAction('choose');
  const install = () => {
    const text = command();
    if (windows()) return;
    postMessage({ type: 'terminal/run', payload: { command: text, title: 'OpenCode Install' } });
    setStep('checking');
  };
  return (
    <div class="server-status-content">
      <Show
        when={!host()?.attachOnly}
        fallback={
          <>
            <ServiceHeading
              icon={serverIcon}
              title="Connect to OpenCode"
              description="This window connects to a server you manage. Install and start OpenCode on the server host or inside its container."
            />
            <ServiceAction
              icon={refreshIcon}
              onClick={() => postMessage({ type: 'server/restart' })}
            >
              Try connecting again
            </ServiceAction>
            <SetupLink label="Install instructions" url={OPENCODE_INSTALL_DOCS_URL} />
          </>
        }
      >
        <Show when={step() !== 'welcome'}>
          <SetupStep back={() => setStep(step() === 'checking' ? 'install' : 'welcome')} />
        </Show>
        <Switch>
          <Match when={step() === 'welcome'}>
            <img src={flight} alt="" class="setup-flight" />
            <ServiceHeading
              title="Ask about your code"
              description="Find where a feature starts or get help making sense of an unfamiliar file in VS Code."
            />
            <div class="setup-chat" role="group" aria-label="Example chat">
              <p class="setup-example">Where does this app start?</p>
              <div class="flex items-start gap-2">
                <Show when={state.emptyStateLogoUri}>
                  <img src={state.emptyStateLogoUri} width="16" alt="" />
                </Show>
                <p>
                  Start in <code>src/main.ts</code>. It loads <code>App.vue</code> and mounts it on
                  the page.
                </p>
              </div>
            </div>
            <p>
              <strong>OpenCode</strong> is the coding assistant behind this chat. Install it here,
              then try a free model if one is available.
            </p>
            <ServiceAction icon={arrowRightIcon} onClick={() => setStep('install')}>
              Set up OpenCode
            </ServiceAction>
            <ServiceAction icon={folderIcon} variant="link" onClick={() => setStep('locate')}>
              I already have OpenCode
            </ServiceAction>
          </Match>
          <Match when={step() === 'locate'}>
            <ServiceHeading
              icon={folderIcon}
              title="Help Varro find OpenCode"
              description="Varro couldn’t find OpenCode in this window. If you already installed it, point Varro to the file."
            />
            <div class="setup-card">
              <strong>{location()}</strong>
              <p>
                Select {windows() ? 'opencode.exe' : 'opencode or opencode2'} on this host.{' '}
                {host()?.remote
                  ? 'Varro will use it in this window and help you save it in Remote Settings.'
                  : 'Varro will save its location in Settings.'}
              </p>
            </div>
            <ServiceAction icon={folderIcon} onClick={choose}>
              {windows() ? 'Choose opencode.exe' : 'Choose OpenCode file'}
            </ServiceAction>
            <div class="server-status-recovery-actions">
              <ServiceAction variant="link" icon={refreshIcon} onClick={() => setupAction('check')}>
                Check again
              </ServiceAction>
              <Show when={props.detail.searchedPaths?.length}>
                <ServiceDetails
                  label="Show search details"
                  message={props.detail.searchedPaths?.join('\n') ?? ''}
                />
              </Show>
            </div>
          </Match>
          <Match when={step() === 'checking'}>
            <CheckingInstall locate={() => setStep('locate')} />
          </Match>
          <Match when={windows()}>
            <ServiceHeading
              icon={windowsIcon}
              title="Get OpenCode for Windows"
              description={
                host()?.remote
                  ? 'Download and unzip the command-line tool on the remote Windows host.'
                  : 'Download and unzip the command-line tool on this computer.'
              }
            />
            <div class="setup-card">
              <strong>
                OpenCode v2 · Windows {host()?.arch === 'arm64' ? 'ARM64' : host()?.arch}
              </strong>
              <p>ZIP file from opencode.ai</p>
            </div>
            <SetupLink label="Download OpenCode" primary url={download()} />
            <ol class="list-decimal space-y-2 pl-5">
              <li>Unzip the download into a folder you want to keep.</li>
              <li>
                Choose <code>opencode.exe</code> below to{' '}
                {host()?.remote ? 'use it in this window' : 'save its location in Settings'}.
              </li>
            </ol>
            <div class="server-status-recovery-actions">
              <ServiceAction variant="link" icon={folderIcon} onClick={choose}>
                Choose opencode.exe
              </ServiceAction>
              <SetupLink label="Other Windows downloads" url={OPENCODE_INSTALL_DOCS_URL} />
            </div>
          </Match>
          <Match when={step() === 'install'}>
            <ServiceHeading
              icon={terminalIcon}
              title="Install OpenCode"
              description={
                wsl()
                  ? 'Install OpenCode inside WSL, even if you have it on Windows.'
                  : !supportsTerminals()
                    ? 'Run this command in a terminal on the computer that hosts this project.'
                    : host()?.remote
                      ? 'Install OpenCode on the remote host using this window’s terminal.'
                      : 'Use the VS Code terminal to install OpenCode on this computer.'
              }
            />
            <SetupCommand
              label={location()}
              text={command()}
              hint={
                host()?.hasNpm === false
                  ? 'This downloads and runs the official installer. It requires curl and bash.'
                  : 'This adds OpenCode to your npm tools. --allow-scripts lets only OpenCode run its setup step, which npm 12 skips by default.'
              }
            />
            <Show when={supportsTerminals()}>
              <ServiceAction icon={terminalIcon} onClick={install}>
                Run install in terminal
              </ServiceAction>
            </Show>
            <p class="service-hint">
              {supportsTerminals()
                ? 'When the command finishes, come back here. Varro will check for OpenCode.'
                : 'When the command finishes, come back here and choose Check again.'}
            </p>
            <div class="server-status-recovery-actions">
              <SetupLink label="Other ways to install" url={OPENCODE_INSTALL_DOCS_URL} />
              <ServiceAction variant="link" icon={refreshIcon} onClick={() => setupAction('check')}>
                Check again
              </ServiceAction>
            </div>
          </Match>
        </Switch>
      </Show>
    </div>
  );
}
