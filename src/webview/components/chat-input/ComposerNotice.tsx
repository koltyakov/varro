import { Show, createSignal } from 'solid-js';
import { currentDraftKey } from '../../lib/app-state';
import { warningTriangleIcon, xmarkIcon } from '../../lib/ui-icons';
import { UiIcon } from '../UiIcon';

const VISIBLE_MS = 5_000;

interface Notice {
  title: string;
  detail: string;
  draftKey: string;
}

const [notice, setNotice] = createSignal<Notice | null>(null, { ownedWrite: true });
// Signal reads can still return the last render, so writers compare with this instead.
let current: Notice | null = null;
let hideTimer: ReturnType<typeof setTimeout> | undefined;

function replace(next: Notice | null) {
  clearTimeout(hideTimer);
  current = next;
  setNotice(next);
}

/**
 * Briefly explains above the composer why something there did not work. The first sentence says
 * what happened and stands out; the rest goes below it and says what to do.
 */
export function showComposerNotice(message: string) {
  const [, title = message, detail = ''] = /^(.+?\.)\s+(?=\p{Lu})(.+)$/su.exec(message) ?? [];
  replace({ title, detail, draftKey: currentDraftKey() });
  hideTimer = setTimeout(dismissComposerNotice, VISIBLE_MS);
}

export function dismissComposerNotice() {
  if (current) replace(null);
}

/** A notice belongs to the draft it was shown for, not to the one that replaces it. */
export function dismissOtherDraftNotice() {
  if (current && current.draftKey !== currentDraftKey()) replace(null);
}

export function ComposerNotice(props: { focusComposer: () => void }) {
  const keepComposerFocus = (event: MouseEvent) => event.preventDefault();
  return (
    <Show when={notice()} keyed>
      {(shown) => (
        <div class="composer-notice">
          <div class="composer-notice-row">
            <UiIcon
              source={warningTriangleIcon}
              class="composer-notice-icon"
              width={14}
              height={14}
              aria-hidden="true"
            />
            <div class="composer-notice-text" role="status">
              <span class="composer-notice-title">{shown.title}</span>
              <Show when={shown.detail}>
                {' '}
                <span class="composer-notice-detail">{shown.detail}</span>
              </Show>
            </div>
            <button
              type="button"
              class="chat-queue-control composer-notice-dismiss"
              aria-label="Dismiss message"
              title="Dismiss"
              onMouseDown={keepComposerFocus}
              onClick={() => {
                dismissComposerNotice();
                props.focusComposer();
              }}
            >
              <UiIcon source={xmarkIcon} width={13} height={13} />
            </button>
          </div>
        </div>
      )}
    </Show>
  );
}
