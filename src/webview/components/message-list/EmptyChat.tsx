import arrowDownLeftIcon from 'iconoir/icons/arrow-down-left.svg';
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from 'solid-js';
import type { StarterContext } from '../../../shared/protocol';
import flight from '../../assets/empty-chat-flight.svg';
import { ariaBoolean } from '../../lib/aria';
import { onMessage, postMessage } from '../../lib/bridge';
import { getComposerWorkspacePath, newChatOpened } from '../../lib/new-chat-draft';
import {
  draftSessionId,
  getCurrentDocumentEnabled,
  inputText,
  inputTextMutationVersion,
  onBeforeDraftSwitch,
  readLatestDraftText,
  requestComposerFocus,
  setInputText,
  state,
} from '../../lib/state';
import { STORAGE_KEYS, readStored, writeStored } from '../../lib/state-storage';
import { lightBulbIcon, xmarkIcon } from '../../lib/ui-icons';
import { UiIcon } from '../UiIcon';
import { chatStarters } from './chat-starters';
import { StarterLogo } from './StarterLogo';

function Suggestions(props: {
  insert: (prompt: string) => void;
  hide: () => void;
  onReady: () => void;
}) {
  const live = createMemo(
    () =>
      state.autoAttachActiveFile &&
      getCurrentDocumentEnabled(draftSessionId()) &&
      !state.editorContext.databaseContext &&
      !state.editorContext.extensionContexts?.some((item) => item.placement === 'replace-document')
  );
  const folder = createMemo(() => {
    const editor = state.editorContext;
    const { workspacePath, workspaceFolders } = editor;
    // An empty folder list means VS Code is using Varro's private scratch directory.
    if (workspaceFolders?.length === 0) return null;
    const selected = getComposerWorkspacePath();
    if (selected) return selected;
    if (!workspaceFolders || workspaceFolders.length === 1) return workspacePath;
    // With the whole workspace selected, only an attached file identifies a single repository.
    return live() && (editor.activeFile || editor.editorText)
      ? (editor.activeWorkspacePath ?? null)
      : null;
  });
  const [project, setProject] = createSignal<StarterContext>();
  const [fallback, setFallback] = createSignal<string>();
  const [visible, setVisible] = createSignal(!document.hidden);
  const updateVisibility = () => setVisible(!document.hidden);
  document.addEventListener('visibilitychange', updateVisibility);
  onCleanup(() => document.removeEventListener('visibilitychange', updateVisibility));
  createEffect(
    () => (visible() ? folder() : null),
    (path) => {
      setProject(undefined);
      setFallback(undefined);
      if (!path) return;
      // A slow or missing host must not block the empty chat. Once the fallback
      // is visible, only a subsequent workspace change can replace it.
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        setFallback(path);
      }, 350);
      const unsubscribe = onMessage((message) => {
        if (message.type !== 'starters/update' || message.payload.path !== path) return;
        clearTimeout(timer);
        if (!timedOut) setProject(message.payload);
        timedOut = false;
      });
      if (!postMessage({ type: 'starters/watch', payload: { path } })) {
        clearTimeout(timer);
        setFallback(path);
      }
      return () => {
        clearTimeout(timer);
        unsubscribe();
        postMessage({ type: 'starters/watch', payload: { path: null } });
      };
    }
  );
  const ready = () => !folder() || project()?.path === folder() || fallback() === folder();
  const [hovered, setHovered] = createSignal(false);
  const [focused, setFocused] = createSignal(false);
  const starters = createMemo<ReturnType<typeof chatStarters>>((previous) => {
    if (ready() && (hovered() || focused()) && previous) return previous;
    const metadata = project();
    return chatStarters(
      state.editorContext,
      folder(),
      live(),
      metadata?.path === folder() ? metadata : undefined
    );
  });
  createEffect(ready, (shown) => {
    if (shown) props.onReady();
  });

  return (
    <Show when={ready()}>
      <div class="chat-starters">
        <img class="chat-starter-plane" src={flight} alt="" draggable="false" />
        <h2>{starters().title}</h2>
        <div class="chat-starter-scope" title={starters().scope}>
          <UiIcon source={starters().icon} width={14} height={14} />
          <span>{starters().scope}</span>
        </div>
        <div
          class="chat-starter-prompts"
          onPointerEnter={() => setHovered(true)}
          onPointerLeave={() => setHovered(false)}
          onFocusIn={() => setFocused(true)}
          onFocusOut={(event) => {
            if (
              !(event.relatedTarget instanceof Node) ||
              !event.currentTarget.contains(event.relatedTarget)
            )
              setFocused(false);
          }}
        >
          <For each={starters().prompts} keyed={false}>
            {(prompt) => (
              <button
                type="button"
                class="chat-starter-prompt"
                title={`Insert draft: ${prompt()[2]}`}
                aria-label={`${prompt()[1]} Insert as a draft`}
                onClick={() => props.insert(prompt()[2])}
              >
                <UiIcon source={prompt()[0]} width={17} height={17} />
                <span>{prompt()[1]}</span>
                <UiIcon source={arrowDownLeftIcon} width={14} height={14} />
              </button>
            )}
          </For>
        </div>
        <button type="button" class="chat-starter-hide" onClick={props.hide}>
          Hide suggestions
        </button>
      </div>
    </Show>
  );
}

