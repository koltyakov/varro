import { storePath } from '@solidjs/signals';
import clockRestartIcon from 'iconoir/icons/clock-rotate-right.svg';
import restartIcon from 'iconoir/icons/restart.svg';
import { For, Show, createSignal, onCleanup } from 'solid-js';
import { getLeafPathName } from '../../shared/path-display';
import { postMessage } from '../lib/bridge';
import { defaultAppState } from '../lib/state';
import { folderIcon, warningTriangleIcon, xmarkIcon } from '../lib/ui-icons';
import { UiIcon } from './UiIcon';

const RECHECK_INTERVAL_MS = 3000;
const blockers = () => defaultAppState.state.restartBlocked;
let nextCheckId = 1;

/** Only abbreviate a conventional home prefix shared with this workspace. */
function displayPath(path: string) {
  const workspace = defaultAppState.state.editorContext.workspacePath;
  const prefix = workspace?.match(/^\/(?:Users|home)\/[^/]+\//)?.[0];
  return prefix && path.startsWith(prefix) ? `~/${path.slice(prefix.length)}` : path;
}

/** Offers line breaks after path separators so long paths wrap between segments. */
function PathText(props: { path: string }) {
  const segments = () => displayPath(props.path).split(/(?<=[/\\])/);
  return (
    <For each={segments()}>
      {(segment, index) => (
        <>
          <Show when={index() > 0}>
            <wbr />
          </Show>
          {segment}
        </>
      )}
    </For>
  );
}

function ActiveProjects() {
  return (
    <ul class="restart-projects" aria-label="Running sessions by directory">
      <For each={blockers()?.directories ?? []}>
        {(row) => (
          <li>
            <UiIcon source={folderIcon} width={18} height={18} />
            <strong>{row.directory ? getLeafPathName(row.directory) : 'Unknown directory'}</strong>
            <Show when={row.directory}>
              {(path) => (
                <span class="restart-path" title={path()}>
                  <PathText path={path()} />
                </span>
              )}
            </Show>
            <span class="restart-count">
              {row.sessionCount} {row.sessionCount === 1 ? 'session' : 'sessions'}
            </span>
          </li>
        )}
      </For>
    </ul>
  );
}

export function RestartBlocked() {
  const [phase, setPhase] = createSignal<'waiting' | 'confirming' | 'restarting'>('waiting');
  const confirming = () => phase() === 'confirming';
  const restarting = () => phase() === 'restarting';
  const count = () => blockers()?.totalSessionCount ?? 0;
  const sessions = () =>
    count() === 1
      ? 'the last session'
      : count() === 2
        ? 'both sessions'
        : `all ${count()} sessions`;
  let cancelButton!: HTMLButtonElement;
  let forceButton!: HTMLButtonElement;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let forceResetTimer: ReturnType<typeof setTimeout> | undefined;

  const scheduleCheck = () => {
    timer = setTimeout(() => {
      if (!restarting() && document.visibilityState === 'visible') {
        postMessage({ type: 'server/restart/check', payload: { checkId: nextCheckId++ } });
      }
      scheduleCheck();
    }, RECHECK_INTERVAL_MS);
  };
  scheduleCheck();
  onCleanup(() => {
    clearTimeout(timer);
    clearTimeout(forceResetTimer);
  });

  const close = () => defaultAppState.setState(storePath('restartBlocked', null));
  const keepWaiting = () => {
    setPhase('waiting');
    forceButton.focus();
  };
  const requestForceRestart = (event: MouseEvent) => {
    // A double click on the link must not also activate the confirmation.
    if (event.detail > 1 || restarting()) return;
    if (!confirming()) {
      setPhase('confirming');
      cancelButton.focus();
      return;
    }
    setPhase('restarting');
    postMessage({ type: 'server/restart', payload: { force: true } });
    forceResetTimer = setTimeout(() => setPhase('waiting'), 5000);
  };

  return (
    <section
      class="server-status-surface restart-panel"
      aria-labelledby="restart-title"
      onKeyDown={(event) => {
        if (confirming() && event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          keepWaiting();
        }
      }}
    >
      <div class="restart-content">
        <div>
          <div class="restart-heading">
            <span class="restart-symbol" data-warning={confirming() ? 'true' : undefined}>
              <UiIcon
                source={
                  confirming() ? warningTriangleIcon : restarting() ? restartIcon : clockRestartIcon
                }
                width={21}
                height={21}
              />
            </span>
            <h2 id="restart-title">
              {confirming()
                ? 'Force restart OpenCode?'
                : restarting()
                  ? 'Restarting OpenCode'
                  : 'Waiting to restart OpenCode'}
            </h2>
            <Show when={phase() === 'waiting'}>
              <button
                type="button"
                class="restart-close"
                aria-label="Close restart status"
                title="Cancel restart"
                onClick={close}
              >
                <UiIcon source={xmarkIcon} width={17} height={17} />
              </button>
            </Show>
          </div>
          <p id="restart-description" aria-live="polite" aria-atomic="true">
            {confirming()
              ? `Restarting now may interrupt ${sessions()}. Keep waiting to let ${count() === 1 ? 'it' : 'them'} finish.`
              : restarting()
                ? 'Varro will reconnect when OpenCode is ready.'
                : `Keep this view visible. OpenCode will restart when ${sessions()} ${count() === 1 ? 'finishes' : 'finish'}.`}
          </p>
        </div>
        <Show when={!restarting()}>
          <ActiveProjects />
        </Show>
        <Show when={!confirming()}>
          <p class="restart-activity" role="status">
            <span class="restart-spinner motion-safe:animate-spin" aria-hidden="true" />
            {restarting() ? 'Restarting…' : `Checking every ${RECHECK_INTERVAL_MS / 1000} seconds`}
          </p>
        </Show>
        <Show when={!restarting()}>
          <div class="restart-actions">
            <button
              ref={(button) => {
                cancelButton = button;
              }}
              type="button"
              class="restart-cancel"
              onClick={() => (confirming() ? keepWaiting() : close())}
            >
              {confirming() ? 'Keep waiting' : 'Cancel restart'}
            </button>
            <button
              ref={(button) => {
                forceButton = button;
              }}
              type="button"
              class={confirming() ? 'restart-confirm' : 'restart-force'}
              aria-describedby={confirming() ? 'restart-description' : undefined}
              onClick={requestForceRestart}
            >
              <Show when={confirming()}>
                <UiIcon source={restartIcon} width={16} height={16} />
              </Show>
              Force restart
            </button>
          </div>
        </Show>
      </div>
    </section>
  );
}
