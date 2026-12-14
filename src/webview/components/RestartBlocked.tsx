import { storePath } from '@solidjs/signals';
import { For, Show, createSignal, onCleanup } from 'solid-js';
import { postMessage } from '../lib/bridge';
import { defaultAppState } from '../lib/state';
import { statusIcons } from '../lib/status-icons';
import { xmarkIcon } from '../lib/ui-icons';
import { UiIcon } from './UiIcon';

const RECHECK_INTERVAL_MS = 3000;

/** Offers line breaks after path separators so long paths wrap between segments. */
function PathText(props: { path: string }) {
  const segments = () => props.path.split(/(?<=[/\\])/);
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
const blockers = () => defaultAppState.state.restartBlocked;
let nextCheckId = 1;

export function RestartBlocked() {
  const [forcing, setForcing] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let forceResetTimer: ReturnType<typeof setTimeout> | undefined;

  const scheduleCheck = () => {
    timer = setTimeout(() => {
      if (document.visibilityState === 'visible') {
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

  const forceRestart = () => {
    setForcing(true);
    postMessage({ type: 'server/restart', payload: { force: true } });
    forceResetTimer = setTimeout(() => setForcing(false), 5000);
  };

  return (
    <div class="server-status-surface relative">
      <button
        type="button"
        class="chat-image-preview-close server-status-close"
        aria-label="Close restart status"
        title="Close"
        onClick={() => defaultAppState.setState(storePath('restartBlocked', null))}
      >
        <UiIcon source={xmarkIcon} width={14} height={14} />
      </button>

      <div class="server-status-content">
        <UiIcon
          source={statusIcons.clock}
          class="h-6 w-6 shrink-0 text-vscode-accent"
          width={24}
          height={24}
        />

        <div class="w-full">
          <h2>Waiting to restart OpenCode</h2>
          <p class="mt-2">
            {blockers()?.totalSessionCount ?? 0}{' '}
            {(blockers()?.totalSessionCount ?? 0) === 1 ? 'session is' : 'sessions are'} still
            running. Keep this view open and visible. Varro will check again and restart OpenCode
            when they finish.
          </p>
        </div>

        <div class="setup-card" aria-label="Running sessions by directory">
          <span class="setup-label">Active sessions</span>
          <For each={blockers()?.directories ?? []}>
            {(row) => (
              <div class="flex items-center gap-3">
                <div class="min-w-0 flex-1">
                  <strong>
                    {row.directory?.split(/[/\\]/).filter(Boolean).at(-1) ||
                      row.directory ||
                      'Unknown directory'}
                  </strong>
                  <Show when={row.directory}>
                    <span
                      class="block font-mono text-[11px] leading-relaxed text-vscode-muted wrap-anywhere"
                      title={row.directory ?? undefined}
                    >
                      <PathText path={row.directory ?? ''} />
                    </span>
                  </Show>
                </div>
                <span
                  class="flex h-6 min-w-6 shrink-0 items-center justify-center rounded-full bg-vscode-badge-bg px-1.5 text-[11px] font-medium text-vscode-badge-fg"
                  aria-label={`${row.sessionCount} ${row.sessionCount === 1 ? 'session' : 'sessions'}`}
                >
                  {row.sessionCount}
                </span>
              </div>
            )}
          </For>
        </div>

        <button
          type="button"
          class="server-status-action-button"
          onClick={() => defaultAppState.setState(storePath('restartBlocked', null))}
        >
          Stop waiting and go back
        </button>
        <div class="flex flex-col items-center gap-1 text-center">
          <button
            type="button"
            class="text-vscode-error hover:underline"
            disabled={forcing()}
            aria-describedby="force-restart-warning"
            onClick={forceRestart}
          >
            <Show when={!forcing()} fallback="Restarting...">
              Force Restart
            </Show>
          </button>
          <p id="force-restart-warning" class="text-[12px] leading-normal text-vscode-muted">
            Stops OpenCode now and may interrupt active work.
          </p>
        </div>
      </div>
    </div>
  );
}
