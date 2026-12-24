import { createMemo, createSignal, Show } from 'solid-js';
import { ariaBoolean } from '../../lib/aria';
import {
  getCrossSessionExpansionKey,
  getMessageBlockExpanded,
  setMessageBlockExpanded,
  trackMessageBlockExpansionState,
} from '../../lib/tool-call-expansion-state';
import { navArrowDownIcon, navArrowUpIcon } from '../../lib/ui-icons';
import type { Part } from '../../types';
import { CopyIconButton } from '../CopyIconButton';
import { UiIcon } from '../UiIcon';
import { SessionSender } from './SessionSender';
import { UserMessageContent } from './UserMessageContent';

export function CrossSessionMessage(props: {
  messageId: string;
  originSessionID: string;
  text: string;
  parts: Part[];
}) {
  const key = () => getCrossSessionExpansionKey(props.messageId);
  const expanded = createMemo(() => {
    trackMessageBlockExpansionState();
    return getMessageBlockExpanded(key()) ?? false;
  });
  // Avoid mounting the entire document for long prompts. CSS also limits wrapping
  // within these lines, including a single paragraph in a narrow sidebar.
  const preview = createMemo(() => {
    const text = props.text.trim();
    const excerpt = text.split('\n', 4).join('\n');
    return excerpt.length < text.length ? excerpt.trimEnd() : null;
  });
  const [wrapped, setWrapped] = createSignal(false);
  function updateOverflow(overflow: boolean) {
    if (!expanded()) setWrapped(overflow);
  }
  return (
    <>
      <SessionSender id={props.originSessionID} />
      <Show
        when={preview() && !expanded()}
        fallback={<UserMessageContent parts={props.parts} onTextOverflow={updateOverflow} />}
      >
        <div class="rendered-markdown cross-session-preview">{preview()}</div>
      </Show>
      <Show when={preview() || wrapped() || expanded()}>
        <div class="cross-session-actions">
          <button
            type="button"
            class="cross-session-toggle"
            aria-expanded={ariaBoolean(expanded())}
            onClick={() => setMessageBlockExpanded(key(), !expanded())}
          >
            {expanded() ? 'Show less' : 'Show more'}
            <UiIcon
              source={expanded() ? navArrowUpIcon : navArrowDownIcon}
              width={14}
              height={14}
            />
          </button>
          <CopyIconButton text={props.text} label="full message" />
        </div>
      </Show>
    </>
  );
}
