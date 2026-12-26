import { createContext, useContext } from 'solid-js';
import type { Accessor } from 'solid-js';
import type { MessageEntry } from '../types';
import { createRecordSnapshots } from './record-snapshots';
import { state } from './state';
import { shareSnapshotParse } from './user-message-content';

// One deep subscription per record for the lifetime of the conversation.
// Standalone views, such as the new-session composer, own their own scan views.
export const MessageSnapshotsContext = createContext<Accessor<MessageEntry[]> | null>(null);

/** Message views whose prompts are parsed once, however many history passes read them. */
export function createMessageSnapshots(entries: Accessor<readonly MessageEntry[]>) {
  return createRecordSnapshots(entries, (entry) => shareSnapshotParse(entry.parts));
}

export function useMessageSnapshots() {
  return useContext(MessageSnapshotsContext) ?? createMessageSnapshots(() => state.messages);
}
