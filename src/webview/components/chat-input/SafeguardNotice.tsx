import { warningTriangleIcon } from '../../lib/ui-icons';
import { UiIcon } from '../UiIcon';

/** Claude Code names the refused category in its details; OpenAI uses an error code. */
const CYBER_REFUSAL_RE = /\[cyber\]|\bcyber_policy\b/i;

/** Replaces Retry after a safeguard refusal: the same conversation would be refused again. */
export function SafeguardNotice(props: { message: string; onNewChat: () => void }) {
  return (
    <div
      class="chat-usage-limit-banner chat-safeguard-notice"
      data-tone="warning"
      role="status"
      aria-live="polite"
    >
      <span class="chat-usage-limit-title">
        <UiIcon source={warningTriangleIcon} width={16} height={16} />
        Blocked by the provider's safeguards
      </span>
      <span class="chat-usage-limit-message">
        The provider will likely block the same prompt again, even if this was a mistake.{' '}
        {CYBER_REFUSAL_RE.test(props.message)
          ? "Start a new chat and reword your prompt. If the task isn't part of any cyber activity, say so explicitly."
          : 'Start a new chat and reword your prompt to explain what the task is for.'}
      </span>
      <button
        type="button"
        class="chat-usage-limit-action primary"
        title="Start a new chat with an empty prompt"
        onClick={() => props.onNewChat()}
      >
        New chat
      </button>
    </div>
  );
}
