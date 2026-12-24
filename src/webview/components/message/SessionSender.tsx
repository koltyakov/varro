import arrowUpRightIcon from 'iconoir/icons/arrow-up-right.svg';
import bubbleIncomeIcon from 'iconoir/icons/bubble-income.svg';
import { createEffect, createMemo, Show, untrack } from 'solid-js';
import { client } from '../../lib/client';
import { getLeafPathName } from '../../lib/path-display';
import { resolveSessionReference } from '../../lib/session-reference';
import {
  getSessionReferenceLookupScope,
  isSessionReferenceMissingError,
  lookupSessionReference,
  markSessionReferenceDeleted,
  missingSessionReference,
} from '../../lib/session-reference-lookups';
import { showSessionActionFeedback } from '../chat/SessionActionFeedback';
import { Tooltip } from '../Tooltip';
import { UiIcon } from '../UiIcon';
import { openSessionReference } from './open-session-reference';

export function SessionSender(props: { id: string; compact?: boolean }) {
  createEffect(
    () => ({ id: props.id, scope: getSessionReferenceLookupScope() }),
    ({ id }) => {
      untrack(() => void lookupSessionReference(id));
    }
  );
  const reference = createMemo(() => resolveSessionReference(props.id));
  const missing = createMemo(() => missingSessionReference(props.id));
  let opening = false;
  async function openSender() {
    const source = reference();
    if (!source || opening) return;
    const scope = getSessionReferenceLookupScope();
    opening = true;
    try {
      if (source.external) {
        await client.varro.session.openReference(source.id, { reveal: true });
      } else {
        await openSessionReference(source);
      }
    } catch (error) {
      if (scope !== getSessionReferenceLookupScope()) return;
      if (isSessionReferenceMissingError(error)) markSessionReferenceDeleted(source.id);
      showSessionActionFeedback('Could not open the sending session', 'warning');
    } finally {
      opening = false;
    }
  }
  const fallback = () => {
    const directory = missing()?.directory;
    if (directory) return `${getLeafPathName(directory)} · Deleted session`;
    if (props.compact) return missing() ? 'Deleted session' : 'Another session';
    return missing() ? 'a deleted session' : 'another session';
  };
  const size = () => (props.compact ? 15 : 18);
  return (
    <span class="session-sender">
      <UiIcon source={bubbleIncomeIcon} width={size()} height={size()} />
      <Show when={!props.compact}>From </Show>
      <Show
        when={reference()}
        fallback={
          <span class="session-sender-name" title={fallback()}>
            {fallback()}
          </span>
        }
      >
        {(source) => (
          <Tooltip content={`${source().title}\nOpen session in ${source().directory}`} delay={400}>
            <button
              type="button"
              class="session-sender-link"
              aria-label={`Open sending session: ${source().title} in ${source().directory}`}
              onClick={() => void openSender()}
            >
              <span class="session-sender-name">
                {source().folderLabel || getLeafPathName(source().directory) || source().title}
              </span>
              <Show when={!props.compact}>
                <UiIcon source={arrowUpRightIcon} width={13} height={13} />
              </Show>
            </button>
          </Tooltip>
        )}
      </Show>
    </span>
  );
}
