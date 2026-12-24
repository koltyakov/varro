import { createMemo, createSignal, Show } from 'solid-js';
import { isPromptExpanded } from '../../lib/tool-call-expansion-state';
import type { Part } from '../../types';
import { PromptActions } from './PromptActions';
import { SessionSender } from './SessionSender';
import { UserMessageContent } from './UserMessageContent';

export function CrossSessionMessage(props: {
  messageId: string;
  originSessionID: string;
  text: string;
  parts: Part[];
}) {
  const expanded = createMemo(() => isPromptExpanded(props.messageId));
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
        <PromptActions messageId={props.messageId} expanded={expanded()} text={props.text} />
      </Show>
    </>
  );
}
