import { createEffect, createMemo, createSignal, type Accessor } from 'solid-js';
import { summarizeBackgroundCommand } from '../../shared/background-process';
import {
  MAX_SHELL_TITLE_COMMAND_LENGTH,
  MAX_SHELL_TITLES,
  SHELL_TITLE_DELAY_MS,
} from '../../shared/shell-title';
import { client } from './client';
import { getSelectedModelForSession, state } from './state';

type ActiveCommand = {
  command: string;
  sessionID: string;
  /** When the command started. Background work omits it and gets a title right away. */
  startedAt?: number;
  /** The command has not started, so it gets no title yet. */
  waitingForPermission?: boolean;
};

const RETRY_AFTER_MS = 60_000;

// What this view already knows, so that a row that remounts shows its title at once. The host keeps
// the one title of each command and gives it to every row and view that asks.
const [titles, setTitles] = createSignal<ReadonlyMap<string, string>>(new Map(), {
  ownedWrite: true,
});
const attempts = new Map<string, number>();

// Live events carry the whole command. History and background rows carry only its start, and a
// running row can switch between them, so the start is what identifies a command.
const commandKey = summarizeBackgroundCommand;

export function resetActiveCommandTitles() {
  attempts.clear();
  setTitles(new Map());
}

async function requestTitle(command: string, sessionID: string) {
  const key = commandKey(command);
  const attemptedAt = attempts.get(key);
  if (titles().has(key)) return;
  if (attemptedAt !== undefined && Date.now() - attemptedAt < RETRY_AFTER_MS) return;
  attempts.delete(key);
  attempts.set(key, Date.now());
  if (attempts.size > MAX_SHELL_TITLES) attempts.delete(attempts.keys().next().value!);
  const directory = state.sessions.find((session) => session.id === sessionID)?.directory;
  // Each view asks for its own chat, so an editor tab does not follow the sidebar's model.
  const model = getSelectedModelForSession(sessionID) ?? state.selectedModel;
  const chatModel = model && { providerID: model.providerID, modelID: model.modelID };
  // The host logs failures. Without a title the row keeps showing the command.
  const title = await client.varro
    .shellTitle(
      { command: command.slice(0, MAX_SHELL_TITLE_COMMAND_LENGTH), sessionID, chatModel },
      { directory }
    )
    .then(
      (result) => result.title,
      () => null
    );
  if (!title) return;
  setTitles((current) => {
    // The first title stays, so a row never changes its name.
    if (current.has(key)) return current;
    const next = new Map(current).set(key, title);
    if (next.size > MAX_SHELL_TITLES) next.delete(next.keys().next().value!);
    return next;
  });
}

/**
 * Runs once, as soon as the element is visible. The message list also mounts rows outside the
 * viewport, and a hidden view keeps its rows, so being mounted is not enough.
 */
function whenOnScreen(element: Element, run: () => void) {
  if (globalThis.IntersectionObserver === undefined) return undefined;
  let intersecting = false;
  const check = () => {
    if (!intersecting || document.hidden) return;
    stop();
    run();
  };
  const observer = new IntersectionObserver((entries) => {
    intersecting = entries.at(-1)?.isIntersecting ?? false;
    check();
  });
  const stop = () => {
    observer.disconnect();
    document.removeEventListener('visibilitychange', check);
  };
  document.addEventListener('visibilitychange', check);
  observer.observe(element);
  return stop;
}

/**
 * A short description of a command, only while it is active: once it has run for a few seconds,
 * or right away for background work. Undefined means the row shows the command itself.
 * Only the open chat asks, and only while the row is on screen.
 */
export function createActiveCommandTitle(
  source: () => ActiveCommand | null,
  /** The row that shows the title. Read after it mounts. */
  row: () => Element | undefined
): Accessor<string | undefined> {
  const active = createMemo(
    () => {
      const current = state.shellTitlesEnabled ? source() : null;
      return current?.command.trim() && current.sessionID === state.activeSessionId
        ? current
        : null;
    },
    {
      // Output updates arrive all the time and must not restart the wait.
      equals: (a, b) =>
        a === b ||
        (a?.command === b?.command &&
          a?.sessionID === b?.sessionID &&
          a?.startedAt === b?.startedAt &&
          !!a?.waitingForPermission === !!b?.waitingForPermission),
    }
  );
  let waitedForPermission = false;
  createEffect(active, (current) => {
    if (!current) return undefined;
    if (current.waitingForPermission) {
      waitedForPermission = true;
      return undefined;
    }
    const elapsed =
      current.startedAt === undefined
        ? SHELL_TITLE_DELAY_MS
        : waitedForPermission
          ? 0
          : Math.max(0, Date.now() - current.startedAt);
    let stopWatching: (() => void) | undefined;
    const timer = setTimeout(
      () => {
        const element = row();
        if (!element || titles().has(commandKey(current.command))) return;
        stopWatching = whenOnScreen(
          element,
          () => void requestTitle(current.command, current.sessionID)
        );
      },
      Math.max(0, SHELL_TITLE_DELAY_MS - elapsed)
    );
    return () => {
      clearTimeout(timer);
      stopWatching?.();
    };
  });
  return createMemo(() => {
    const current = active();
    return current && !current.waitingForPermission
      ? titles().get(commandKey(current.command))
      : undefined;
  });
}
