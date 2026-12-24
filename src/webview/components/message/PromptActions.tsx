import { ariaBoolean } from '../../lib/aria';
import {
  getPromptExpansionKey,
  setMessageBlockExpanded,
} from '../../lib/tool-call-expansion-state';
import { navArrowDownIcon, navArrowUpIcon } from '../../lib/ui-icons';
import { CopyIconButton } from '../CopyIconButton';
import { UiIcon } from '../UiIcon';

export function PromptActions(props: { messageId: string; expanded: boolean; text: string }) {
  return (
    <div class="prompt-actions">
      <button
        type="button"
        class="prompt-toggle"
        aria-expanded={ariaBoolean(props.expanded)}
        onClick={() =>
          setMessageBlockExpanded(getPromptExpansionKey(props.messageId), !props.expanded)
        }
      >
        {props.expanded ? 'Show less' : 'Show more'}
        <UiIcon
          source={props.expanded ? navArrowUpIcon : navArrowDownIcon}
          width={14}
          height={14}
        />
      </button>
      <CopyIconButton text={props.text} label="full message" />
    </div>
  );
}
