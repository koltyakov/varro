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
  searchIcon,
  terminalIcon,
} from '../lib/ui-icons';
import { CopyIconButton } from './CopyIconButton';
import { UiIcon } from './UiIcon';

export function setupAction(action: SetupAction) {
  postMessage({ type: 'server/setup', payload: { action } });
}

export function SetupLink(props: { url: string; label: string; primary?: boolean }) {
  return (
    <button
      type="button"
      class={props.primary ? 'server-status-action-button' : 'setup-link'}
      onClick={() => postMessage({ type: 'vscode/open-external', payload: { url: props.url } })}
    >
      {props.label} <UiIcon source={openNewWindowIcon} width={13} height={13} />
    </button>
  );
}

export function SetupStep(props: { connect?: boolean; back?: () => void }) {
  return (
    <div class="setup-step" data-step={props.connect ? 'connect' : 'install'}>
      <span>{props.connect ? '2 of 2 / Connect' : '1 of 2 / Install'}</span>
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
  hint?: string;
}) {
  return (
    <div class="server-status-command setup-card">
      <strong class="flex items-center gap-2">
        <UiIcon source={props.path ? folderIcon : terminalIcon} width={16} height={16} />
        {props.label}
      </strong>
      <div
        class="server-status-command-field"
        role="group"
        aria-label={props.path ? props.label : `${props.label} command`}
      >
        <pre class="server-status-command-text" title={props.text}>
          {props.text}
        </pre>
        <CopyIconButton text={props.text} label={props.path ? 'path' : 'command'} />
      </div>
      <Show when={props.hint}>
        <p>{props.hint}</p>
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
      <UiIcon source={searchIcon} width={24} height={24} class="text-vscode-accent" />
      <h2>{checking() ? 'Looking for OpenCode...' : 'Still can’t find OpenCode'}</h2>
      <p>
        Watch the install in the <strong>OpenCode Install</strong> terminal. You can keep working
        while it runs.
      </p>
      <div class="setup-card" role="status">
        <strong>
          {checking() ? 'Checking for OpenCode here' : 'Automatic checks have stopped'}
        </strong>
        <p>
          {checking()
            ? 'Next, we’ll check which models are ready.'
            : 'When the install finishes, check again or choose the installed file.'}
        </p>
      </div>
      <button
        type="button"
        class="server-status-action-button"
        onClick={() => setupAction('show-terminal')}
      >
        Show terminal <UiIcon source={terminalIcon} />
      </button>
      <button type="button" class="setup-link" onClick={() => setupAction('check')}>
        Check again
      </button>
      <button type="button" class="setup-link" onClick={props.locate}>
        Choose an installed copy
      </button>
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
            <h2>Connect to OpenCode</h2>
            <p>
              This window connects to a server you manage. Install and start OpenCode on the server
              host or inside its container.
            </p>
            <button
              type="button"
              class="server-status-action-button"
              onClick={() => postMessage({ type: 'server/restart' })}
            >
              Try connecting again
            </button>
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
            <h2>Ask about your code</h2>
            <p>
              Find where a feature starts or get help making sense of an unfamiliar file in VS Code.
            </p>
            <div class="setup-card">
              <span class="setup-label">Example chat</span>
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
            <button
              type="button"
              class="server-status-action-button"
              onClick={() => setStep('install')}
            >
              Set up OpenCode <span aria-hidden="true">→</span>
            </button>
            <button type="button" class="setup-link" onClick={() => setStep('locate')}>
              I already have OpenCode
            </button>
          </Match>
          <Match when={step() === 'locate'}>
            <UiIcon source={folderIcon} width={24} height={24} class="text-vscode-accent" />
            <h2>Help Varro find OpenCode</h2>
            <p>
              Varro couldn’t find OpenCode in this window. If you already installed it, point Varro
              to the file.
            </p>
            <div class="setup-card">
              <strong>{location()}</strong>
              <p>
                Select {windows() ? 'opencode.exe' : 'opencode or opencode2'} on this host.{' '}
                {host()?.remote
                  ? 'Varro will use it in this window and help you save it in Remote Settings.'
                  : 'Varro will save its location in Settings.'}
              </p>
            </div>
            <button type="button" class="server-status-action-button" onClick={choose}>
              {windows() ? 'Choose opencode.exe' : 'Choose OpenCode file'}{' '}
              <UiIcon source={folderIcon} />
            </button>
            <button type="button" class="setup-link" onClick={() => setupAction('check')}>
              Check again
            </button>
            <Show when={props.detail.searchedPaths?.length}>
              <details>
                <summary>Show search details</summary>
                <pre class="server-status-reason">{props.detail.searchedPaths?.join('\n')}</pre>
              </details>
            </Show>
          </Match>
          <Match when={step() === 'checking'}>
            <CheckingInstall locate={() => setStep('locate')} />
          </Match>
          <Match when={windows()}>
            <h2>Get OpenCode for Windows</h2>
            <p>
              You need the command-line tool.{' '}
              {host()?.remote
                ? 'Download and unzip it on the remote Windows host.'
                : 'Download and unzip it on this computer.'}
            </p>
            <div class="setup-card">
              <strong>
                OpenCode v2 · Windows {host()?.arch === 'arm64' ? 'ARM64' : host()?.arch}
              </strong>
              <p>ZIP file from opencode.ai</p>
              <SetupLink label="Download OpenCode" primary url={download()} />
            </div>
            <ol class="list-decimal space-y-2 pl-5">
              <li>Unzip the download into a folder you want to keep.</li>
              <li>
                Choose <code>opencode.exe</code> below to{' '}
                {host()?.remote ? 'use it in this window' : 'save its location in Settings'}.
              </li>
            </ol>
            <button type="button" class="setup-link" onClick={choose}>
              <UiIcon source={folderIcon} /> Choose opencode.exe
            </button>
            <SetupLink label="Other Windows downloads" url={OPENCODE_INSTALL_DOCS_URL} />
          </Match>
          <Match when={step() === 'install'}>
            <h2>Install OpenCode</h2>
            <p>
              {wsl()
                ? 'Install OpenCode inside WSL, even if you have it on Windows.'
                : !supportsTerminals()
                  ? 'Run this command in a terminal on the computer that hosts this project.'
                  : host()?.remote
                    ? 'Install OpenCode on the remote host using this window’s terminal.'
                    : 'Use the VS Code terminal to install OpenCode on this computer.'}
            </p>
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
              <button type="button" class="server-status-action-button" onClick={install}>
                Run install in terminal <UiIcon source={terminalIcon} />
              </button>
            </Show>
            <SetupLink label="Other ways to install" url={OPENCODE_INSTALL_DOCS_URL} />
            <p class="text-vscode-muted">
              {supportsTerminals()
                ? 'When the command finishes, come back here. Varro will check for OpenCode.'
                : 'When the command finishes, come back here and choose Check again.'}
            </p>
            <button type="button" class="setup-link" onClick={() => setupAction('check')}>
              Check again
            </button>
          </Match>
        </Switch>
      </Show>
    </div>
  );
}
