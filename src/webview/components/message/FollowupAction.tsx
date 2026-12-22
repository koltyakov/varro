import { For, Show, createMemo, createUniqueId } from 'solid-js';
import { combinedFollowupPrompts } from '../../../shared/followups';
import { ariaBoolean } from '../../lib/aria';
import {
  getFollowupExpansionKey,
  getMessageBlockExpanded,
  setMessageBlockExpanded,
  trackMessageBlockExpansionState,
} from '../../lib/tool-call-expansion-state';
import { navArrowDownIcon, playIcon } from '../../lib/ui-icons';
import { CopyIconButton } from '../CopyIconButton';
import { InlineCodeText } from '../InlineCodeText';
import { UiIcon } from '../UiIcon';

export function FollowupAction(props: { messageId: string; title: string; prompt: string }) {
  let panel!: HTMLDivElement;
  const detailId = createUniqueId();
  const key = () => getFollowupExpansionKey(props.messageId);
  const expanded = createMemo(() => {
    trackMessageBlockExpansionState();
    return getMessageBlockExpanded(key()) ?? false;
  });
  const prompts = createMemo(() =>
    expanded() ? combinedFollowupPrompts(props.title, props.prompt) : null
  );

  function toggle() {
    // A live range can span the collapsed panel without any visible selected text.
    // Remove it before adding or removing the prompt changes its endpoints.
    const selection = panel.ownerDocument.getSelection();
    if (selection) {
      for (let i = selection.rangeCount - 1; i >= 0; i--) {
        const range = selection.getRangeAt(i);
        if (!range.collapsed && range.intersectsNode(panel)) selection.removeRange(range);
      }
    }
    setMessageBlockExpanded(key(), !expanded());
  }

  return (
    <div
      ref={(element) => {
        panel = element;
      }}
      class={expanded() ? 'followup-panel' : 'followup-collapsed'}
    >
      <button
        type="button"
        class="followup-action-label"
        aria-expanded={ariaBoolean(expanded())}
        aria-controls={expanded() ? detailId : undefined}
        onClick={toggle}
      >
        <UiIcon source={expanded() ? navArrowDownIcon : playIcon} width={14} height={14} />
        <span>
          <InlineCodeText text={prompts() ? `All ${prompts()!.length} follow-ups` : props.title} />
        </span>
      </button>
      <Show when={expanded()}>
        <CopyIconButton text={props.prompt} label="follow-up prompt" />
        <div class="followup-action-prompt" id={detailId}>
          <Show when={prompts()} fallback={<InlineCodeText text={props.prompt} />}>
            {(items) => (
              <ol>
                <For each={items()}>
                  {(prompt) => (
                    <li>
                      <InlineCodeText text={prompt} />
                    </li>
                  )}
                </For>
              </ol>
            )}
          </Show>
        </div>
      </Show>
    </div>
  );
}
