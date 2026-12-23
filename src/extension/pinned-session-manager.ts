import type { Persistence } from '../shared/persistence';
import { isSafePersistedSessionId } from '../shared/protocol';
import {
  parseRemovals,
  recordRemovals,
  serializeRemovals,
  SharedMarksStore,
  wasRemovedSince,
  type MarksFormat,
  type Removals,
} from './shared-marks-store';

const PINNED_SESSION_IDS_KEY = 'varro.pinnedSessionIds';

type PinState = { ids: string[]; removed: Removals };

function parsePinnedIds<T>(value: T): string[] {
  return Array.isArray(value) ? [...new Set(value.filter(isSafePersistedSessionId))] : [];
}

const pinFormat: MarksFormat<PinState> = {
  parse: (body) => ({
    ids: parsePinnedIds(body.pinned),
    removed: parseRemovals(body),
  }),
  serialize: ({ ids, removed }) => ({ pinned: ids, ...serializeRemovals(removed) }),
  importLegacy({ ids, removed }, legacy) {
    // Old pins have no time, so any recorded removal is newer.
    for (const id of parsePinnedIds(legacy)) {
      if (!ids.includes(id) && !wasRemovedSince(removed, id, 0)) ids.push(id);
    }
  },
};

export class PinnedSessionManager {
  private readonly store: SharedMarksStore<PinState>;

  constructor(
    persistence: Persistence,
    onChanged?: (sessionIds: string[]) => void,
    directory?: string
  ) {
    this.store = new SharedMarksStore({
      fileName: 'pins.json',
      legacyKey: PINNED_SESSION_IDS_KEY,
      persistence,
      format: pinFormat,
      onChange: () => onChanged?.(this.list()),
      directory,
    });
  }

  list() {
    return [...this.store.state.ids];
  }

  refresh() {
    return this.store.refresh();
  }

  async setPinned(sessionID: string, pinned: boolean) {
    await this.store.update((draft) => {
      const wasPinned = draft.ids.includes(sessionID);
      draft.ids = draft.ids.filter((id) => id !== sessionID);
      if (pinned) {
        draft.ids.unshift(sessionID);
        draft.removed.times.delete(sessionID);
      } else if (wasPinned) recordRemovals(draft.removed, [sessionID], Date.now());
    });
    return this.list();
  }

  async reorder(sourceSessionID: string, targetSessionID: string) {
    if (sourceSessionID === targetSessionID) return this.list();
    await this.store.update(({ ids }) => {
      const sourceIndex = ids.indexOf(sourceSessionID);
      const targetIndex = ids.indexOf(targetSessionID);
      if (sourceIndex < 0 || targetIndex < 0) throw new Error('Pinned session not found');

      ids.splice(sourceIndex, 1);
      ids.splice(targetIndex, 0, sourceSessionID);
    });
    return this.list();
  }

  dispose() {
    return this.store.dispose();
  }
}
