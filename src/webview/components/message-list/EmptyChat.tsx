import arrowDownLeftIcon from 'iconoir/icons/arrow-down-left.svg';
import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
  untrack,
} from 'solid-js';
import type { StarterContext } from '../../../shared/protocol';
import flight from '../../assets/empty-chat-flight.svg';
import { ariaBoolean } from '../../lib/aria';
import { onMessage, postMessage } from '../../lib/bridge';
import {
  firstSendPending,
  getComposerWorkspacePath,
  listSendPending,
  newChatOpened,
} from '../../lib/new-chat-draft';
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
import { animateStarterFlight } from './starter-flight';
import { bindStarterLayout } from './starter-layout';
import { StarterLogo } from './StarterLogo';

let nextWatchId = 0;

interface SuggestionProps {
  insert: (prompt: string) => void;
  hide: () => void;
  onReady: () => void;
}

function Suggestions(props: SuggestionProps) {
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
    return null;
  });
  // A target change unmounts the old buttons, including any pending press.
  // Diagnostic notifications alone never start a new choice.
  const target = createMemo(() => {
    const editor = state.editorContext;
    const file = live() ? (editor.editorText ?? editor.activeFile) : null;
    return JSON.stringify([
      newChatOpened(),
      draftSessionId(),
      folder(),
      editor.workspaceFolders,
      live(),
      file?.path,
      file?.relativePath,
      file?.language,
      file && editor.editorText?.kind,
      file &&
        (editor.editorText?.kind === 'selection' ? editor.editorText.range : editor.selection),
    ]);
  });
  return (
    <Show when={target()} keyed>
      {(_target) => <StarterCycle {...props} folder={folder()} live={live()} />}
    </Show>
  );
}

