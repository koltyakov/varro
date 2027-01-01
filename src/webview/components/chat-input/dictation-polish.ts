import { createEffect, createSignal, onCleanup, type Accessor } from 'solid-js';
import {
  MAX_POLISH_CONTEXT_LENGTH,
  MAX_POLISH_TEXT_LENGTH,
  type DictationPolishInput,
} from '../../../shared/dictation-polish';
import { showComposerNotice } from './ComposerNotice';

/** Handy and Wispr Flow transcribe the whole recording before they insert it. */
const TRANSCRIPT_TIMEOUT_MS = 3 * 60_000;
const PASTE_SETTLE_MS = 100;
/** Apps can type the transcript instead of pasting it, and so can the user while waiting for it. */
const TYPING_SETTLE_MS = 1_500;

export type DictationPolishPhase = 'finishing' | 'polishing';

type Draft = { text: string; caret: number };

type DictationPolishOptions = {
  text: Accessor<string>;
  /** Changes when the composer shows another draft. */
  owner: Accessor<string>;
  /** Reports an edit before Solid publishes it. */
  version: () => number;
  /** The draft must not change right now, for example while an IME composes. */
  blocked: () => boolean;
  /** Text that stands for a chip, so losing it would remove an attachment. */
  markers: () => readonly string[];
  request: (input: DictationPolishInput, signal: AbortSignal) => Promise<{ text: string }>;
  replace: (text: string, caret: number) => void;
  onEnd: () => void;
};

type Job = {
  before: Draft;
  owner: string;
  /** The words were inserted while the user spoke, so none arrive after the recording ends. */
  streams: boolean;
  recordingEnded: boolean;
  /** Brought the transcript of an app that inserts it after the recording. */
  paste?: ClipboardEvent;
  /** Draft sent to the model. Any other text means the user has moved on. */
  sent?: string;
  timer?: ReturnType<typeof setTimeout>;
  controller: AbortController;
};

/** Finds what was inserted. Repeated words make a plain diff ambiguous, so the caret limits it. */
export function findDictatedRange(before: Draft, text: string) {
  const limit = Math.min(before.caret, before.text.length, text.length);
  let start = 0;
  while (start < limit && before.text[start] === text[start]) start += 1;
  let end = text.length;
  let previousEnd = before.text.length;
  while (end > start && previousEnd > start && before.text[previousEnd - 1] === text[end - 1]) {
    end -= 1;
    previousEnd -= 1;
  }
  // The caret moved before the words arrived, so shared letters can split a word.
  if (start < limit && start < end) {
    while (start > 0 && /\S/u.test(text[start - 1]!)) start -= 1;
    while (end < text.length && /\S/u.test(text[end - 1]!) && /\S/u.test(text[end]!)) end += 1;
  }
  // The space next to the dictation belongs to the draft.
  while (start < end && /\s/u.test(text[start]!)) start += 1;
  while (end > start && /\s/u.test(text[end - 1]!)) end -= 1;
  return { start, end };
}

