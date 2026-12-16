import { createEffect, createMemo, createSignal, onCleanup, untrack } from 'solid-js';
import { state } from '../../lib/state';
import {
  getSessionHistoryPromptCursor,
  getSessionMessageWindowStateVersion,
  isSessionMessageWindowResetPending,
} from '../../lib/message-window';
import { loadOlderSessionPrompts } from '../../hooks/useOpenCode';

interface PromptVisibilityOptions {
  onDispose: () => void;
}

export function createPromptVisibility(host: PromptVisibilityOptions) {
  let disposed = false;

  const [showPromptNumbers, setShowPromptNumbers] = createSignal(false);
  const [suppressTimestampAnimations, setSuppressTimestampAnimations] = createSignal(false);
  const [promptNumberReadySessionIds, setPromptNumberReadySessionIds] = createSignal<
    ReadonlySet<string>
  >(new Set());
  const promptNumberLoads = new Map<
    string,
    {
      isActive: () => boolean;
      owner: { generation: number };
      windowVersion: number;
      promise: Promise<void>;
    }
  >();
  const promptNumberReadyWindowVersions = new Map<string, number>();
  let promptNumberSessionId: string | null = null;
  let promptNumberSessionWindowVersion = 0;
  let promptNumberHoldGeneration = 0;
  let timestampAnimationSuppressionTimer: ReturnType<typeof setTimeout> | undefined;
  const suppressAltMenu = /Windows/.test(navigator.userAgent);
  let altHeld = false;

  // Imperative: reads the current list state. Callers decide when it runs, so it never subscribes
  // the effect or handler that calls it.
  function ensurePromptNumbersReady(...args: Parameters<typeof ensurePromptNumbersReadyNow>) {
    return untrack(() => ensurePromptNumbersReadyNow(...args));
  }
  function ensurePromptNumbersReadyNow(
    sessionId: string,
    generation = promptNumberHoldGeneration
  ): Promise<void> {
    const windowVersion = getSessionMessageWindowStateVersion(sessionId);
    const existing = promptNumberLoads.get(sessionId);
    if (existing?.windowVersion === windowVersion) {
      if (existing.isActive()) {
        existing.owner.generation = generation;
        return existing.promise;
      }
      promptNumberLoads.delete(sessionId);
    }

    const owner = { generation };
    let active = true;
    const ownsLoad = () =>
      !disposed &&
      altHeld &&
      owner.generation === promptNumberHoldGeneration &&
      state.activeSessionId === sessionId &&
      getSessionMessageWindowStateVersion(sessionId) === windowVersion;
    const pendingLoad = (async () => {
      try {
        while (ownsLoad() && (await loadOlderSessionPrompts(sessionId, ownsLoad))) {
          // Continue until the prompt cursor reaches the beginning of the session.
        }
        if (
          !ownsLoad() ||
          isSessionMessageWindowResetPending(sessionId) ||
          getSessionHistoryPromptCursor(sessionId)
        ) {
          return;
        }
        promptNumberReadyWindowVersions.set(sessionId, windowVersion);
        setPromptNumberReadySessionIds((current) => new Set(current).add(sessionId));
      } finally {
        active = false;
      }
    })();
    const load = pendingLoad.finally(() => {
      if (promptNumberLoads.get(sessionId)?.promise === load) promptNumberLoads.delete(sessionId);
      if (
        owner.generation !== generation &&
        ownsLoad() &&
        getSessionHistoryPromptCursor(sessionId)
      ) {
        void ensurePromptNumbersReady(sessionId, owner.generation);
      }
    });
    promptNumberLoads.set(sessionId, {
      isActive: () => active,
      owner,
      windowVersion,
      promise: load,
    });
    return load;
  }

  function promptNumbersReady(sessionId: string) {
    return (
      promptNumberReadySessionIds().has(sessionId) &&
      promptNumberReadyWindowVersions.get(sessionId) ===
        getSessionMessageWindowStateVersion(sessionId) &&
      !getSessionHistoryPromptCursor(sessionId)
    );
  }

  function showPromptNumbersForAlt() {
    if (altHeld) return;
    altHeld = true;
    if (timestampAnimationSuppressionTimer) {
      clearTimeout(timestampAnimationSuppressionTimer);
      timestampAnimationSuppressionTimer = undefined;
    }
    setSuppressTimestampAnimations(true);
    promptNumberHoldGeneration += 1;
    setShowPromptNumbers(true);
    const sessionId = state.activeSessionId;
    if (sessionId && !state.messagesLoading) void ensurePromptNumbersReady(sessionId);
  }

  function hidePromptNumbersForAlt() {
    if (!altHeld) return;
    altHeld = false;
    setShowPromptNumbers(false);
    if (timestampAnimationSuppressionTimer) clearTimeout(timestampAnimationSuppressionTimer);
    timestampAnimationSuppressionTimer = setTimeout(() => {
      timestampAnimationSuppressionTimer = undefined;
      setSuppressTimestampAnimations(false);
    }, 50);
  }

  const handleAltDown = (event: KeyboardEvent) => {
    if (event.key !== 'Alt') return;
    if (suppressAltMenu && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      event.preventDefault();
    }
    showPromptNumbersForAlt();
  };
  const handleAltUp = (event: KeyboardEvent) => {
    if (event.key !== 'Alt') return;
    if (suppressAltMenu && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      event.preventDefault();
    }
    hidePromptNumbersForAlt();
  };
  const syncAltState = (event: MouseEvent) => {
    if (event.altKey) showPromptNumbersForAlt();
    else hidePromptNumbersForAlt();
  };
  // Cancel bare Alt before the webview host forwards it to the Windows menu bar.
  window.addEventListener('keydown', handleAltDown, true);
  window.addEventListener('keyup', handleAltUp, true);
  window.addEventListener('mousemove', syncAltState);
  window.addEventListener('blur', hidePromptNumbersForAlt);
  onCleanup(() => {
    disposed = true;
    altHeld = false;
    host.onDispose();
    if (timestampAnimationSuppressionTimer) clearTimeout(timestampAnimationSuppressionTimer);
    window.removeEventListener('keydown', handleAltDown, true);
    window.removeEventListener('keyup', handleAltUp, true);
    window.removeEventListener('mousemove', syncAltState);
    window.removeEventListener('blur', hidePromptNumbersForAlt);
  });
  createEffect(
    () => {
      const sessionId = state.activeSessionId;
      const windowVersion = sessionId ? getSessionMessageWindowStateVersion(sessionId) : 0;
      return {
        sessionId,
        windowVersion,
        needsNumbers:
          showPromptNumbers() &&
          !!sessionId &&
          !state.messagesLoading &&
          !isSessionMessageWindowResetPending(sessionId) &&
          !promptNumbersReady(sessionId),
      };
    },
    ({ sessionId, windowVersion, needsNumbers }) => {
      if (
        sessionId !== promptNumberSessionId ||
        windowVersion !== promptNumberSessionWindowVersion
      ) {
        const sessionChanged = sessionId !== promptNumberSessionId;
        promptNumberSessionId = sessionId;
        promptNumberSessionWindowVersion = windowVersion;
        if (sessionChanged) {
          promptNumberLoads.clear();
          promptNumberReadyWindowVersions.clear();
          setPromptNumberReadySessionIds(new Set<string>());
        } else if (sessionId) {
          promptNumberReadyWindowVersions.delete(sessionId);
          setPromptNumberReadySessionIds((current) => {
            if (!current.has(sessionId)) return current;
            const next = new Set(current);
            next.delete(sessionId);
            return next;
          });
        }
      }
      if (!needsNumbers || !sessionId) return;
      void ensurePromptNumbersReady(sessionId);
    }
  );
  const absolutePromptNumbersReady = createMemo(() => {
    const sessionId = state.activeSessionId;
    return (
      !!sessionId &&
      !state.messagesLoading &&
      !isSessionMessageWindowResetPending(sessionId) &&
      !getSessionHistoryPromptCursor(sessionId)
    );
  });
  const promptNumbersVisible = createMemo(() => {
    const sessionId = state.activeSessionId;
    return (
      !!sessionId &&
      showPromptNumbers() &&
      absolutePromptNumbersReady() &&
      promptNumbersReady(sessionId)
    );
  });
  return {
    showPromptNumbers,
    suppressTimestampAnimations,
    absolutePromptNumbersReady,
    promptNumbersVisible,
  };
}
