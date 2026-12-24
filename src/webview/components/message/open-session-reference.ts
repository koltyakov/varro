import { selectSession } from '../../hooks/useOpenCode';
import { client } from '../../lib/client';
import { rememberDirectSessionReturn } from '../../lib/session-navigation';
import type { SessionReference } from '../../lib/session-reference';
import { state } from '../../lib/state';
import { showSessionActionFeedback } from '../chat/SessionActionFeedback';

export function openSessionReference(reference: SessionReference) {
  if (reference.external) {
    void client.varro.session
      .openReference(reference.id)
      .catch(() => showSessionActionFeedback('Could not open the project window', 'warning'));
    return;
  }
  if (state.activeSessionId) rememberDirectSessionReturn(reference.id, state.activeSessionId);
  return selectSession(reference.id, { directory: reference.directory });
}
