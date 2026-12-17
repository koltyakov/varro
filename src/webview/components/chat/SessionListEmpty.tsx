import { Match, Show, Switch } from 'solid-js';
import type { SessionListFilter } from '../../lib/session-history';

type EmptyView = SessionListFilter | 'archive' | 'search' | 'sessions' | 'folder' | 'subagents';

const titles: Record<EmptyView, string> = {
  archive: 'No archived sessions',
  search: 'No matching sessions',
  sessions: 'No sessions yet',
  folder: 'No sessions yet',
  subagents: 'No sub-agent sessions',
  running: 'No running sessions',
  pending: 'No pending sessions',
  attention: 'No sessions need attention',
  failed: 'No failed sessions',
  'plan-ready': 'No plans ready for review',
  completed: 'No unread replies',
};

function EmptyIllustration(props: { view: EmptyView }) {
  return (
    <svg
      class="session-empty-art"
      aria-hidden="true"
      width="80"
      height="52"
      viewBox="0 0 80 52"
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d="M6 45h4m5 0h50m5 0h4" opacity=".28" />
      <Switch
        fallback={
          <>
            <path d="M49 20h7a5 5 0 0 1 5 5v15l-7-5H36a5 5 0 0 1-5-5v-2" opacity=".65" />
            <path d="M38 29h15m-4-4h4" opacity=".5" />
          </>
        }
      >
        <Match when={props.view === 'archive'}>
          <path d="M20 27l5-9h2m26 0h2l5 9" opacity=".6" />
          <path
            d="M20 27h13l3 4h8l3-4h13v13a5 5 0 0 1-5 5H25a5 5 0 0 1-5-5Z"
            fill="currentColor"
            fill-opacity=".09"
          />
          <path d="M36 37h8" />
          <path d="M16 11l3 3m45-3-3 3" opacity=".55" />
        </Match>
        <Match when={props.view === 'search'}>
          <circle cx="52" cy="30" r="10" fill="currentColor" fill-opacity=".08" />
          <path d="m59 37 7 7" stroke-width="3" />
          <path d="M47 30a5 5 0 0 1 5-5" opacity=".55" />
        </Match>
      </Switch>
      <g
        class="session-empty-chat"
        transform={props.view === 'archive' ? 'translate(26 3)' : 'translate(17 7)'}
      >
        <path
          d="M5 0h18a5 5 0 0 1 5 5v7a5 5 0 0 1-5 5H12l-7 5v-5a5 5 0 0 1-5-5V5a5 5 0 0 1 5-5Z"
          fill="currentColor"
          fill-opacity=".1"
        />
        <path d="M8 8.5h.1m5.9 0h.1m5.9 0h.1" stroke-width="2.8" />
      </g>
    </svg>
  );
}

export function SessionListEmpty(props: {
  view: EmptyView;
  onClearFilter?: () => void;
  onFocusComposer?: () => void;
}) {
  return (
    <div class="session-empty" onClick={() => props.onFocusComposer?.()}>
      <div class="session-empty-body">
        <EmptyIllustration view={props.view} />
        <div class="session-empty-copy" role="status">
          <h3>{titles[props.view]}</h3>
          <Switch>
            <Match when={props.view === 'archive'}>
              <p>
                Right-click a session and choose <strong>Archive</strong>.
              </p>
            </Match>
            <Match when={props.view === 'search'}>
              <p>Try searching for part of a session title.</p>
            </Match>
            <Match when={props.view === 'folder'}>
              <p>Start a chat here or choose another folder.</p>
            </Match>
            <Match when={props.view === 'sessions'}>
              <p>Send a message to start a session.</p>
            </Match>
          </Switch>
        </div>
        <Show when={props.onClearFilter}>
          <button type="button" onClick={() => props.onClearFilter?.()}>
            Show all sessions
          </button>
        </Show>
      </div>
    </div>
  );
}