function Shortcuts() {
  const [open, setOpen] = createSignal(false);
  const modifier = /Macintosh|Mac OS X/.test(navigator.userAgent) ? 'Cmd' : 'Ctrl';
  let trigger: HTMLButtonElement | undefined;
  let closeButton: HTMLButtonElement | undefined;
  const close = () => {
    setOpen(false);
    trigger?.focus({ preventScroll: true });
  };
  createEffect(open, (shown) => {
    if (shown) closeButton?.focus({ preventScroll: true });
  });
  return (
    <div
      class="chat-shortcuts"
      onFocusOut={(event) => {
        if (
          !(event.relatedTarget instanceof Node) ||
          !event.currentTarget.contains(event.relatedTarget)
        )
          setOpen(false);
      }}
      onKeyDown={(event) => {
        if (open() && event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
      }}
    >
      <button
        type="button"
        ref={(el) => {
          trigger = el;
        }}
        aria-expanded={ariaBoolean(open())}
        aria-controls="chat-shortcut-list"
        onClick={() => setOpen(!open())}
      >
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          stroke="currentColor"
          stroke-width="1.6"
          fill="none"
          stroke-linecap="round"
          aria-hidden="true"
        >
          <rect x="1.5" y="5" width="21" height="14" rx="2" />
          <path d="M5 9h.4m3 0h.4m3 0h.4m3 0h.4m3 0h.4M5 12h.4m3 0h.4m3 0h.4m3 0h.4m3 0h.4M8 15h8" />
        </svg>
        Shortcuts
      </button>
      <Show when={open()}>
        <div
          class="chat-shortcut-list"
          id="chat-shortcut-list"
          role="group"
          aria-label="Chat shortcuts"
          tabindex="-1"
        >
          <div>
            <h3>Chat shortcuts</h3>
            <button
              type="button"
              ref={(el) => {
                closeButton = el;
              }}
              aria-label="Close shortcuts"
              onClick={close}
            >
              <UiIcon source={xmarkIcon} width={14} height={14} />
            </button>
          </div>
          <div>
            Add files or agents<kbd>@</kbd>
          </div>
          <div>
            Run commands<kbd>/</kbd>
          </div>
          <div>
            Select skills<kbd>$</kbd>
          </div>
          <div>
            Link sessions<kbd>&amp;</kbd>
          </div>
          <div>
            New line
            <span>
              <kbd>Shift</kbd>
              <kbd>Enter</kbd>
            </span>
          </div>
          <div>
            Paste an image
            <span>
              <kbd>{modifier}</kbd>
              <kbd>V</kbd>
            </span>
          </div>
        </div>
      </Show>
    </div>
  );
}

export function EmptyChat() {
  const [quiet, setQuiet] = createSignal(
    readStored<unknown>(STORAGE_KEYS.starterHintsDismissed) === true
  );
  const [inserted, setInserted] = createSignal<number>();
  const typing = createMemo(() => inputText().length > 0);
  const canUndo = () => inserted() !== undefined && inserted() === inputTextMutationVersion();
  onCleanup(onBeforeDraftSwitch(() => setInserted(undefined)));
  let root: HTMLDivElement | undefined;
  let focusFirst = false;
  let hiddenAt: number | undefined;
  function focusRestoredSuggestions() {
    if (!focusFirst) return;
    focusFirst = false;
    root?.querySelector<HTMLButtonElement>('.chat-starter-prompt')?.focus();
  }
  function toggleQuiet(value: boolean) {
    if (value) hiddenAt = newChatOpened();
    focusFirst = !value;
    setQuiet(value);
    writeStored(STORAGE_KEYS.starterHintsDismissed, value);
    if (value)
      queueMicrotask(() => root?.querySelector<HTMLButtonElement>('.chat-starter-show')?.focus());
  }
  function insert(prompt: string) {
    if (readLatestDraftText()) return;
    focusFirst = false;
    setInputText(prompt);
    setInserted(inputTextMutationVersion());
    requestComposerFocus();
  }
  function undo() {
    if (!canUndo()) return;
    setInputText('');
    setInserted(undefined);
    requestComposerFocus();
  }
  return (
    <div
      ref={(el) => {
        root = el;
      }}
      class={['chat-empty-state', { 'is-drafting': typing() }]}
    >
      <div class="chat-starter-canvas">
        <Show
          when={!quiet() && !typing()}
          fallback={
            <Show when={state.emptyStateLogoUri}>
              <StarterLogo
                sweepKey={quiet() && newChatOpened() !== hiddenAt ? newChatOpened() : undefined}
              />
            </Show>
          }
        >
          <Suggestions
            insert={insert}
            hide={() => toggleQuiet(true)}
            onReady={focusRestoredSuggestions}
          />
        </Show>
      </div>
      <div class="chat-starter-actions">
        <Show when={quiet() && !typing()}>
          <button type="button" class="chat-starter-show" onClick={() => toggleQuiet(false)}>
            <UiIcon source={lightBulbIcon} width={15} height={15} />
            Suggestions
          </button>
          <span class="chat-starter-divider" />
        </Show>
        <Show when={canUndo()}>
          <span role="status">Draft added.</span>
          <button type="button" class="chat-starter-undo" onClick={undo}>
            Undo
          </button>
          <span class="chat-starter-divider" />
        </Show>
        <Shortcuts />
      </div>
    </div>
  );
}
