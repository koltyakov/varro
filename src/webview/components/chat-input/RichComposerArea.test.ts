import { flush as flushSolid, createSignal } from 'solid-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import { emptyPageIcon, folderIcon, messageTextIcon } from '../../lib/ui-icons';
import { toCssUrl } from '../UiIcon';
import { dismissComposerOverlays } from './composer-overlay-dismiss';
import {
  RichComposerArea,
  extractText,
  findNodeAtOffset,
  type RichComposerChip,
} from './RichComposerArea';

let container: HTMLDivElement | null = null;
let cleanup: (() => void) | undefined;

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class implements ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  cleanup?.();
  flushSolid();
  cleanup = undefined;
  container?.remove();
  flushSolid();
  container = null;
  document.querySelector('.chat-attachment-image-preview')?.remove();
  flushSolid();
  vi.unstubAllGlobals();
});

async function flushAsyncWork(count = 3) {
  for (let index = 0; index < count; index += 1) {
    await Promise.resolve();
  }
}

function setCollapsedSelection(target: Node, offset: number) {
  const selection = window.getSelection();
  const range = document.createRange();
  range.setStart(target, offset);
  range.collapse(true);
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function expectChipUiIcon(element: Element | null | undefined, source: string) {
  expect(element).toBeInstanceOf(HTMLSpanElement);
  expect(element?.classList).toContain('ui-icon');
  expect(element?.classList).toContain('inline-chip-icon');
  if (!(element instanceof HTMLSpanElement)) throw new Error('Expected chip UI icon element');
  expect(element.style.getPropertyValue('--ui-icon-mask')).toBe(toCssUrl(source));
  expect(element.style.getPropertyValue('--ui-icon-width')).toBe('11px');
  expect(element.style.getPropertyValue('--ui-icon-height')).toBe('11px');
}

function renderComposer(props: {
  value: string;
  slashCommandNames?: ReadonlySet<string>;
  commandArgumentHint?: string;
  promptSuggestion?: string;
  cursorOffset: number;
  chips: RichComposerChip[];
  centerCaret?: boolean;
  onInput?: (text: string, cursorOffset: number) => void;
  onKeyDown?: (e: KeyboardEvent) => void;
  onPaste?: (e: ClipboardEvent) => void;
  onPasteInsertion?: Parameters<typeof RichComposerArea>[0]['onPasteInsertion'];
  onChipClick?: (chipId: string) => void;
  onRemoveChip?: (chipId: string) => void;
  onCompressImage?: (chipId: string, event: MouseEvent) => void;
}) {
  cleanup = render(
    () =>
      RichComposerArea({
        editorRef: () => {},
        placeholder: 'Compose',
        centerCaret: props.centerCaret,
        get value() {
          return props.value;
        },
        get slashCommandNames() {
          return props.slashCommandNames;
        },
        get commandArgumentHint() {
          return props.commandArgumentHint;
        },
        get promptSuggestion() {
          return props.promptSuggestion;
        },
        get cursorOffset() {
          return props.cursorOffset;
        },
        get chips() {
          return props.chips;
        },
        isFocused: true,
        showCompletionMenu: false,
        completionItems: [],
        completionSelectedIndex: 0,
        onInput: props.onInput || (() => {}),
        onKeyDown: props.onKeyDown || (() => {}),
        onPaste: props.onPaste || (() => {}),
        onPasteInsertion: props.onPasteInsertion,
        onFocus: () => {},
        onBlur: () => {},
        onClick: () => {},
        onKeyUp: () => {},
        onSelect: () => {},
        onSelectCompletion: () => {},
        onChipClick: props.onChipClick,
        onRemoveChip: props.onRemoveChip,
        onCompressImage: props.onCompressImage,
      }),
    container!
  );
  flushSolid();
}

// Renders a composer whose value and cursor follow its own onInput reports.
function renderControlledComposer(
  value: string,
  cursorOffset = value.length,
  chips: RichComposerChip[] = []
) {
  const [currentValue, setValue] = createSignal(value);
  const [currentCursorOffset, setCursorOffset] = createSignal(cursorOffset);
  renderComposer({
    get value() {
      return currentValue();
    },
    get cursorOffset() {
      return currentCursorOffset();
    },
    chips,
    onInput: (text, nextOffset) => {
      setValue(text);
      setCursorOffset(nextOffset);
    },
  });
}

function authSessionChip(marker: string): RichComposerChip {
  return {
    id: marker,
    type: 'mention-session',
    label: 'Authentication work',
    icon: 'session',
    textMarker: marker,
  };
}

function pressKey(target: EventTarget, init: KeyboardEventInit) {
  const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

function dispatchBeforeInput(target: EventTarget, init: InputEventInit) {
  const event = new InputEvent('beforeinput', { ...init, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

describe('RichComposerArea', () => {
  it('keeps argument hints outside editor text and clipboard and hides them during composition', () => {
    const [hint, setHint] = createSignal(' [question]');
    renderComposer({
      value: '/btw',
      cursorOffset: 4,
      chips: [],
      get commandArgumentHint() {
        return hint();
      },
      promptSuggestion: ' unrelated suggestion',
    });
    const editor = container!.querySelector<HTMLDivElement>('.rich-composer')!;
    const originalText = editor.firstChild!;
    setCollapsedSelection(originalText, 2);
    setHint(' [updated question]');
    flushSolid();
    expect(editor.firstChild).toBe(originalText);
    expect(window.getSelection()?.anchorNode).toBe(originalText);
    expect(window.getSelection()?.anchorOffset).toBe(2);
    expect(editor.dataset.commandArgumentHint).toBe(' [updated question]');
    expect(editor.dataset.promptSuggestion).toBeUndefined();
    expect(editor.getAttribute('aria-autocomplete')).toBe('none');
    expect(extractText(editor)).toBe('/btw');

    const range = document.createRange();
    range.selectNodeContents(editor);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    const setData = vi.fn();
    const event = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { setData } });
    editor.dispatchEvent(event);
    expect(setData).toHaveBeenCalledWith('text/plain', '/btw');
    editor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    flushSolid();
    expect(editor.dataset.commandArgumentHint).toBeUndefined();
  });

  it('does not read reactive highlight inputs in effect callbacks when the CSS API is absent', () => {
    vi.stubGlobal('CSS', undefined);
    const warn = vi.spyOn(console, 'warn');
    const [value] = createSignal('/audit details');
    const [names] = createSignal<ReadonlySet<string>>(new Set(['audit']));
    try {
      renderComposer({
        get value() {
          return value();
        },
        get slashCommandNames() {
          return names();
        },
        cursorOffset: 14,
        chips: [],
      });
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('[STRICT_READ_UNTRACKED]'));
    } finally {
      warn.mockRestore();
    }
  });

  it('updates command highlights for catalog changes without replacing the editor DOM or selection', () => {
    const highlights = new Map<string, Set<Range>>();
    vi.stubGlobal('CSS', { highlights });
    vi.stubGlobal(
      'Highlight',
      class extends Set<Range> {
        constructor(...ranges: Range[]) {
          super(ranges);
        }
      }
    );
    const [value, setValue] = createSignal('  /audit details');
    const [names, setNames] = createSignal<ReadonlySet<string>>(new Set());
    renderComposer({
      get value() {
        return value();
      },
      get slashCommandNames() {
        return names();
      },
      cursorOffset: 16,
      chips: [],
    });
    const editor = container!.querySelector<HTMLElement>('[contenteditable="true"]')!;
    const originalText = editor.firstChild!;
    setCollapsedSelection(originalText, 5);
    expect(highlights.size).toBe(0);
    setNames(new Set(['audit']));
    flushSolid();
    expect([...highlights.get('composer-slash-command')!].map((range) => range.toString())).toEqual(
      ['/audit']
    );
    expect(editor.firstChild).toBe(originalText);
    expect(window.getSelection()?.anchorNode).toBe(originalText);
    expect(window.getSelection()?.anchorOffset).toBe(5);
    setNames(new Set<string>());
    flushSolid();
    expect(highlights.size).toBe(0);
    setNames(new Set(['audit']));
    setValue('/AUDIT updated');
    flushSolid();
    expect([...highlights.get('composer-slash-command')!].map((range) => range.toString())).toEqual(
      ['/AUDIT']
    );
    setValue('/unknown');
    flushSolid();
    expect(highlights.size).toBe(0);
    editor.textContent = '/audit native';
    editor.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();
    expect([...highlights.get('composer-slash-command')!].map((range) => range.toString())).toEqual(
      ['/audit']
    );
    cleanup?.();
    cleanup = undefined;
    expect(highlights.size).toBe(0);
  });

  it('moves on macOS Command+Up keydown and leaves Shift selection to the browser', () => {
    vi.stubGlobal('navigator', { userAgent: 'Macintosh' });
    const value = 'First\nLast';
    renderComposer({ value, cursorOffset: value.length, chips: [] });
    const editor = container!.querySelector<HTMLElement>('.rich-composer')!;
    editor.focus();
    setCollapsedSelection(editor.lastChild!, 4);
    editor.scrollTop = 200;
    const up = { key: 'ArrowUp', metaKey: true };
    expect(pressKey(editor, { ...up, shiftKey: true }).defaultPrevented).toBe(false);
    expect(pressKey(editor, up).defaultPrevented).toBe(true);
    expect(editor.scrollTop).toBe(0);
    expect(window.getSelection()?.focusNode).toBe(editor.firstChild);
    expect(window.getSelection()?.focusOffset).toBe(0);
  });

  it('keeps a native jump to the start before selectionchange reports the new caret', () => {
    const [chips, setChips] = createSignal<RichComposerChip[]>([]);
    const value = 'First line\n' + 'Next line\n'.repeat(40) + 'Last line';
    renderComposer({
      value,
      cursorOffset: value.length,
      get chips() {
        return chips();
      },
    });
    const editor = container!.querySelector<HTMLElement>('[contenteditable="true"]')!;
    editor.focus();
    setCollapsedSelection(editor.firstChild!, 0);
    setChips([]);
    flushSolid();
    expect(window.getSelection()?.focusNode).toBe(editor.firstChild);
    expect(window.getSelection()?.focusOffset).toBe(0);
  });

  it('preserves a native selection on unrelated updates but applies a changed controlled cursor', () => {
    const [chips, setChips] = createSignal<RichComposerChip[]>([]);
    const [cursor, setCursor] = createSignal(12);
    renderComposer({
      value: 'replace this',
      get cursorOffset() {
        return cursor();
      },
      get chips() {
        return chips();
      },
    });
    const editor = container!.querySelector<HTMLElement>('[contenteditable="true"]')!;
    editor.focus();
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(editor);
    selection.removeAllRanges();
    selection.addRange(range);

    // A fresh chip definition array reruns synchronization without changing its content.
    setChips([]);
    flushSolid();
    expect(selection.toString()).toBe('replace this');

    setCursor(3);
    flushSolid();
    expect(selection.isCollapsed).toBe(true);
    expect(selection.anchorOffset).toBe(3);
  });

  it('shows an annotation comment preview with a custom tooltip instead of a native title', async () => {
    vi.useFakeTimers();
    try {
      const chip: RichComposerChip = {
        id: 'file:annotation-1',
        type: 'mention-file',
        label: 'Please check this assumption',
        icon: 'message-text',
        textMarker: '@annotation-1.txt',
        annotation: { selectedText: 'The original passage', note: 'Please check this assumption' },
      };
      const [chips, setChips] = createSignal([chip]);
      renderComposer({
        value: chip.textMarker,
        cursorOffset: chip.textMarker.length,
        get chips() {
          return chips();
        },
      });
      await flushAsyncWork();
      flushSolid();
      const element = container!.querySelector<HTMLElement>('.inline-chip')!;
      expect(element.textContent).toBe(chip.label);
      expectChipUiIcon(element.querySelector('.inline-chip-icon'), messageTextIcon);
      expect(element.querySelector('.file-type-icon')).toBeNull();
      expect(element.hasAttribute('title')).toBe(false);
      expect(element.getAttribute('aria-describedby')).toBeTruthy();
      element.dispatchEvent(new MouseEvent('mouseenter'));
      flushSolid();
      await vi.advanceTimersByTimeAsync(400);
      flushSolid();
      const tooltip = document.querySelector('[role="tooltip"]');
      expect(tooltip?.querySelector('.chat-annotation-tooltip-note')?.textContent).toBe(
        chip.annotation!.note
      );
      expect(tooltip?.querySelector('.chat-annotation-tooltip-quote')?.textContent).toBe(
        chip.annotation!.selectedText
      );
      setChips([{ ...chip, annotation: { ...chip.annotation! } }]);
      flushSolid();
      expect(container!.querySelector('.inline-chip')).toBe(element);
      setChips([]);
      flushSolid();
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
      expect(element.hasAttribute('aria-describedby')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps image chips mounted without serializing their payload while typing', () => {
    const url = `data:image/png;base64,${'A'.repeat(1024 * 1024)}`;
    const [value, setValue] = createSignal('[image.png]');
    const chip: RichComposerChip = {
      id: 'img:1',
      type: 'image',
      label: 'image.png',
      textMarker: '[image.png]',
      previewImage: { url, alt: 'image.png' },
    };
    renderComposer({
      get value() {
        return value();
      },
      get cursorOffset() {
        return value().length;
      },
      get chips() {
        value();
        return [{ ...chip }];
      },
      onInput: (text) => setValue(text),
    });
    const original = container?.querySelector('[data-chip-id="img:1"]');
    expect(original).not.toBeNull();
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      const editor = container!.querySelector<HTMLElement>('[contenteditable="true"]')!;
      for (let index = 0; index < 5; index++) {
        const typed = document.createTextNode('x');
        editor.append(typed);
        setCollapsedSelection(typed, 1);
        flushSolid();
        editor.dispatchEvent(new InputEvent('input', { bubbles: true }));
        flushSolid();
      }
      expect(container?.querySelector('[data-chip-id="img:1"]')).toBe(original);
      expect(stringify.mock.results.every((result) => !String(result.value).includes(url))).toBe(
        true
      );
    } finally {
      stringify.mockRestore();
    }
  });

  it('preserves composing DOM and selection until the committed input is flushed', async () => {
    const [value, setValue] = createSignal('caf');
    const [cursor, setCursor] = createSignal(3);
    const [chips, setChips] = createSignal<RichComposerChip[]>([]);
    const onInput = vi.fn((text: string, offset: number) => {
      setValue(text);
      setCursor(offset);
    });
    renderComposer({
      get value() {
        return value();
      },
      get cursorOffset() {
        return cursor();
      },
      get chips() {
        return chips();
      },
      onInput,
    });
    const editor = container!.querySelector<HTMLDivElement>('.rich-composer')!;
    const textNode = editor.firstChild!;
    editor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    flushSolid();
    textNode.textContent = 'café';
    setCollapsedSelection(textNode, 4);
    flushSolid();
    editor.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        inputType: 'insertCompositionText',
        isComposing: true,
      })
    );
    flushSolid();
    (() => {
      setCursor(0);
      setChips([{ id: 'file', type: 'mention-file', label: 'file.ts', textMarker: '@file.ts' }]);
    })();
    await flushAsyncWork();
    flushSolid();

    expect(onInput).not.toHaveBeenCalled();
    expect(editor.firstChild).toBe(textNode);
    expect(editor.textContent).toBe('café');
    expect(window.getSelection()?.focusNode).toBe(textNode);
    expect(window.getSelection()?.focusOffset).toBe(4);

    editor.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'é' }));
    flushSolid();
    await flushAsyncWork();
    flushSolid();
    expect(onInput).toHaveBeenCalledWith('café', 4);
    expect(value()).toBe('café');
    expect(editor.textContent).toBe('café');

    setValue('controlled replacement');
    flushSolid();
    await flushAsyncWork();
    flushSolid();
    expect(editor.textContent).toBe('controlled replacement');
  });

  it.each([
    { value: '', emptyAfterWithdrawal: 'true' },
    { value: 'Draft ', emptyAfterWithdrawal: 'false' },
  ])(
    'tracks the empty state while text composed after "$value" appears and is withdrawn',
    async ({ value, emptyAfterWithdrawal }) => {
      const onInput = vi.fn();
      renderComposer({ value, cursorOffset: value.length, chips: [], onInput });
      const editor = container!.querySelector<HTMLDivElement>('.rich-composer')!;
      await flushAsyncWork();
      flushSolid();
      const compose = (...nodes: Node[]) => {
        editor.replaceChildren(...nodes);
        setCollapsedSelection(editor, editor.childNodes.length);
        editor.dispatchEvent(
          new InputEvent('input', {
            bubbles: true,
            inputType: 'insertCompositionText',
            isComposing: true,
          })
        );
        flushSolid();
      };
      expect(editor.dataset.empty).toBe(emptyAfterWithdrawal);
      editor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      flushSolid();

      for (const words of ["Let's", "Let's test"]) {
        const text = document.createTextNode(`${value}${words}`);
        compose(text);
        expect(editor.dataset.empty).toBe('false');
        expect(editor.firstChild).toBe(text);
      }

      // Chromium leaves a br behind when a composition empties the editor.
      compose(value ? document.createTextNode(value) : document.createElement('br'));
      expect(editor.dataset.empty).toBe(emptyAfterWithdrawal);
      expect(onInput).not.toHaveBeenCalled();

      editor.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }));
      flushSolid();
      expect(onInput).toHaveBeenLastCalledWith(value, value.length);
      expect(editor.dataset.empty).toBe(emptyAfterWithdrawal);
    }
  );

  it('recovers on non-composing input when compositionend was dropped', () => {
    const onInput = vi.fn();
    renderComposer({ value: '', cursorOffset: 0, chips: [], onInput });
    const editor = container!.querySelector<HTMLDivElement>('.rich-composer')!;
    editor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    flushSolid();
    editor.textContent = 'é';
    setCollapsedSelection(editor.firstChild!, 1);
    flushSolid();
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false }));
    flushSolid();
    expect(onInput).toHaveBeenLastCalledWith('é', 1);

    editor.textContent = 'éx';
    setCollapsedSelection(editor.firstChild!, 2);
    flushSolid();
    editor.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();
    expect(onInput).toHaveBeenLastCalledWith('éx', 2);
  });

  it('flushes a dropped composition before forwarding the next non-composing keydown', () => {
    const onInput = vi.fn();
    const onKeyDown = vi.fn(() => onInput.mock.calls.at(-1));
    renderComposer({ value: '', cursorOffset: 0, chips: [], onInput, onKeyDown });
    const editor = container!.querySelector<HTMLDivElement>('.rich-composer')!;
    editor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    flushSolid();
    editor.textContent = 'é';
    setCollapsedSelection(editor.firstChild!, 1);
    flushSolid();
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    flushSolid();
    expect(onKeyDown).toHaveBeenCalledOnce();
    expect(onKeyDown).toHaveReturnedWith(['é', 1]);
  });

  it.each(['blur', 'focus'])('flushes and resets a pending composition on %s', (type) => {
    const onInput = vi.fn();
    renderComposer({ value: '', cursorOffset: 0, chips: [], onInput });
    const editor = container!.querySelector<HTMLDivElement>('.rich-composer')!;
    editor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    flushSolid();
    editor.textContent = 'ü';
    setCollapsedSelection(editor.firstChild!, 1);
    flushSolid();
    editor.dispatchEvent(new FocusEvent(type));
    flushSolid();
    expect(onInput).toHaveBeenLastCalledWith('ü', 1);

    editor.textContent = 'über';
    setCollapsedSelection(editor.firstChild!, 4);
    flushSolid();
    editor.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();
    expect(onInput).toHaveBeenLastCalledWith('über', 4);
  });

  it.each([{ key: 'Enter', isComposing: true }, { key: 'Enter', keyCode: 229 }, { key: 'Dead' }])(
    'leaves composition keydown $key/$isComposing/$keyCode to the browser',
    (init) => {
      const onInput = vi.fn();
      const onKeyDown = vi.fn();
      renderComposer({ value: 'caf', cursorOffset: 3, chips: [], onInput, onKeyDown });
      const editor = container!.querySelector<HTMLDivElement>('.rich-composer')!;
      editor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      flushSolid();
      editor.firstChild!.textContent = 'café';
      setCollapsedSelection(editor.firstChild!, 4);
      flushSolid();
      const event = pressKey(editor, init);
      flushSolid();
      expect(event.defaultPrevented).toBe(false);
      expect(onInput).not.toHaveBeenCalled();
      expect(onKeyDown).not.toHaveBeenCalled();
    }
  );

  it('does not intercept composition beforeinput inside a session reference', () => {
    const onInput = vi.fn();
    const marker = 'session:ses_auth';
    renderComposer({
      value: marker,
      cursorOffset: 0,
      chips: [{ id: marker, type: 'mention-session', label: 'Session', textMarker: marker }],
      onInput,
    });
    const editor = container!.querySelector<HTMLDivElement>('.rich-composer')!;
    const label = editor.querySelector('.inline-chip-label')!;
    setCollapsedSelection(label.firstChild!, 1);
    flushSolid();
    editor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    flushSolid();
    const event = dispatchBeforeInput(editor, {
      inputType: 'insertCompositionText',
      data: 'é',
      isComposing: true,
    });
    flushSolid();
    expect(event.defaultPrevented).toBe(false);
    expect(onInput).not.toHaveBeenCalled();
  });

  it('shows a non-interactive gym indicator and opens image compression only from right click', () => {
    const onCompressImage = vi.fn();
    const onChipClick = vi.fn();
    renderComposer({
      value: '[image.png]',
      cursorOffset: 0,
      chips: [
        {
          id: 'img:one',
          type: 'image',
          label: 'image.png',
          textMarker: '[image.png]',
          compressible: true,
          compressionHint: 'Large image · 3.0 MB · Right-click to shrink it.',
        },
      ],
      onCompressImage,
      onChipClick,
    });
    const chip = container!.querySelector<HTMLElement>('.inline-chip')!;
    const indicator = chip.querySelector<HTMLElement>('.chip-image-size')!;
    expect(indicator.tagName).toBe('SPAN');
    expect(indicator.title).toContain('3.0 MB');
    expect(chip.classList.contains('image-size-warning')).toBe(true);
    indicator.click();
    flushSolid();
    expect(onCompressImage).not.toHaveBeenCalled();
    expect(onChipClick).toHaveBeenCalledWith('img:one');
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    chip.dispatchEvent(event);
    flushSolid();
    expect(event.defaultPrevented).toBe(true);
    expect(onCompressImage).toHaveBeenCalledTimes(1);
    expect(onCompressImage).toHaveBeenCalledWith('img:one', expect.any(MouseEvent));
    expect(extractText(container!.querySelector('.rich-composer')!)).toBe('[image.png]');
  });
  it('uses a stable accessible label alongside the dynamic placeholder', () => {
    renderComposer({ value: '', cursorOffset: 0, chips: [] });

    const editor = container?.querySelector('.rich-composer');
    expect(editor?.getAttribute('aria-label')).toBe('Message composer');
    expect(editor?.getAttribute('aria-placeholder')).toBe('Compose');
  });

  it('renders session references as non-clickable inline links', () => {
    const onChipClick = vi.fn();
    renderComposer({
      value: 'session:ses_auth',
      cursorOffset: 'session:ses_auth'.length,
      chips: [authSessionChip('session:ses_auth')],
      onChipClick,
    });

    const reference = container?.querySelector<HTMLElement>('.composer-session-reference');
    expect(reference?.textContent).toBe('Authentication work');
    expect(reference?.querySelector('.inline-chip-icon')).not.toBeNull();
    expect(reference?.dataset.chipId).toBeUndefined();
    expect(reference?.getAttribute('contenteditable')).toBeNull();

    reference?.click();
    flushSolid();
    expect(onChipClick).not.toHaveBeenCalled();
  });

  it('replaces a session reference when typing anywhere in its title', () => {
    const onInput = vi.fn();
    const marker = 'session:ses_auth';
    renderComposer({
      value: `before ${marker} after`,
      cursorOffset: `before ${marker}`.length,
      chips: [authSessionChip(marker)],
      onInput,
    });

    const editor = container?.querySelector<HTMLElement>('.rich-composer');
    const label = container?.querySelector<HTMLElement>(
      '.composer-session-reference .inline-chip-label'
    );
    if (!editor || !label?.firstChild) throw new Error('Expected session reference label');
    setCollapsedSelection(label.firstChild, 7);
    flushSolid();

    const event = dispatchBeforeInput(editor, { inputType: 'insertText', data: 'X' });
    flushSolid();

    expect(event.defaultPrevented).toBe(true);
    expect(onInput).toHaveBeenCalledWith('before X after', 'before X'.length);
  });

  it('does not clone a collapsed selection during ordinary beforeinput', () => {
    const onInput = vi.fn();
    renderComposer({ value: 'plain text', cursorOffset: 5, chips: [], onInput });

    const editor = container?.querySelector<HTMLDivElement>('.rich-composer');
    if (!editor?.firstChild) throw new Error('Expected composer text');
    setCollapsedSelection(editor.firstChild, 5);
    flushSolid();
    const cloneContents = vi.spyOn(Range.prototype, 'cloneContents');

    try {
      const event = dispatchBeforeInput(editor, { inputType: 'insertText', data: 'X' });
      flushSolid();

      expect(event.defaultPrevented).toBe(false);
      expect(onInput).not.toHaveBeenCalled();
      expect(cloneContents).not.toHaveBeenCalled();
    } finally {
      cloneContents.mockRestore();
    }
  });

  it('does not inspect a plain-text selection before native Backspace', () => {
    renderComposer({ value: '/review', cursorOffset: 7, chips: [] });

    const editor = container?.querySelector<HTMLDivElement>('.rich-composer');
    if (!editor?.firstChild) throw new Error('Expected composer text');
    setCollapsedSelection(editor.firstChild, 7);
    flushSolid();
    const cloneContents = vi.spyOn(Range.prototype, 'cloneContents');

    try {
      pressKey(editor, { key: 'Backspace' });
      flushSolid();
      dispatchBeforeInput(editor, { inputType: 'deleteContentBackward' });
      flushSolid();

      expect(cloneContents).not.toHaveBeenCalled();
    } finally {
      cloneContents.mockRestore();
    }
  });

  it('deletes a selected session title through the underlying marker', () => {
    const onInput = vi.fn();
    const marker = 'session:ses_auth';
    renderComposer({
      value: `before ${marker} after`,
      cursorOffset: `before ${marker}`.length,
      chips: [authSessionChip(marker)],
      onInput,
    });

    const editor = container?.querySelector<HTMLElement>('.rich-composer');
    const label = container?.querySelector<HTMLElement>(
      '.composer-session-reference .inline-chip-label'
    );
    if (!editor || !label) throw new Error('Expected session reference label');
    const range = document.createRange();
    range.selectNodeContents(label);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    flushSolid();
    selection?.addRange(range);
    flushSolid();
    dispatchBeforeInput(editor, { inputType: 'deleteContentBackward' });
    flushSolid();

    expect(onInput).toHaveBeenCalledWith('before  after', 'before '.length);
  });

  it.each(['Backspace', 'Delete'])(
    'removes a session reference with %s inside its title',
    (key) => {
      const onInput = vi.fn();
      const marker = 'session:ses_auth';
      renderComposer({
        value: `before ${marker} after`,
        cursorOffset: `before ${marker}`.length,
        chips: [authSessionChip(marker)],
        onInput,
      });

      const editor = container?.querySelector<HTMLElement>('.rich-composer');
      const label = container?.querySelector<HTMLElement>(
        '.composer-session-reference .inline-chip-label'
      );
      if (!editor || !label?.firstChild) throw new Error('Expected session reference label');
      setCollapsedSelection(label.firstChild, 7);
      flushSolid();
      pressKey(editor, { key });
      flushSolid();

      expect(onInput).toHaveBeenCalledWith('before  after', 'before '.length);
    }
  );

  it('renders external URLs as editable inline text', () => {
    const onInput = vi.fn();
    renderComposer({
      value: 'See https://iconoir.com',
      cursorOffset: 'See https://iconoir.com'.length,
      chips: [
        {
          id: 'external-link:https://iconoir.com',
          type: 'external-link',
          label: 'https://iconoir.com',
          icon: 'external-link',
          textMarker: 'https://iconoir.com',
        },
      ],
      onInput,
    });

    const reference = container?.querySelector<HTMLElement>('.composer-external-link');
    const editor = container?.querySelector<HTMLElement>('.rich-composer');
    if (!editor) throw new Error('Expected composer editor');
    expect(reference?.textContent).toBe('https://iconoir.com');
    expect(container?.querySelector('.composer-external-link-icon')).toBeInstanceOf(
      HTMLImageElement
    );
    expect(reference?.dataset.chipMarker).toBeUndefined();
    expect(reference?.getAttribute('contenteditable')).toBeNull();
    expect(extractText(editor)).toBe('See https://iconoir.com');
    expect(reference?.querySelector('.link-leading-content')?.textContent).toBe('h');

    const linkText = reference?.lastChild;
    if (!linkText || linkText.nodeType !== Node.TEXT_NODE)
      throw new Error('Expected external link text');
    linkText.textContent = 'ttps://iconoir.dev';
    setCollapsedSelection(linkText, 'ttps://iconoir.dev'.length);
    flushSolid();
    editor.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();

    expect(onInput).toHaveBeenCalledWith(
      'See https://iconoir.dev',
      'See https://iconoir.dev'.length
    );
  });

  it('removes stale external-link formatting when the controlled value no longer has a URL', async () => {
    const url = 'https://iconoir.com';
    const chip: RichComposerChip = {
      id: `external-link:${url}`,
      type: 'external-link',
      label: url,
      icon: 'external-link',
      textMarker: url,
    };
    const [value, setValue] = createSignal(url);

    cleanup = render(
      () =>
        RichComposerArea({
          editorRef: () => {},
          placeholder: 'Compose',
          get value() {
            return value();
          },
          get cursorOffset() {
            return value().length;
          },
          get chips() {
            return value() === url ? [chip] : [];
          },
          isFocused: true,
          showCompletionMenu: false,
          completionItems: [],
          completionSelectedIndex: 0,
          onInput: () => {},
          onKeyDown: () => {},
          onPaste: () => {},
          onFocus: () => {},
          onBlur: () => {},
          onClick: () => {},
          onKeyUp: () => {},
          onSelect: () => {},
          onSelectCompletion: () => {},
        }),
      container!
    );
    flushSolid();
    const editor = container?.querySelector<HTMLElement>('.rich-composer');
    editor?.focus();
    flushSolid();
    expect(editor?.querySelector('.composer-external-link')).not.toBeNull();

    setValue('plain replacement text that can wrap');
    flushSolid();
    await flushAsyncWork();
    flushSolid();

    expect(editor?.querySelector('.composer-external-link')).toBeNull();
    expect(editor?.textContent).toBe('plain replacement text that can wrap');
  });

  it.each([
    {
      type: 'mention-session' as const,
      marker: 'session:ses_auth',
      label: 'Authentication work',
      icon: 'session' as const,
      referenceSelector: '.composer-session-reference',
      startSelector: '.inline-chip-label',
    },
    {
      type: 'external-link' as const,
      marker: 'https://iconoir.com',
      label: 'https://iconoir.com',
      icon: 'external-link' as const,
      referenceSelector: '.composer-external-link',
      startSelector: '.link-leading-label',
    },
  ])('paints the $type icon when selection starts at its first visible character', (item) => {
    renderComposer({
      value: item.marker,
      cursorOffset: item.marker.length,
      chips: [
        {
          id: `${item.type}:${item.marker}`,
          type: item.type,
          label: item.label,
          icon: item.icon,
          textMarker: item.marker,
        },
      ],
    });

    const editor = container?.querySelector<HTMLElement>('.rich-composer');
    const reference = container?.querySelector<HTMLElement>(item.referenceSelector);
    const startNode = reference?.querySelector(item.startSelector)?.firstChild;
    const lastChild = reference?.lastChild;
    const endNode =
      lastChild?.nodeType === Node.TEXT_NODE ? lastChild : (lastChild?.lastChild ?? null);
    if (!editor || !reference || !startNode || !endNode) {
      throw new Error('Expected editable reference content');
    }

    editor.focus();
    flushSolid();
    const range = document.createRange();
    range.setStart(startNode, 0);
    flushSolid();
    range.setEnd(endNode, endNode.textContent?.length ?? 0);
    flushSolid();
    const selection = window.getSelection();
    selection?.removeAllRanges();
    flushSolid();
    selection?.addRange(range);
    flushSolid();
    document.dispatchEvent(new Event('selectionchange'));
    flushSolid();

    expect(reference.querySelector('.inline-chip-icon-wrap')?.classList).toContain(
      'selection-crossed'
    );
    expect(reference.classList).toContain('selection-end-crossed');
  });

  it('moves text typed after a URL into plain composer text', () => {
    const onInput = vi.fn();
    renderComposer({
      value: 'https://iconoir.com',
      cursorOffset: 'https://iconoir.com'.length,
      chips: [
        {
          id: 'external-link:https://iconoir.com',
          type: 'external-link',
          label: 'https://iconoir.com',
          icon: 'external-link',
          textMarker: 'https://iconoir.com',
        },
      ],
      onInput,
    });

    const editor = container?.querySelector<HTMLElement>('.rich-composer');
    const reference = container?.querySelector<HTMLElement>('.composer-external-link');
    const linkText = reference?.lastChild;
    if (!editor || !linkText || linkText.nodeType !== Node.TEXT_NODE) {
      throw new Error('Expected editable external link');
    }
    editor.focus();
    flushSolid();
    linkText.textContent = "ttps://iconoir.com what's this";
    setCollapsedSelection(linkText, "ttps://iconoir.com what's this".length);
    flushSolid();
    editor.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();

    expect(reference.textContent).toBe('https://iconoir.com');
    expect(reference.nextSibling?.textContent).toBe(" what's this");
    expect(onInput).toHaveBeenCalledWith(
      "https://iconoir.com what's this",
      "https://iconoir.com what's this".length
    );
    expect(document.activeElement).toBe(editor);
  });

  it.each(['plain text', 'link label', 'controlled value'])(
    'keeps a text continuation after the caret before an external link when editing %s',
    (entry) => {
      const href = 'https://github.com/koltyakov/varro/discussions/42';
      const prefix = 'When I pasted ';
      const [value, setValue] = createSignal(href);
      const [cursor, setCursor] = createSignal(0);
      const onInput = vi.fn((text: string, offset: number) => {
        (() => {
          setValue(text);
          setCursor(offset);
        })();
      });
      renderComposer({
        get value() {
          return value();
        },
        get cursorOffset() {
          return cursor();
        },
        chips: [
          { id: href, type: 'external-link', label: href, icon: 'external-link', textMarker: href },
        ],
        onInput,
      });
      const editor = container!.querySelector<HTMLElement>('.rich-composer')!;
      const reference = editor.querySelector('.composer-external-link')!;
      if (entry === 'controlled value') {
        onInput(`${prefix}${href}`, prefix.length);
      } else {
        const inserted =
          entry === 'link label'
            ? reference.querySelector('.link-leading-label')!.firstChild!
            : document.createTextNode('');
        if (entry === 'plain text') reference.before(inserted);
        inserted.textContent = `${prefix}${inserted.textContent}`;
        setCollapsedSelection(inserted, prefix.length);
        flushSolid();
        editor.dispatchEvent(
          new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ' ' })
        );
        flushSolid();
      }
      flushSolid();
      const text = editor.firstChild!;

      expect(onInput).toHaveBeenLastCalledWith(`${prefix}${href}`, prefix.length);
      expect(text.textContent).toBe(`${prefix}\u200B`);
      expect(window.getSelection()?.focusNode).toBe(text);
      expect(window.getSelection()?.focusOffset).toBe(prefix.length);
      expect(extractText(editor)).toBe(`${prefix}${href}`);
      expect(findNodeAtOffset(editor, prefix.length)).toEqual({
        node: text,
        offset: prefix.length,
      });

      if (!(text instanceof Text)) throw new Error('Expected plain text before URL');
      text.insertData(prefix.length, 'more ');
      setCollapsedSelection(text, prefix.length + 5);
      flushSolid();
      editor.dispatchEvent(
        new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ' ' })
      );
      flushSolid();
      expect(onInput).toHaveBeenLastCalledWith(`${prefix}more ${href}`, prefix.length + 5);
      expect(text.data).toBe(`${prefix}more \u200B`);
      expect(editor.querySelector('.composer-external-link')?.textContent).toBe(href);
    }
  );

  it('inserts a typed space after a URL as plain composer text', () => {
    const onInput = vi.fn();
    renderComposer({
      value: 'https://iconoir.com',
      cursorOffset: 'https://iconoir.com'.length,
      chips: [
        {
          id: 'external-link:https://iconoir.com',
          type: 'external-link',
          label: 'https://iconoir.com',
          icon: 'external-link',
          textMarker: 'https://iconoir.com',
        },
      ],
      onInput,
    });

    const editor = container?.querySelector<HTMLElement>('.rich-composer');
    const reference = container?.querySelector<HTMLElement>('.composer-external-link');
    const linkText = reference?.lastChild;
    if (!editor || !linkText || linkText.nodeType !== Node.TEXT_NODE) {
      throw new Error('Expected editable external link');
    }
    editor.focus();
    flushSolid();
    setCollapsedSelection(linkText, 'ttps://iconoir.com'.length);
    flushSolid();
    const event = dispatchBeforeInput(editor, { inputType: 'insertText', data: ' ' });
    flushSolid();

    expect(event.defaultPrevented).toBe(true);
    expect(onInput).toHaveBeenCalledWith('https://iconoir.com ', 'https://iconoir.com '.length);
    expect(document.activeElement).toBe(editor);
  });

  it.each([
    { key: 'Backspace', cursor: 'before session:ses_auth'.length },
    { key: 'Delete', cursor: 'before '.length },
  ])('deletes a whole session reference with $key', ({ key, cursor }) => {
    const onInput = vi.fn();
    const onRemoveChip = vi.fn();
    const value = 'before session:ses_auth after';
    renderComposer({
      value,
      cursorOffset: cursor,
      chips: [authSessionChip('session:ses_auth')],
      onInput,
      onRemoveChip,
    });

    const editor = container?.querySelector<HTMLElement>('.rich-composer');
    if (!editor) throw new Error('Expected composer editor');
    const target = findNodeAtOffset(editor, cursor);
    if (!target) throw new Error('Expected cursor target');
    setCollapsedSelection(target.node, target.offset);
    flushSolid();
    pressKey(editor, { key });
    flushSolid();

    expect(onInput).toHaveBeenCalledWith('before  after', 'before '.length);
    expect(onRemoveChip).toHaveBeenCalledWith('session:ses_auth');
  });

  describe.each([
    ['U+200B', '\u200B'],
    ['U+2060', '\u2060'],
  ])('with a %s caret spacer', (_name, spacerText) => {
    it('maps chip-end offsets onto the invisible caret spacer after the chip', () => {
      const editor = document.createElement('div');
      const chip = document.createElement('span');
      chip.dataset.chipMarker = '@README.md';
      const spacer = document.createTextNode(spacerText);

      editor.appendChild(chip);
      editor.appendChild(spacer);

      expect(findNodeAtOffset(editor, '@README.md'.length)).toEqual({ node: spacer, offset: 1 });
      expect(extractText(editor)).toBe('@README.md');
    });

    it('maps offsets after a chip spacer onto following typed text', () => {
      const editor = document.createElement('div');
      const chip = document.createElement('span');
      chip.dataset.chipMarker = '[Image]';
      const spacerAndText = document.createTextNode(`${spacerText} hello`);

      editor.appendChild(chip);
      editor.appendChild(spacerAndText);

      expect(findNodeAtOffset(editor, '[Image]'.length + 1)).toEqual({
        node: spacerAndText,
        offset: 2,
      });
      expect(findNodeAtOffset(editor, '[Image]'.length + 6)).toEqual({
        node: spacerAndText,
        offset: 7,
      });
      expect(extractText(editor)).toBe('[Image] hello');
    });

    it('skips the spacer when mapping offsets inside nested editable text', () => {
      const editor = document.createElement('div');
      const nested = document.createElement('span');
      const nestedText = document.createTextNode(`${spacerText}ab`);
      const trailingText = document.createTextNode(`c${spacerText}d`);
      nested.append(nestedText);
      editor.append(nested, trailingText);

      expect(findNodeAtOffset(editor, 0)).toEqual({ node: nestedText, offset: 1 });
      expect(findNodeAtOffset(editor, 4)).toEqual({ node: trailingText, offset: 3 });
      expect(extractText(editor)).toBe('abcd');
    });
  });

  it('joins text to a session reference but keeps a breakable spacer after a file chip', () => {
    const session = 'session:ses_auth';
    const file = '@README.md';
    const value = `${session}; ${file}; end`;
    renderComposer({
      value,
      cursorOffset: value.length,
      chips: [
        authSessionChip(session),
        { id: file, type: 'mention-file', label: 'README.md', icon: 'file', textMarker: file },
      ],
    });

    const editor = container!.querySelector<HTMLElement>('.rich-composer')!;
    expect(editor.querySelector('.composer-session-reference')?.nextSibling?.textContent).toBe(
      '\u2060; '
    );
    expect(editor.querySelector('.inline-chip')?.nextSibling?.textContent).toBe('\u200B; end');
    expect(extractText(editor)).toBe(value);
  });

  it('crosses an atomic chip that directly follows a session reference', () => {
    const session = 'session:ses_auth';
    const file = '@README.md';
    renderComposer({
      value: `${session}${file}`,
      cursorOffset: `${session}${file}`.length,
      chips: [
        authSessionChip(session),
        { id: file, type: 'mention-file', label: 'README.md', icon: 'file', textMarker: file },
      ],
    });

    const editor = container!.querySelector<HTMLElement>('.rich-composer')!;
    const sessionSpacer = editor.querySelector('.composer-session-reference')!.nextSibling;
    const end = findNodeAtOffset(editor, `${session}${file}`.length)!;
    setCollapsedSelection(end.node, end.offset);
    flushSolid();
    pressKey(editor, { key: 'ArrowLeft' });
    flushSolid();

    expect(sessionSpacer?.textContent).toBe('\u2060');
    expect(window.getSelection()?.focusNode).toBe(sessionSpacer);
    expect(window.getSelection()?.focusOffset).toBe(1);
  });

  it('maps offsets beyond a nested editable span onto following text', () => {
    const editor = document.createElement('div');
    const link = document.createElement('span');
    const linkText = document.createTextNode('link');
    const trailingText = document.createTextNode(' next');
    link.appendChild(linkText);
    editor.append(link, trailingText);

    expect(findNodeAtOffset(editor, 'link '.length)).toEqual({
      node: trailingText,
      offset: 1,
    });
  });

  it('inserts plain text paste through onInput', () => {
    const onInput = vi.fn();
    const onPasteInsertion = vi.fn();

    renderComposer({ value: '', cursorOffset: 0, chips: [], onInput, onPasteInsertion });

    const editor = container?.querySelector<HTMLDivElement>('.rich-composer');
    editor?.focus();
    flushSolid();
    if (editor) setCollapsedSelection(editor, 0);
    flushSolid();

    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: { getData: (type: string) => (type === 'text/plain' ? 'pasted text' : '') },
    });

    editor?.dispatchEvent(event);
    flushSolid();

    expect(onInput).toHaveBeenCalledWith('pasted text', 11);
    expect(onPasteInsertion).toHaveBeenCalledWith(event, {
      start: 0,
      end: 11,
      text: 'pasted text',
      value: 'pasted text',
    });
  });

  it.each(['insertText', 'insertReplacementText', 'insertCompositionText'])(
    'keeps multiline %s input in the controlled line-break format',
    (inputType) => {
      const onInput = vi.fn();
      renderComposer({ value: 'before after', cursorOffset: 7, chips: [], onInput });
      const editor = container!.querySelector<HTMLDivElement>('.rich-composer')!;
      setCollapsedSelection(editor.firstChild!, 7);
      flushSolid();
      const text = 'first\nsecond\n\nlast';
      const event = dispatchBeforeInput(editor, { inputType, data: text });
      flushSolid();

      expect(event.defaultPrevented).toBe(true);
      expect(onInput).toHaveBeenCalledWith(`before ${text}after`, 7 + text.length);
    }
  );

  it('inserts exactly one controlled newline on Shift+Enter', () => {
    const onInput = vi.fn();
    const value = 'something';
    renderComposer({ value, cursorOffset: value.length, chips: [], onInput });

    const editor = container?.querySelector<HTMLDivElement>('.rich-composer');
    if (!editor?.firstChild) throw new Error('Expected populated composer editor');
    setCollapsedSelection(editor.firstChild, value.length);
    flushSolid();
    const event = pressKey(editor, { key: 'Enter', shiftKey: true });
    flushSolid();

    expect(event.defaultPrevented).toBe(true);
    expect(onInput).toHaveBeenCalledWith('something\n', 'something\n'.length);
  });

  it('centers the active caret in one coalesced frame and cancels pending work on cleanup', () => {
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 42);
    const cancelFrame = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    const originalRangeRect = Range.prototype.getBoundingClientRect;
    let caretTop = 170;
    let editor: HTMLDivElement | undefined;
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => new DOMRect(0, caretTop - (editor?.scrollTop ?? 0), 0, 20),
    });
    try {
      renderComposer({
        value: 'First\nSecond\nThird',
        cursorOffset: 5,
        chips: [],
        centerCaret: true,
      });
      editor = container!.querySelector<HTMLDivElement>('.rich-composer')!;
      editor.getBoundingClientRect = () => new DOMRect(0, 100, 200, 48);
      editor.focus();
      flushSolid();
      setCollapsedSelection(editor.firstChild!, 5);
      flushSolid();
      editor.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowUp', bubbles: true }));
      flushSolid();
      editor.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowUp', bubbles: true }));
      flushSolid();
      expect(frame).toHaveBeenCalledTimes(1);
      frame.mock.calls[0]![0](0);
      expect(editor.scrollTop).toBe(56);
      caretTop = 126;
      editor.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowUp', bubbles: true }));
      flushSolid();
      frame.mock.calls[1]![0](0);
      expect(editor.scrollTop).toBe(12);
      editor.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowDown', bubbles: true }));
      flushSolid();
      cleanup?.();
      flushSolid();
      cleanup = undefined;
      expect(cancelFrame).toHaveBeenCalledWith(42);
    } finally {
      cleanup?.();
      flushSolid();
      cleanup = undefined;
      frame.mockRestore();
      cancelFrame.mockRestore();
      if (originalRangeRect) {
        Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
          configurable: true,
          value: originalRangeRect,
        });
      } else {
        Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
        flushSolid();
      }
      flushSolid();
    }
  });

  it('scrolls to reveal the caret after Shift+Enter', async () => {
    const originalRangeRect = Range.prototype.getBoundingClientRect;
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => new DOMRect(0, 220, 0, 20),
    });

    try {
      renderControlledComposer('last visible line');

      const editor = container?.querySelector<HTMLDivElement>('.rich-composer');
      if (!editor?.firstChild) throw new Error('Expected populated composer editor');
      editor.focus();
      flushSolid();
      editor.scrollTop = 40;
      editor.getBoundingClientRect = () => new DOMRect(0, 20, 0, 180);
      setCollapsedSelection(editor.firstChild, 'last visible line'.length);
      flushSolid();

      pressKey(editor, { key: 'Enter', shiftKey: true });
      flushSolid();
      await flushAsyncWork();
      flushSolid();

      expect(editor.scrollTop).toBe(80);
    } finally {
      if (originalRangeRect) {
        Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
          configurable: true,
          value: originalRangeRect,
        });
      } else {
        Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
        flushSolid();
      }
      flushSolid();
    }
  });

  it('keeps revealing trailing blank lines when the collapsed range has no bounds', async () => {
    const originalRangeRect = Range.prototype.getBoundingClientRect;
    const originalElementRect = HTMLElement.prototype.getBoundingClientRect;
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => new DOMRect(),
    });
    Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
      configurable: true,
      writable: true,
      value: function (this: HTMLElement) {
        if (this.dataset.caretMeasure) {
          const editor = this.closest<HTMLElement>('.rich-composer')!;
          const top = 180 + editor.querySelectorAll('br').length * 20 - editor.scrollTop;
          return new DOMRect(0, top, 0, 20);
        }
        return originalElementRect.call(this);
      },
    });

    try {
      renderControlledComposer('last visible line');

      const editor = container?.querySelector<HTMLDivElement>('.rich-composer');
      if (!editor?.firstChild) throw new Error('Expected populated composer editor');
      editor.focus();
      flushSolid();
      editor.getBoundingClientRect = () => new DOMRect(0, 20, 0, 180);
      setCollapsedSelection(editor.firstChild, 'last visible line'.length);
      flushSolid();

      for (let index = 0; index < 4; index++) {
        pressKey(editor, { key: 'Enter', shiftKey: true });
        flushSolid();
        await flushAsyncWork();
        flushSolid();
      }

      expect(extractText(editor)).toBe('last visible line\n\n\n\n');
      expect(editor.scrollTop).toBe(80);
      expect(editor.querySelector('[data-caret-measure]')).toBeNull();

      for (let index = 0; index < 3; index++) {
        pressKey(editor, { key: 'Backspace' });
        flushSolid();
        await flushAsyncWork();
        flushSolid();
      }

      const placeholder = editor.querySelector<HTMLElement>('[data-caret-placeholder]');
      expect(extractText(editor)).toBe('last visible line\n');
      expect(window.getSelection()?.focusNode).toBe(placeholder?.firstChild);
      expect(window.getSelection()?.focusOffset).toBe(1);
    } finally {
      if (originalRangeRect) {
        Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
          configurable: true,
          value: originalRangeRect,
        });
      } else {
        Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
        flushSolid();
      }
      flushSolid();
      Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
        configurable: true,
        writable: true,
        value: originalElementRect,
      });
    }
  });

  it('keeps the caret on the inserted line before an existing blank line', async () => {
    const firstBlock =
      'From: GPT-5.6 Sol Default\nTo: GPT-5.6 Sol High\nNormal: GPT-5.6 Sol Default -> High';
    const secondBlock =
      'From: GPT-5.6 Sol Default\nTo: GPT-5.6 Luna Default\nNormal: GPT-5.6 Sol Default -> GPT-5.6 Luna Default';

    renderControlledComposer(`${firstBlock}\n\n${secondBlock}`, firstBlock.length);

    const editor = container?.querySelector<HTMLDivElement>('.rich-composer');
    if (!editor) throw new Error('Expected composer editor');
    editor.focus();
    flushSolid();
    const target = findNodeAtOffset(editor, firstBlock.length);
    if (!target) throw new Error('Expected cursor target');
    setCollapsedSelection(target.node, target.offset);
    flushSolid();

    pressKey(editor, { key: 'Enter', shiftKey: true });
    flushSolid();
    await flushAsyncWork();
    flushSolid();

    const selection = window.getSelection();
    if (!selection?.rangeCount) throw new Error('Expected composer selection');
    const prefixRange = document.createRange();
    prefixRange.selectNodeContents(editor);
    prefixRange.setEnd(selection.focusNode!, selection.focusOffset);
    flushSolid();
    const prefix = document.createElement('div');
    prefix.appendChild(prefixRange.cloneContents());

    expect(extractText(editor)).toBe(`${firstBlock}\n\n\n${secondBlock}`);
    expect(extractText(prefix)).toBe(`${firstBlock}\n`);
  });

  it('renders a visible caret line when Shift+Enter follows an image chip', async () => {
    const marker = '[Image]';
    const chip: RichComposerChip = {
      id: 'img:1',
      type: 'image',
      label: 'Image',
      icon: 'image',
      textMarker: marker,
    };

    renderControlledComposer(marker, marker.length, [chip]);

    const editor = container?.querySelector<HTMLDivElement>('.rich-composer');
    if (!editor) throw new Error('Expected composer editor');
    await flushAsyncWork();
    flushSolid();
    const target = findNodeAtOffset(editor, marker.length);
    if (!target) throw new Error('Expected cursor target');
    setCollapsedSelection(target.node, target.offset);
    flushSolid();

    const event = pressKey(editor, { key: 'Enter', shiftKey: true });
    flushSolid();
    await flushAsyncWork();
    flushSolid();

    expect(event.defaultPrevented).toBe(true);
    expect(extractText(editor)).toBe(`${marker}\n`);
    const placeholder = editor.querySelector('[data-caret-placeholder]');
    expect(editor.querySelectorAll('br')).toHaveLength(1);
    expect(placeholder).toBeInstanceOf(HTMLSpanElement);
    expect(window.getSelection()?.focusNode).toBe(placeholder?.firstChild);
    expect(window.getSelection()?.focusOffset).toBe(1);
  });

  it('continues a hyphen bullet on Shift+Enter', () => {
    const onInput = vi.fn();
    const value = '- Bullet item 1';
    renderComposer({ value, cursorOffset: value.length, chips: [], onInput });

    const editor = container?.querySelector<HTMLDivElement>('.rich-composer');
    if (!editor?.firstChild) throw new Error('Expected populated composer editor');
    setCollapsedSelection(editor.firstChild, value.length);
    flushSolid();
    const event = pressKey(editor, { key: 'Enter', shiftKey: true });
    flushSolid();

    expect(event.defaultPrevented).toBe(true);
    expect(onInput).toHaveBeenCalledWith('- Bullet item 1\n- ', '- Bullet item 1\n- '.length);
  });

  it('removes an empty hyphen bullet on Shift+Enter', () => {
    const onInput = vi.fn();
    const value = '- Bullet item 1\n- Bullet item 2\n- ';
    renderComposer({ value, cursorOffset: value.length, chips: [], onInput });

    const editor = container?.querySelector<HTMLDivElement>('.rich-composer');
    if (!editor) throw new Error('Expected composer editor');
    const target = findNodeAtOffset(editor, value.length);
    if (!target) throw new Error('Expected cursor target');
    setCollapsedSelection(target.node, target.offset);
    flushSolid();
    const event = pressKey(editor, { key: 'Enter', shiftKey: true });
    flushSolid();

    const expected = '- Bullet item 1\n- Bullet item 2\n';
    expect(event.defaultPrevented).toBe(true);
    expect(onInput).toHaveBeenCalledWith(expected, expected.length);
  });

  it('renders a trailing newline with a stable blank-line caret position', () => {
    const value = '- Bullet item 1\n- Bullet item 2\n';
    renderComposer({ value, cursorOffset: value.length, chips: [] });

    const editor = container?.querySelector<HTMLDivElement>('.rich-composer');
    if (!editor) throw new Error('Expected composer editor');
    const placeholder = editor.querySelector<HTMLElement>('[data-caret-placeholder]');
    const target = findNodeAtOffset(editor, value.length);

    expect(extractText(editor)).toBe(value);
    expect(placeholder).toBeInstanceOf(HTMLSpanElement);
    expect(target).toEqual({
      node: placeholder?.firstChild,
      offset: 1,
    });
  });

  it('renders an atomic chip at the start of a line with a caret stop before it', () => {
    const marker = '[Image 1]';
    const value = `Tests\n${marker}`;
    renderComposer({
      value,
      cursorOffset: 'Tests\n'.length,
      chips: [
        {
          id: 'img:1',
          type: 'image',
          label: 'Image 1',
          icon: 'image',
          textMarker: marker,
        },
      ],
    });

    const editor = container?.querySelector<HTMLElement>('.rich-composer');
    if (!editor) throw new Error('Expected composer editor');
    const lineBreak = editor.querySelector('br');
    const leadingSpacer = lineBreak?.nextSibling;

    expect(editor.querySelectorAll('br')).toHaveLength(1);
    expect(editor.querySelector('[data-caret-placeholder]')).toBeNull();
    expect(leadingSpacer?.nodeType).toBe(Node.TEXT_NODE);
    expect(leadingSpacer?.textContent).toBe('\u200B');
    expect(leadingSpacer?.nextSibling).toBe(editor.querySelector('.inline-chip'));
    expect(extractText(editor)).toBe(value);
    expect(findNodeAtOffset(editor, 'Tests\n'.length)).toEqual({
      node: leadingSpacer,
      offset: 1,
    });
  });

  it('removes the newline before a line-start atomic chip with Backspace', () => {
    const marker = '[Image 1]';
    const value = `Tests\n${marker}`;
    const onInput = vi.fn();
    renderComposer({
      value,
      cursorOffset: 'Tests\n'.length,
      chips: [
        {
          id: 'img:1',
          type: 'image',
          label: 'Image 1',
          icon: 'image',
          textMarker: marker,
        },
      ],
      onInput,
    });

    const editor = container?.querySelector<HTMLElement>('.rich-composer');
    if (!editor) throw new Error('Expected composer editor');
    const target = findNodeAtOffset(editor, 'Tests\n'.length);
    if (!target) throw new Error('Expected cursor target');
    setCollapsedSelection(target.node, target.offset);
    flushSolid();
    const event = pressKey(editor, { key: 'Backspace' });
    flushSolid();

    expect(event.defaultPrevented).toBe(true);
    expect(onInput).toHaveBeenCalledWith(`Tests${marker}`, 'Tests'.length);
  });

  it('removes a whole atomic chip with Backspace from its trailing caret stop', () => {
    const marker = '[Image 4]';
    const value = `sdsds ${marker}`;
    const onInput = vi.fn();
    const onRemoveChip = vi.fn();
    renderComposer({
      value,
      cursorOffset: value.length,
      chips: [
        {
          id: 'img:4',
          type: 'image',
          label: 'Image 4',
          icon: 'image',
          textMarker: marker,
        },
      ],
      onInput,
      onRemoveChip,
    });

    const editor = container?.querySelector<HTMLElement>('.rich-composer');
    if (!editor) throw new Error('Expected composer editor');
    const target = findNodeAtOffset(editor, value.length);
    if (!target) throw new Error('Expected cursor target');
    setCollapsedSelection(target.node, target.offset);
    flushSolid();
    const event = pressKey(editor, { key: 'Backspace' });
    flushSolid();

    expect(event.defaultPrevented).toBe(true);
    expect(onInput).toHaveBeenCalledWith('sdsds ', 'sdsds '.length);
    expect(onRemoveChip).toHaveBeenCalledWith('img:4');
  });

  it.each([
    ['mention-file', ' '],
    ['mention-agent', ' '],
    ['mention-skill', ' '],
    ['image', ''],
  ] as const)('crosses a terminal %s chip with one horizontal arrow press', (type, separator) => {
    const marker = `[${type}]`;
    const prefix = 'before ';
    const value = `${prefix}${marker}${separator}`;
    renderComposer({
      value,
      cursorOffset: prefix.length + marker.length,
      chips: [
        {
          id: type,
          type,
          label: type,
          textMarker: marker,
        },
      ],
    });

    const editor = container?.querySelector<HTMLElement>('.rich-composer');
    if (!editor) throw new Error('Expected composer editor');
    const target = findNodeAtOffset(editor, value.length);
    if (!target) throw new Error('Expected cursor target');
    setCollapsedSelection(target.node, target.offset);
    flushSolid();

    const getPrefix = () => {
      const selection = window.getSelection();
      if (!selection?.focusNode) throw new Error('Expected composer selection');
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.setEnd(selection.focusNode, selection.focusOffset);
      const fragment = document.createElement('div');
      fragment.appendChild(range.cloneContents());
      return extractText(fragment);
    };

    const left = pressKey(editor, { key: 'ArrowLeft' });
    flushSolid();
    expect(left.defaultPrevented).toBe(true);
    expect(getPrefix()).toBe(prefix);

    const right = pressKey(editor, { key: 'ArrowRight' });
    flushSolid();
    expect(right.defaultPrevented).toBe(true);
    expect(getPrefix()).toBe(value);
    const selection = window.getSelection();
    const trailingSpacer = editor.querySelector('[data-chip-marker]')?.nextSibling;
    if (separator) {
      expect(selection?.focusNode).toBe(trailingSpacer);
      expect(selection?.focusOffset).toBe(2);
    } else {
      expect(selection?.focusNode).toBe(editor);
      expect(selection?.focusOffset).toBe(
        Array.from(editor.childNodes).indexOf(trailingSpacer!) + 1
      );
    }
  });

  it('replaces a selection spanning a session reference when pasting', () => {
    const onInput = vi.fn();
    const marker = 'session:ses_auth';
    renderComposer({
      value: `before ${marker} after`,
      cursorOffset: `before ${marker} after`.length,
      chips: [authSessionChip(marker)],
      onInput,
    });

    const editor = container?.querySelector<HTMLElement>('.rich-composer');
    const label = container?.querySelector<HTMLElement>(
      '.composer-session-reference .inline-chip-label'
    );
    if (!editor || !label?.firstChild) throw new Error('Expected session reference');
    const range = document.createRange();
    range.selectNodeContents(label.firstChild);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    flushSolid();
    selection?.addRange(range);
    flushSolid();

    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: { getData: (type: string) => (type === 'text/plain' ? 'replacement' : '') },
    });
    editor.dispatchEvent(event);
    flushSolid();

    expect(onInput).toHaveBeenCalledWith('before replacement after', 'before replacement'.length);
  });

  it('reports the live selection when paste handling prevents the paste', () => {
    const onInput = vi.fn();
    const onPasteInsertion = vi.fn();

    renderComposer({
      value: '@README.md',
      cursorOffset: 10,
      chips: [],
      onInput,
      onPaste: (event) => event.preventDefault(),
      onPasteInsertion,
    });

    const editor = container?.querySelector<HTMLDivElement>('.rich-composer');
    if (!editor?.firstChild) throw new Error('Expected populated composer editor');
    setCollapsedSelection(editor.firstChild, 0);
    flushSolid();
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: { getData: (type: string) => (type === 'text/plain' ? '@README.md' : '') },
    });

    editor?.dispatchEvent(event);
    flushSolid();

    expect(onInput).not.toHaveBeenCalled();
    expect(onPasteInsertion).toHaveBeenCalledWith(event, {
      start: 0,
      end: 0,
      text: '',
      value: '@README.md',
    });
  });

  it('accepts input immediately after syncing the controlled value', () => {
    const onInput = vi.fn();

    renderComposer({ value: 'restored draft', cursorOffset: 14, chips: [], onInput });

    const editor = container?.querySelector<HTMLDivElement>('.rich-composer');
    if (!editor) throw new Error('Expected composer editor');

    editor.textContent = 'updated draft';
    editor.focus();
    flushSolid();
    setCollapsedSelection(editor.firstChild || editor, 13);
    flushSolid();
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    flushSolid();

    expect(onInput).toHaveBeenCalledWith('updated draft', 13);
  });

  it('discards a native undo mutation after controlled history restoration', () => {
    const onInput = vi.fn();
    renderComposer({ value: '123', cursorOffset: 3, chips: [], onInput });

    const editor = container?.querySelector<HTMLDivElement>('.rich-composer');
    if (!editor) throw new Error('Expected composer editor');
    editor.textContent = '123123';
    editor.dispatchEvent(
      new InputEvent('input', { bubbles: true, inputType: 'historyUndo', data: null })
    );
    flushSolid();

    expect(editor.textContent).toBe('123');
    expect(onInput).not.toHaveBeenCalled();
  });

  it('copies the underlying chip markers instead of visible labels', () => {
    const chip: RichComposerChip = {
      id: 'file:/workspace/README.md',
      type: 'mention-file',
      label: 'README.md',
      icon: 'file',
      textMarker: '@README.md',
    };

    renderComposer({ value: 'Review @README.md please', cursorOffset: 22, chips: [chip] });

    const editor = container?.querySelector<HTMLDivElement>('.rich-composer');
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(editor!);
    selection?.removeAllRanges();
    flushSolid();
    selection?.addRange(range);
    flushSolid();

    const setData = vi.fn();
    const event = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: { setData },
    });

    editor?.dispatchEvent(event);
    flushSolid();

    expect(setData).toHaveBeenCalledWith('text/plain', 'Review @README.md please');
  });

  it('removes attachment state when a chip disappears from the composer input', async () => {
    const chip: RichComposerChip = {
      id: 'file:/workspace/README.md',
      type: 'mention-file',
      label: 'README.md',
      icon: 'file',
      textMarker: '@README.md',
    };
    const onInput = vi.fn();
    const onRemoveChip = vi.fn();

    renderComposer({
      value: '@README.md',
      cursorOffset: 0,
      chips: [chip],
      onInput,
      onRemoveChip,
    });

    const editor = container?.querySelector<HTMLDivElement>('.rich-composer');
    if (!editor) throw new Error('Expected composer editor');

    await flushAsyncWork();
    flushSolid();
    editor.textContent = '';
    editor.focus();
    flushSolid();
    setCollapsedSelection(editor, 0);
    flushSolid();
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    flushSolid();

    expect(onInput).toHaveBeenCalledWith('', 0);
    expect(onRemoveChip).toHaveBeenCalledWith('file:/workspace/README.md');
  });

  it('marks the editor empty after content is cleared', async () => {
    renderComposer({ value: '', cursorOffset: 0, chips: [] });

    const editor = container?.querySelector<HTMLDivElement>('.rich-composer');
    if (!editor) throw new Error('Expected composer editor');

    await flushAsyncWork();
    flushSolid();
    expect(editor.dataset.empty).toBe('true');

    editor.textContent = 'hello';
    editor.focus();
    flushSolid();
    setCollapsedSelection(editor.firstChild || editor, 5);
    flushSolid();
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    flushSolid();
    expect(editor.dataset.empty).toBe('false');

    editor.textContent = '';
    editor.focus();
    flushSolid();
    setCollapsedSelection(editor, 0);
    flushSolid();
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    flushSolid();
    expect(extractText(editor)).toBe('');
    expect(editor.dataset.empty).toBe('true');
  });

  it('treats a lone browser-inserted br as empty content', async () => {
    renderComposer({ value: '', cursorOffset: 0, chips: [] });

    const editor = container?.querySelector<HTMLDivElement>('.rich-composer');
    if (!editor) throw new Error('Expected composer editor');

    await flushAsyncWork();
    flushSolid();
    editor.replaceChildren(document.createElement('br'));
    flushSolid();
    editor.focus();
    flushSolid();
    setCollapsedSelection(editor, 0);
    flushSolid();
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    flushSolid();

    expect(extractText(editor)).toBe('');
    expect(editor.dataset.empty).toBe('true');
  });

  it('keeps typed text in order after an inline image chip', async () => {
    const chip: RichComposerChip = {
      id: 'img:1',
      type: 'image',
      label: 'Image',
      icon: 'image',
      textMarker: '[Image]',
    };

    cleanup = render(() => {
      const [value, setValue] = createSignal('[Image]');
      const [cursorOffset, setCursorOffset] = createSignal('[Image]'.length);

      return RichComposerArea({
        editorRef: () => {},
        placeholder: 'Compose',
        value: value(),
        cursorOffset: cursorOffset(),
        chips: [chip],
        isFocused: true,
        showCompletionMenu: false,
        completionItems: [],
        completionSelectedIndex: 0,
        onInput: (text, nextOffset) => {
          setValue(text);
          setCursorOffset(nextOffset);
        },
        onKeyDown: () => {},
        onPaste: () => {},
        onFocus: () => {},
        onBlur: () => {},
        onClick: () => {},
        onKeyUp: () => {},
        onSelect: () => {},
        onSelectCompletion: () => {},
      });
    }, container!);
    flushSolid();

    const editor = container?.querySelector<HTMLDivElement>('.rich-composer');
    if (!editor) throw new Error('Expected composer editor');

    await flushAsyncWork();
    flushSolid();
    const trailingText = editor.childNodes[1];
    if (!trailingText || trailingText.nodeType !== Node.TEXT_NODE) {
      throw new Error('Expected spacer text node after chip');
    }

    trailingText.textContent = '\u200Ba';
    editor.focus();
    flushSolid();
    setCollapsedSelection(trailingText, 2);
    flushSolid();
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    flushSolid();
    await flushAsyncWork();
    flushSolid();

    trailingText.textContent = '\u200Bab';
    editor.focus();
    flushSolid();
    setCollapsedSelection(trailingText, 3);
    flushSolid();
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    flushSolid();
    await flushAsyncWork();
    flushSolid();

    expect(extractText(editor)).toBe('[Image]ab');
  });

  it('extracts text and calculates the caret once when controlled props acknowledge native input', async () => {
    cleanup = render(() => {
      const [value, setValue] = createSignal('a');
      const [cursorOffset, setCursorOffset] = createSignal(1);

      return RichComposerArea({
        editorRef: () => {},
        placeholder: 'Compose',
        get value() {
          return value();
        },
        get cursorOffset() {
          return cursorOffset();
        },
        chips: [],
        isFocused: true,
        showCompletionMenu: false,
        completionItems: [],
        completionSelectedIndex: 0,
        onInput: (text, nextOffset) => {
          (() => {
            setValue(text);
            setCursorOffset(nextOffset);
          })();
        },
        onKeyDown: () => {},
        onPaste: () => {},
        onFocus: () => {},
        onBlur: () => {},
        onClick: () => {},
        onKeyUp: () => {},
        onSelect: () => {},
        onSelectCompletion: () => {},
      });
    }, container!);
    flushSolid();

    const editor = container?.querySelector<HTMLDivElement>('.rich-composer');
    if (!editor?.firstChild) throw new Error('Expected composer text');
    editor.firstChild.textContent = 'ab';
    editor.focus();
    flushSolid();
    setCollapsedSelection(editor.firstChild, 2);
    flushSolid();
    const childNodes = vi.spyOn(editor, 'childNodes', 'get');
    const cloneContents = vi.spyOn(Range.prototype, 'cloneContents');

    try {
      editor.dispatchEvent(
        new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'b' })
      );
      flushSolid();
      await flushAsyncWork();
      flushSolid();

      expect(childNodes).toHaveBeenCalledTimes(1);
      expect(cloneContents).toHaveBeenCalledTimes(1);
      expect(window.getSelection()?.focusNode).toBe(editor.firstChild);
      expect(window.getSelection()?.focusOffset).toBe(2);
    } finally {
      childNodes.mockRestore();
      cloneContents.mockRestore();
    }
  });

  it('applies a controlled cursor request that differs from native input', async () => {
    cleanup = render(() => {
      const [value, setValue] = createSignal('a');
      const [cursorOffset, setCursorOffset] = createSignal(1);

      return RichComposerArea({
        editorRef: () => {},
        placeholder: 'Compose',
        get value() {
          return value();
        },
        get cursorOffset() {
          return cursorOffset();
        },
        chips: [],
        isFocused: true,
        showCompletionMenu: false,
        completionItems: [],
        completionSelectedIndex: 0,
        onInput: (text) => {
          (() => {
            setValue(text);
            setCursorOffset(0);
          })();
        },
        onKeyDown: () => {},
        onPaste: () => {},
        onFocus: () => {},
        onBlur: () => {},
        onClick: () => {},
        onKeyUp: () => {},
        onSelect: () => {},
        onSelectCompletion: () => {},
      });
    }, container!);
    flushSolid();

    const editor = container?.querySelector<HTMLDivElement>('.rich-composer');
    if (!editor?.firstChild) throw new Error('Expected composer text');
    editor.firstChild.textContent = 'ab';
    editor.focus();
    flushSolid();
    setCollapsedSelection(editor.firstChild, 2);
    flushSolid();
    editor.dispatchEvent(
      new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'b' })
    );
    flushSolid();
    await flushAsyncWork();
    flushSolid();

    expect(window.getSelection()?.focusNode).toBe(editor.firstChild);
    expect(window.getSelection()?.focusOffset).toBe(0);
  });

  it('does not rewrite the selection while typing mid-text after an inline chip', async () => {
    const chip: RichComposerChip = {
      id: 'file:state-attachments.ts',
      type: 'mention-file',
      label: 'state-attachments.ts',
      icon: 'file',
      textMarker: '@state-attachments.ts',
    };

    cleanup = render(() => {
      const [value, setValue] = createSignal(`${chip.textMarker}\nTake the best parts`);
      const [cursorOffset, setCursorOffset] = createSignal(value().length);

      return RichComposerArea({
        editorRef: () => {},
        placeholder: 'Compose',
        value: value(),
        cursorOffset: cursorOffset(),
        chips: [chip],
        isFocused: true,
        showCompletionMenu: false,
        completionItems: [],
        completionSelectedIndex: 0,
        onInput: (text, nextOffset) => {
          setValue(text);
          setCursorOffset(nextOffset);
        },
        onKeyDown: () => {},
        onPaste: () => {},
        onFocus: () => {},
        onBlur: () => {},
        onClick: () => {},
        onKeyUp: () => {},
        onSelect: () => {},
        onSelectCompletion: () => {},
      });
    }, container!);
    flushSolid();

    const editor = container?.querySelector<HTMLDivElement>('.rich-composer');
    const textNode = editor?.lastChild;
    if (!editor || !textNode || textNode.nodeType !== Node.TEXT_NODE) {
      throw new Error('Expected text after the inline chip');
    }

    textNode.textContent = 'Take the Xbest parts';
    editor.focus();
    flushSolid();
    setCollapsedSelection(textNode, 'Take the X'.length);
    flushSolid();
    const selection = window.getSelection();
    if (!selection) throw new Error('Expected browser selection');
    const removeAllRanges = vi.spyOn(selection, 'removeAllRanges');

    editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
    flushSolid();
    await flushAsyncWork();
    flushSolid();

    expect(extractText(editor)).toBe(`${chip.textMarker}\nTake the Xbest parts`);
    expect(selection.anchorNode).toBe(textNode);
    expect(selection.anchorOffset).toBe('Take the X'.length);
    expect(removeAllRanges).not.toHaveBeenCalled();
  });

  it('previews an inline pasted image above the input frame', async () => {
    const chip: RichComposerChip = {
      id: 'img:1',
      type: 'image',
      label: 'Image 1',
      icon: 'image',
      previewImage: { url: 'blob:image-1', alt: 'Image 1' },
      textMarker: '[Image 1]',
    };
    container!.className = 'chat-input-shell';
    const frame = document.createElement('div');
    frame.className = 'chat-input-container';
    container!.appendChild(frame);
    const originalContainer = container;
    container = frame;
    renderComposer({ value: '[Image 1]', cursorOffset: 0, chips: [chip] });
    container = originalContainer;
    await flushAsyncWork();
    flushSolid();

    // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
    originalContainer!.getBoundingClientRect = () =>
      ({ left: 10, right: 510, width: 500 }) as DOMRect;
    // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
    frame.getBoundingClientRect = () => ({ top: 380 }) as DOMRect;
    const inlineChip = frame.querySelector<HTMLElement>('.inline-chip')!;
    // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
    inlineChip.getBoundingClientRect = () => ({ left: 30, right: 100, width: 70 }) as DOMRect;
    inlineChip.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    flushSolid();

    const preview = document.querySelector<HTMLElement>('.chat-attachment-image-preview');
    expect(preview?.querySelector('img')?.getAttribute('src')).toBe('blob:image-1');
    expect(preview?.style.bottom).toBe(`${window.innerHeight - 380 + 22}px`);
  });

  it('dismisses an image preview when the hovered chip is removed', async () => {
    const chip: RichComposerChip = {
      id: 'img:1',
      type: 'image',
      label: 'Image 1',
      icon: 'image',
      previewImage: { url: 'blob:image-1', alt: 'Image 1' },
      textMarker: '[Image 1]',
    };
    const [value, setValue] = createSignal(chip.textMarker);

    cleanup = render(
      () =>
        RichComposerArea({
          editorRef: () => {},
          placeholder: 'Compose',
          get value() {
            return value();
          },
          cursorOffset: 0,
          get chips() {
            return value().includes(chip.textMarker) ? [chip] : [];
          },
          isFocused: true,
          showCompletionMenu: false,
          completionItems: [],
          completionSelectedIndex: 0,
          onInput: () => {},
          onKeyDown: () => {},
          onPaste: () => {},
          onFocus: () => {},
          onBlur: () => {},
          onClick: () => {},
          onKeyUp: () => {},
          onSelect: () => {},
          onSelectCompletion: () => {},
        }),
      container!
    );
    flushSolid();
    await flushAsyncWork();
    flushSolid();

    const inlineChip = container?.querySelector<HTMLElement>('.inline-chip');
    inlineChip?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    flushSolid();
    expect(document.querySelector('.chat-attachment-image-preview')).not.toBeNull();

    setValue('');
    flushSolid();
    await flushAsyncWork();
    flushSolid();

    expect(document.querySelector('.chat-attachment-image-preview')).toBeNull();
  });

  it('dismisses an inline image preview when the composer changes', async () => {
    const chip: RichComposerChip = {
      id: 'img:1',
      type: 'image',
      label: 'Image 1',
      icon: 'image',
      previewImage: { url: 'blob:image-1', alt: 'Image 1' },
      textMarker: '[Image 1]',
    };
    renderComposer({
      value: chip.textMarker,
      cursorOffset: 0,
      chips: [chip],
    });
    await flushAsyncWork();
    flushSolid();

    const inlineChip = container?.querySelector<HTMLElement>('.inline-chip');
    inlineChip?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    flushSolid();
    expect(document.querySelector('.chat-attachment-image-preview')).not.toBeNull();

    dismissComposerOverlays();
    await flushAsyncWork();
    flushSolid();

    expect(document.querySelector('.chat-attachment-image-preview')).toBeNull();
  });

  it('uses the chip title for hover text when provided', async () => {
    const chip: RichComposerChip = {
      id: 'file:/workspace/src/webview/components/chat-input/BusySendMenu.test.tsx',
      type: 'mention-file',
      label: 'BusySendMenu.test.tsx',
      path: 'src/webview/components/chat-input/BusySendMenu.test.tsx',
      title: 'src/webview/components/chat-input/BusySendMenu.test.tsx',
      icon: 'file',
      textMarker: '@src/webview/components/chat-input/BusySendMenu.test.tsx',
    };

    renderComposer({
      value: '@src/webview/components/chat-input/BusySendMenu.test.tsx',
      cursorOffset: 0,
      chips: [chip],
    });

    await flushAsyncWork();
    flushSolid();

    const inlineChip = container?.querySelector<HTMLElement>('.inline-chip');
    expect(inlineChip?.getAttribute('title')).toBe(
      'src/webview/components/chat-input/BusySendMenu.test.tsx'
    );
    expect(inlineChip?.querySelector('.file-type-icon')).toBeInstanceOf(HTMLImageElement);
  });

  it('renders directory chips with the folder icon', async () => {
    const chip: RichComposerChip = {
      id: 'file:/workspace/src',
      type: 'mention-file',
      label: 'src',
      icon: 'folder',
      textMarker: '@src/',
    };

    renderComposer({
      value: '@src/',
      cursorOffset: 0,
      chips: [chip],
    });

    await flushAsyncWork();
    flushSolid();

    const chipElement = container?.querySelector<HTMLElement>('.inline-chip');
    expectChipUiIcon(chipElement?.querySelector('[data-chip-icon="folder"]'), folderIcon);
    expect(chipElement?.dataset.chipMarker).toBe('@src/');
    expect(chipElement?.querySelector('.inline-chip-icon-wrap')?.children).toHaveLength(1);
  });

  it('renders default document chips with the empty-page icon', async () => {
    const chip: RichComposerChip = {
      id: 'document:notes',
      type: 'mention-file',
      label: 'Notes',
      textMarker: '@Notes',
    };

    renderComposer({ value: '@Notes', cursorOffset: 0, chips: [chip] });
    await flushAsyncWork();
    flushSolid();

    const chipElement = container?.querySelector<HTMLElement>('.inline-chip');
    expectChipUiIcon(chipElement?.querySelector('.inline-chip-icon'), emptyPageIcon);
    expect(chipElement?.dataset.chipMarker).toBe('@Notes');
    expect(chipElement?.querySelector('.inline-chip-label')?.textContent).toBe('Notes');
  });

  it('sizes agent icons consistently with image icons', async () => {
    renderComposer({
      value: '@vision [Image 1]',
      cursorOffset: 0,
      chips: [
        {
          id: 'agent:vision',
          type: 'mention-agent',
          label: 'vision',
          icon: 'agent',
          textMarker: '@vision',
        },
        {
          id: 'image:1',
          type: 'image',
          label: 'Image 1',
          icon: 'image',
          textMarker: '[Image 1]',
        },
      ],
    });

    await flushAsyncWork();
    flushSolid();

    const agentIcon = container?.querySelector('[data-chip-type="mention-agent"] img');
    const imageIcon = container?.querySelector('[data-chip-type="image"] img');
    expect(agentIcon).toBeInstanceOf(HTMLImageElement);
    expect(agentIcon?.classList).toContain('material-chip-icon');
    expect(imageIcon).toBeInstanceOf(HTMLImageElement);
    expect(imageIcon?.classList).toContain('material-chip-icon');
    expect(imageIcon?.classList).toContain('inline-chip-icon');
  });

  it('reports the chip id through onChipClick when an inline chip is clicked', async () => {
    const onChipClick = vi.fn();
    const chip: RichComposerChip = {
      id: 'file:/workspace/src/app.ts',
      type: 'mention-file',
      label: 'app.ts',
      icon: 'file',
      textMarker: '@src/app.ts',
    };

    renderComposer({
      value: '@src/app.ts',
      cursorOffset: 0,
      chips: [chip],
      onChipClick,
    });

    await flushAsyncWork();
    flushSolid();

    const label = container?.querySelector<HTMLElement>('.inline-chip .inline-chip-label');
    label?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();

    expect(onChipClick).toHaveBeenCalledWith('file:/workspace/src/app.ts');
  });

  it('does not call onChipClick for clicks on plain composer text', async () => {
    const onChipClick = vi.fn();

    renderComposer({
      value: 'hello world',
      cursorOffset: 0,
      chips: [],
      onChipClick,
    });

    await flushAsyncWork();
    flushSolid();

    const editor = container?.querySelector<HTMLElement>('[contenteditable]');
    editor?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();

    expect(onChipClick).not.toHaveBeenCalled();
  });
});
