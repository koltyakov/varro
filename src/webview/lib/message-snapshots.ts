import { createContext, useContext } from 'solid-js';
import type { Accessor } from 'solid-js';
import type { MessageEntry } from '../types';
import { createRecordSnapshots } from './record-snapshots';
import { state } from './state';

// One deep subscription per record for the lifetime of the conversation.
// Standalone views, such as the new-session composer, own their own scan views.
export const MessageSnapshotsContext = createContext<Accessor<MessageEntry[]> | null>(null);

export function useMessageSnapshots() {
  return useContext(MessageSnapshotsContext) ?? createRecordSnapshots(() => state.messages);
}
