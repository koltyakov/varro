import { createSignal } from 'solid-js';

type BackgroundProcessView = { sessionID: string; directory?: string; processID?: string };

// The chat shell closes it from cleanup when it unmounts.
const [backgroundProcessView, setBackgroundProcessView] =
  createSignal<BackgroundProcessView | null>(null, { ownedWrite: true });

export { backgroundProcessView };

export function openBackgroundProcessView(
  sessionID: string,
  directory?: string,
  processID?: string
) {
  setBackgroundProcessView({ sessionID, directory, processID });
}

export function closeBackgroundProcessView() {
  setBackgroundProcessView(null);
}