function StarterCycle(props: SuggestionProps & { folder: string | null; live: boolean }) {
  const [choices, setChoices] = createSignal<ReturnType<typeof chatStarters>>();
  const [locked, setLocked] = createSignal(false);
  const shown = createMemo<ReturnType<typeof chatStarters> | undefined>((previous) =>
    locked() && previous ? previous : choices()
  );
  function publish(project?: StarterContext) {
    const result = untrack(() =>
      chatStarters(state.editorContext, props.folder, props.live, project)
    );
    setChoices((previous) =>
      previous?.scope === result.scope &&
      previous.title === result.title &&
      previous.prompts.length === result.prompts.length &&
      previous.prompts.every(
        (item, i) => item.id === result.prompts[i]?.id && item.draft === result.prompts[i]?.draft
      )
        ? previous
        : result
    );
  }
  const [visible, setVisible] = createSignal(!document.hidden);
  let lastEvidence: string | undefined;
  const updateVisibility = () => setVisible(!document.hidden);
  document.addEventListener('visibilitychange', updateVisibility);
  onCleanup(() => document.removeEventListener('visibilitychange', updateVisibility));
  createEffect(visible, (active) => {
    if (!active) return;
    const path = untrack(() => props.folder);
    if (!path) {
      publish();
      return;
    }
    const watchId = ++nextWatchId;
    const filePath = untrack(() => {
      const editor = state.editorContext;
      return props.live ? ((editor.editorText ?? editor.activeFile)?.path ?? undefined) : undefined;
    });
    let initial = true;
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      if (!choices()) publish();
    }, 350);
    const unsubscribe = onMessage((message) => {
      if (message.type !== 'starters/update' || message.payload.path !== path) return;
      const snapshot = message.payload;
      if (snapshot.watchId !== watchId) return;
      clearTimeout(timer);
      const key = JSON.stringify([
        snapshot.empty,
        snapshot.manifests,
        snapshot.branch,
        snapshot.defaultBranch,
        snapshot.changed,
        snapshot.changeKind,
        snapshot.fileStatus,
      ]);
      const passive = (initial ? expired : snapshot.discovery) || key === lastEvidence;
      lastEvidence = key;
      initial = false;
      if (!passive) publish(snapshot);
    });
    if (!postMessage({ type: 'starters/watch', payload: { path, watchId, filePath } })) {
      clearTimeout(timer);
      publish();
    }
    return () => {
      clearTimeout(timer);
      unsubscribe();
      postMessage({ type: 'starters/watch', payload: { path: null } });
    };
  });

  return (
    <Show when={shown()} keyed>
      {(starters) => {
        let root: HTMLDivElement | undefined;
        onSettled(() => {
          if (!root) return;
          const dispose = bindStarterLayout(root, setLocked, requestComposerFocus);
          props.onReady();
          return dispose;
        });
        return (
          <div
            class="chat-starters"
            ref={(el) => {
              root = el;
            }}
          >
            <img class="chat-starter-plane" src={flight} alt="" draggable="false" />
            <div class="chat-starter-heading">
              <h2>{starters.title}</h2>
              <div class="chat-starter-scope" title={starters.scope}>
                <UiIcon source={starters.icon} width={14} height={14} />
                <span>{starters.scope}</span>
              </div>
            </div>
            <div class="chat-starter-prompts">
              <For each={starters.prompts}>
                {(prompt) => (
                  <button
                    type="button"
                    class="chat-starter-prompt"
                    data-action={prompt.id}
                    title={`Insert draft: ${prompt.draft}`}
                    aria-label={`${prompt.label} Insert as a draft`}
                    onClick={() => props.insert(prompt.draft)}
                  >
                    <UiIcon source={prompt.icon} width={17} height={17} />
                    <span>{prompt.label}</span>
                    <UiIcon source={arrowDownLeftIcon} width={14} height={14} />
                  </button>
                )}
              </For>
            </div>
            <button type="button" class="chat-starter-hide" onClick={props.hide}>
              Hide suggestions
            </button>
          </div>
        );
      }}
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
  const initialVersion = untrack(inputTextMutationVersion);
  const typing = createMemo(() => inputText().length > 0 || firstSendPending());
  const [scene, setScene] = createSignal<'starters' | 'flight' | 'logo'>(
    untrack(typing) ? 'logo' : 'starters'
  );
  const canUndo = () => inserted() !== undefined && inserted() === inputTextMutationVersion();
  const splashKey = () => {
    const version = inputTextMutationVersion();
    return version !== initialVersion && inputText() && !canUndo() ? version : undefined;
  };
  onCleanup(onBeforeDraftSwitch(() => setInserted(undefined)));
  let root: HTMLDivElement | undefined;
  let flightAnimation: ReturnType<typeof animateStarterFlight>;
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  function settle() {
    reducedMotion?.removeEventListener('change', settle);
    flightAnimation?.cancel();
    flightAnimation = undefined;
    setScene(untrack(typing) ? 'logo' : 'starters');
  }
  function startFlight() {
    if (!root || untrack(scene) !== 'flight') return;
    // A new context can replace the suggestions mid-flight.
    if (flightAnimation) return settle();
    flightAnimation = animateStarterFlight(root, untrack(typing), settle);
    if (!flightAnimation) settle();
  }
  createEffect(
    typing,
    () => {
      if (untrack(() => quiet() || !state.emptyStateLogoUri) || reducedMotion?.matches) {
        settle();
      } else if (flightAnimation) {
        flightAnimation.reverse();
      } else if (untrack(scene) === 'flight') {
        // Typed again before the returning suggestions were ready.
        settle();
      } else {
        reducedMotion?.addEventListener('change', settle);
        setScene('flight');
      }
    },
    { defer: true }
  );
  onCleanup(() => {
    reducedMotion?.removeEventListener('change', settle);
    flightAnimation?.cancel();
  });
  let focusFirst = false;
  let hiddenAt: number | undefined;
  function suggestionsReady() {
    startFlight();
    if (!focusFirst) return;
    focusFirst = false;
    root?.querySelector<HTMLButtonElement>('.chat-starter-prompt')?.focus();
  }
  function toggleQuiet(value: boolean) {
    if (scene() === 'flight') settle();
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
      class={['chat-empty-state', { 'is-drafting': typing() || scene() === 'flight' }]}
    >
      <div class="chat-starter-canvas">
        <Show when={!quiet() && scene() !== 'logo'}>
          <Suggestions insert={insert} hide={() => toggleQuiet(true)} onReady={suggestionsReady} />
        </Show>
        <Show
          when={
            state.emptyStateLogoUri && !listSendPending() && (quiet() || scene() !== 'starters')
          }
        >
          <StarterLogo
            sweepKey={quiet() && newChatOpened() !== hiddenAt ? newChatOpened() : undefined}
            splashKey={splashKey()}
            onReady={startFlight}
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
        <Show when={!listSendPending()}>
          <Shortcuts />
        </Show>
      </div>
    </div>
  );
}
