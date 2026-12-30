import { joinDictation } from './dictation-polish';

export type DictationDraft = {
  current(): boolean;
  insert(phrase: string): void;
  discard(): void;
};

/** Settings panels, dialogs and side questions can cover an input that is still mounted. */
export function isInputReachable(editor: HTMLElement | undefined) {
  return (
    !!editor?.isConnected &&
    !editor.closest('[inert]') &&
    getComputedStyle(editor).visibility !== 'hidden' &&
    !document.querySelector('[aria-modal="true"]')
  );
}

/** Inserts phrases at the caret until something else changes the draft. */
export function createDictationDraft(target: {
  text: string;
  caret: number;
  /** Counts every change to the text, including ones Solid has not published yet. */
  version: () => number;
  isCurrent: () => boolean;
  write: (text: string, caret: number) => void;
}): DictationDraft {
  const { text: original } = target;
  const start = Math.min(target.caret, original.length);
  const after = original.slice(start);
  let before = original.slice(0, start);
  // Signals can still show the last render when several phrases or a manual
  // edit arrive together. Check the setter's version.
  let version = target.version();
  const write = (text: string, caret: number) => {
    target.write(text, caret);
    version = target.version();
  };
  return {
    current: () => target.isCurrent() && version === target.version(),
    insert(phrase) {
      const words = phrase.trim();
      if (!words) return;
      const joined = joinDictation(before, words, after);
      before = joined.text.slice(0, joined.caret);
      write(joined.text, joined.caret);
    },
    discard: () => write(original, start),
  };
}