/** Puts dictated words between the two parts of a draft, with the spaces they need. */
export function joinDictation(before: string, words: string, after: string) {
  // Preserve existing punctuation and avoid adding spaces between CJK words.
  const separator =
    /[^\s([{\u200b\u2060\u3000-\u9fff\uff00-\uffef]$/u.test(before) && !/^[.,;:!?)]/u.test(words)
      ? ' '
      : '';
  const suffix = /^[^\s\u200b\u2060.,;:!?)\u3000-\u9fff\uff00-\uffef]/u.test(after) ? ' ' : '';
  const inserted = before + separator + words;
  return { text: inserted + suffix + after, caret: inserted.length };
}

/** Waits for a recording to end and its words to arrive, then replaces them with a cleaned-up version. */
export function createDictationPolish(options: DictationPolishOptions) {
  const [phase, setPhase] = createSignal<DictationPolishPhase | undefined>(undefined, {
    ownedWrite: true,
  });
  let job: Job | undefined;

  function cancel() {
    if (!job) return;
    clearTimeout(job.timer);
    job.controller.abort();
    job = undefined;
    setPhase(undefined);
    options.onEnd();
  }

  function fail(message: string) {
    cancel();
    showComposerNotice(message);
  }

  function settle(current: Job) {
    clearTimeout(current.timer);
    current.timer = setTimeout(
      () => void polish(current),
      current.streams ? 0 : current.paste ? PASTE_SETTLE_MS : TYPING_SETTLE_MS
    );
  }

  async function polish(current: Job) {
    if (job !== current) return;
    const text = options.text();
    const { start, end } = findDictatedRange(current.before, text);
    const source = text.slice(start, end);
    if (!source) return cancel();
    if (source.length > MAX_POLISH_TEXT_LENGTH)
      return fail('This dictation is too long to polish. Your words are in the prompt.');
    current.sent = text;
    const version = options.version();
    setPhase('polishing');
    const { controller } = current;
    let polished: string;
    try {
      polished = (
        await options.request(
          {
            text: source,
            before: text.slice(Math.max(0, start - MAX_POLISH_CONTEXT_LENGTH), start),
            after: text.slice(end, end + MAX_POLISH_CONTEXT_LENGTH),
          },
          controller.signal
        )
      ).text;
    } catch (error) {
      if (job === current && current.controller === controller)
        fail(
          `Couldn't polish the dictation. ${error instanceof Error ? error.message : String(error)} Your words are unchanged.`
        );
      return;
    }
    if (job !== current || current.controller !== controller) return;
    if (options.version() !== version || options.blocked()) return cancel();
    if (options.markers().some((marker) => source.includes(marker) && !polished.includes(marker)))
      return fail("Couldn't polish the dictation. The result dropped an attachment.");
    cancel();
    const joined = joinDictation(text.slice(0, start), polished, text.slice(end));
    if (joined.text !== text) options.replace(joined.text, joined.caret);
  }

  createEffect(
    () => [options.text(), options.owner()] as const,
    ([text, owner]) => {
      const current = job;
      if (!current) return;
      if (owner !== current.owner) cancel();
      else if (current.sent !== undefined) {
        if (text !== current.sent) cancel();
      } else if (!current.streams && text !== current.before.text) {
        // Sending or clearing the draft leaves nothing to polish.
        if (!text.trim()) cancel();
        else if (current.recordingEnded) settle(current);
      }
    }
  );
  onCleanup(() => {
    clearTimeout(job?.timer);
    job?.controller.abort();
    job = undefined;
  });

  return {
    phase,
    active: () => !!job,
    cancel,
    /** Call before the recording is asked to stop. `before` is the draft without the dictated words. */
    begin(before: Draft, streams: boolean) {
      cancel();
      job = {
        before,
        owner: options.owner(),
        streams,
        recordingEnded: false,
        controller: new AbortController(),
      };
      setPhase('finishing');
    },
    /** Claims the paste that brings the transcript, which must stay text however long it is. */
    claimPaste(event: ClipboardEvent) {
      const current = job;
      if (!current || current.streams) return false;
      if (current.paste) return current.paste === event;
      if (event.clipboardData?.files.length) return false;
      current.paste = event;
      if (current.sent !== undefined) {
        // Something typed while waiting was taken for the transcript. Start over with both.
        current.controller.abort();
        current.controller = new AbortController();
        current.sent = undefined;
        setPhase('finishing');
      }
      return true;
    },
    recordingEnded() {
      const current = job;
      if (!current || current.recordingEnded) return;
      current.recordingEnded = true;
      if (current.streams || options.text() !== current.before.text) settle(current);
      else
        current.timer = setTimeout(() => {
          if (job === current) fail('No dictated text arrived, so there was nothing to polish.');
        }, TRANSCRIPT_TIMEOUT_MS);
    },
  };
}
