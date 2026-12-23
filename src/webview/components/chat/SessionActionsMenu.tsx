import { createEffect, Show, createSignal, untrack } from 'solid-js';
import { supportsDetachedEditors, supportsEditors, supportsTerminals } from '../../host/extensions';
import { HostActions } from '../HostActions';
import { Portal } from '@solidjs/web';
import { storePath } from '@solidjs/signals';
import { normalizeSessionTitle } from '../../../shared/session-title';
import { isSameWorkspacePath } from '../../../shared/workspace-path';
import { renameSession } from '../../hooks/useOpenCode';
import { postMessage } from '../../lib/bridge';
import { observePopupViewport } from '../../lib/popup-position';
import { unshareSession } from '../../lib/session-sharing';
import { client } from '../../lib/client';
import { getSelectedModelForSession, setError, setState, state } from '../../lib/state';
import { openSideQuestion, sideQuestionUnavailableReason } from './side-question';
import { writeClipboard } from '../../lib/write-clipboard';
import type { Session } from '../../types';
import { showSessionActionFeedback } from './SessionActionFeedback';
import {
  canShowSessionFolderInExplorer,
  copySessionFolderPath,
  mergeSessionWorktree,
  moveSessionWorktreeResults,
  openSessionTerminal,
  showSessionFolderInExplorer,
} from './session-location-actions';

type RenameSelection = { start: number; end: number };

export type SessionActionsState = {
  sessionId: () => string | null;
  position: () => { x: number; y: number };
  renaming: () => boolean;
  renameValue: () => string;
  renameSelection: () => RenameSelection | null;
  renamePending: () => boolean;
  open: (sessionId: string, event: MouseEvent) => void;
  close: () => void;
  beginRename: (title: string) => void;
  setRenameValue: (value: string) => void;
  setRenameSelection: (selection: RenameSelection) => void;
  setRenamePending: (pending: boolean) => void;
};

export function createSessionActionsState(
  options: {
    onOpen?: (sessionId: string) => void;
    onClose?: () => void;
  } = {}
): SessionActionsState {
  const [sessionId, setSessionId] = createSignal<string | null>(null);
  const [position, setPosition] = createSignal({ x: 0, y: 0 });
  const [renaming, setRenaming] = createSignal(false);
  const [renameValue, setRenameValue] = createSignal('');
  const [renameSelection, setRenameSelection] = createSignal<RenameSelection | null>(null);
  const [renamePending, setRenamePending] = createSignal(false);

  return {
    sessionId,
    position,
    renaming,
    renameValue,
    renameSelection,
    renamePending,
    open: (nextSessionId, event) => {
      event.preventDefault();
      options.onOpen?.(nextSessionId);
      setPosition({ x: event.clientX, y: event.clientY });
      setRenaming(false);
      setSessionId(nextSessionId);
    },
    close: () => {
      setSessionId(null);
      setRenaming(false);
      setRenamePending(false);
      options.onClose?.();
    },
    beginRename: (title) => {
      setRenameValue(normalizeSessionTitle(title) || '');
      setRenameSelection(null);
      setRenaming(true);
    },
    setRenameValue,
    setRenameSelection,
    setRenamePending,
  };
}

export function SessionActionsMenu(props: {
  session: Session;
  state: SessionActionsState;
  isPinned: boolean;
  showOpenInSidebar?: boolean;
  showOpenAsEditor?: boolean;
  inputIdPrefix: string;
  onMenuRef: (element: HTMLDivElement) => void;
  onEscape: () => void;
  onOpenAsEditor?: (sessionId: string) => void;
  onTogglePinned: (sessionId: string) => void | Promise<void>;
  onToggleArchive?: () => void;
  onDelete: (sessionId: string) => void | Promise<void>;
  onHide?: (sessionId: string) => void | Promise<void>;
}) {
  let menuRef: HTMLDivElement | undefined;
  let renameInputRef: HTMLInputElement | undefined;
  const isReadOnlyTransfer = () => props.session.transfer?.available === false;

  const openAsEditor = (inWindow = false) => {
    const sessionId = props.session.id;
    const directory = props.session.directory;
    const title = props.session.title;
    const selectedModel = getSelectedModelForSession(sessionId);
    const sessionModel = props.session.model;
    const model = selectedModel
      ? {
          providerID: selectedModel.providerID,
          modelID: selectedModel.modelID,
          variant: selectedModel.variant,
        }
      : sessionModel
        ? {
            providerID: sessionModel.providerID,
            modelID: sessionModel.id,
            variant: sessionModel.variant,
          }
        : undefined;
    props.state.close();
    const posted = postMessage({
      type: 'session/open-in-editor',
      payload: {
        sessionId,
        directory,
        title,
        model,
        inWindow: inWindow || undefined,
      },
    });
    if (posted) props.onOpenAsEditor?.(sessionId);
  };

  const beginRename = () => {
    if (isReadOnlyTransfer()) return;
    props.state.beginRename(props.session.title);
    queueMicrotask(() => {
      renameInputRef?.focus();
      renameInputRef?.select();
    });
  };
  const submitRename = async () => {
    if (props.state.renamePending() || isReadOnlyTransfer()) return;
    const title = props.state.renameValue().trim();
    if (!title) return;
    const sessionId = props.session.id;
    props.state.setRenamePending(true);
    const renamed = await renameSession(sessionId, title);
    if (props.state.sessionId() !== sessionId) return;
    props.state.setRenamePending(false);
    if (renamed) props.state.close();
  };
  const copySessionId = async () => {
    const sessionId = props.session.id;
    props.state.close();
    if (!(await writeClipboard(sessionId))) {
      setError('Failed to copy session ID');
      return;
    }
    showSessionActionFeedback('Session ID copied');
  };
  const isTodo = () => state.todoSessionIds.includes(props.session.id);
  const toggleTodo = async () => {
    const sessionId = props.session.id;
    const directory = props.session.directory;
    const todo = !isTodo();
    props.state.close();
    try {
      const todoSessionIds = await client.varro.session.setTodo(sessionId, todo, { directory });
      setState(storePath('todoSessionIds', todoSessionIds));
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    }
  };
  const unshare = async () => {
    const session = props.session;
    props.state.close();
    if (!(await unshareSession(session))) return;
    showSessionActionFeedback('Session unshared');
  };
  const updateRenameSelection = (input: HTMLInputElement) => {
    props.state.setRenameSelection({
      start: input.selectionStart ?? 0,
      end: input.selectionEnd ?? 0,
    });
  };

  createEffect(
    () => [props.state.position(), props.state.renaming()],
    () => {
      const menu = menuRef;
      if (!menu) return;
      const margin = 8;
      menu.style.maxHeight = `calc(100vh - ${2 * margin}px)`;
      return observePopupViewport(menu, () => {
        const { x, y } = props.state.position();
        const { width, height } = menu.getBoundingClientRect();
        const maxLeft = window.innerWidth - margin - width;
        const maxTop = window.innerHeight - margin - height;
        // Flip above the click if possible, otherwise slide up just enough to fit.
        const top = y > maxTop && y - height >= margin ? y - height : y;
        menu.style.left = `${Math.max(margin, Math.min(x, maxLeft))}px`;
        menu.style.top = `${Math.max(margin, Math.min(top, maxTop))}px`;
      });
    }
  );

  return (
    <Portal>
      <div
        ref={(element) => {
          menuRef = element;
          props.onMenuRef(element);
        }}
        class="session-item-actions-menu"
        role="menu"
        aria-label="Session actions"
        style={{
          left: `${props.state.position().x}px`,
          top: `${props.state.position().y}px`,
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          props.state.close();
          props.onEscape();
        }}
      >
        <Show
          when={props.state.renaming()}
          fallback={
            <>
              <Show when={props.showOpenInSidebar}>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const sessionId = props.session.id;
                    const directory = props.session.directory;
                    props.state.close();
                    postMessage({
                      type: 'session/open-in-sidebar',
                      payload: { sessionId, directory },
                    });
                  }}
                >
                  Open
                </button>
              </Show>
              <Show when={props.showOpenAsEditor && supportsEditors()}>
                <button type="button" role="menuitem" onClick={() => openAsEditor()}>
                  Open in Editor
                </button>
              </Show>
              <Show when={supportsDetachedEditors()}>
                <button type="button" role="menuitem" onClick={() => openAsEditor(true)}>
                  Open in Window
                </button>
              </Show>
              <HostActions
                slot="session.actions"
                sessionId={props.session.id}
                directory={props.session.directory}
                onComplete={() => props.state.close()}
              />
              <Show when={supportsTerminals()}>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const sessionId = props.session.id;
                    const directory = props.session.directory;
                    props.state.close();
                    postMessage({
                      type: 'session/open-in-opencode',
                      payload: { sessionId, directory },
                    });
                  }}
                >
                  Open in Terminal
                </button>
              </Show>
              <Show
                when={
                  props.session.id === state.activeSessionId &&
                  state.serverStatus.state === 'running' &&
                  state.serverStatus.apiVersion === 2
                }
              >
                <div class="session-item-actions-separator" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  disabled={!!sideQuestionUnavailableReason()}
                  title={
                    sideQuestionUnavailableReason() ?? 'Ask without adding to conversation history'
                  }
                  onClick={() => {
                    props.state.close();
                    props.onEscape();
                    openSideQuestion();
                  }}
                >
                  Ask side-question
                </button>
              </Show>
              <Show when={!props.session.parentID}>
                <div class="session-item-actions-separator" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  disabled={isReadOnlyTransfer()}
                  title={
                    isReadOnlyTransfer()
                      ? 'Open the destination folder to rename this moved conversation'
                      : undefined
                  }
                  onClick={beginRename}
                >
                  Rename
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const sessionId = props.session.id;
                    const onTogglePinned = props.onTogglePinned;
                    props.state.close();
                    void onTogglePinned(sessionId);
                  }}
                >
                  {props.isPinned ? 'Unpin session' : 'Pin session'}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  title={
                    isTodo() ? undefined : 'Mark to come back later; the next prompt clears it'
                  }
                  onClick={() => void toggleTodo()}
                >
                  {isTodo() ? 'Remove ToDo mark' : 'Mark as ToDo'}
                </button>
              </Show>
              <Show
                when={
                  props.session.isGitWorktree ||
                  (props.session.transfer &&
                    !isSameWorkspacePath(
                      props.session.directory,
                      props.session.transfer.originDirectory
                    ))
                }
              >
                <div class="session-item-actions-separator" role="separator" />
                <Show when={supportsEditors()}>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      const payload = {
                        sessionId: props.session.id,
                        directory: props.session.directory,
                      };
                      props.state.close();
                      postMessage({ type: 'vscode/open-folder', payload });
                    }}
                  >
                    {props.session.isGitWorktree
                      ? 'Open worktree in new window'
                      : 'Open folder in new window'}
                  </button>
                </Show>
                <Show
                  when={
                    supportsEditors() &&
                    props.session.isGitWorktree &&
                    canShowSessionFolderInExplorer(props.session.directory)
                  }
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      const sessionId = props.session.id;
                      const directory = props.session.directory;
                      props.state.close();
                      showSessionFolderInExplorer(sessionId, directory);
                    }}
                  >
                    Show files in Explorer
                  </button>
                </Show>
                <Show when={supportsTerminals()}>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      const sessionId = props.session.id;
                      const directory = props.session.directory;
                      props.state.close();
                      void openSessionTerminal(sessionId, directory);
                    }}
                  >
                    {props.session.isGitWorktree
                      ? 'Open terminal in worktree'
                      : 'Open terminal in folder'}
                  </button>
                </Show>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const directory = props.session.directory;
                    props.state.close();
                    void copySessionFolderPath(directory);
                  }}
                >
                  {props.session.isGitWorktree ? 'Copy worktree path' : 'Copy folder path'}
                </button>
                <Show when={props.session.isGitWorktree}>
                  <div class="session-item-actions-separator" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    disabled={isReadOnlyTransfer()}
                    onClick={() => {
                      const sessionId = props.session.id;
                      const directory = props.session.directory;
                      props.state.close();
                      void mergeSessionWorktree(sessionId, directory);
                    }}
                  >
                    Merge changes
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={isReadOnlyTransfer()}
                    onClick={() => {
                      const sessionId = props.session.id;
                      const directory = props.session.directory;
                      props.state.close();
                      void moveSessionWorktreeResults(sessionId, directory);
                    }}
                  >
                    Migrate changes
                  </button>
                </Show>
              </Show>
              <div class="session-item-actions-separator" role="separator" />
              <button type="button" role="menuitem" onClick={() => void copySessionId()}>
                Copy session ID
              </button>
              <Show when={props.session.sharingSupported !== false && props.session.share?.url}>
                <button type="button" role="menuitem" onClick={() => void unshare()}>
                  Unshare session
                </button>
              </Show>
              <Show when={!props.session.parentID}>
                <div class="session-item-actions-separator" role="separator" />
                <Show when={props.onToggleArchive}>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      const toggle = props.onToggleArchive;
                      props.state.close();
                      toggle?.();
                    }}
                  >
                    {props.session.time.archived != null ? 'Unarchive' : 'Archive'}
                  </button>
                </Show>
                <Show when={props.onHide}>
                  <button
                    type="button"
                    role="menuitem"
                    title="Hide the moved session's link here without deleting the conversation"
                    onClick={() => {
                      const sessionId = props.session.id;
                      const onHide = props.onHide;
                      props.state.close();
                      void onHide?.(sessionId);
                    }}
                  >
                    Hide from this list
                  </button>
                </Show>
                <button
                  type="button"
                  role="menuitem"
                  class="is-destructive"
                  onClick={() => {
                    const sessionId = props.session.id;
                    const onDelete = props.onDelete;
                    props.state.close();
                    void onDelete(sessionId);
                  }}
                >
                  Move to Recycle Bin
                </button>
              </Show>
            </>
          }
        >
          <form
            class="session-item-rename-form"
            onKeyDown={(event) => {
              // Keep the session list's Enter shortcut from cancelling native form submission.
              if (event.key === 'Enter') event.stopPropagation();
            }}
            onSubmit={(event) => {
              event.preventDefault();
              void submitRename();
            }}
          >
            <label for={`${props.inputIdPrefix}-${props.session.id}`}>Session name</label>
            <input
              ref={(element) => {
                renameInputRef = element;
                const selection = untrack(props.state.renameSelection);
                if (!selection) return;
                queueMicrotask(() => {
                  element.focus();
                  element.setSelectionRange(selection.start, selection.end);
                });
              }}
              id={`${props.inputIdPrefix}-${props.session.id}`}
              value={props.state.renameValue()}
              onInput={(event) => {
                props.state.setRenameValue(event.currentTarget.value);
                props.state.setRenameSelection({
                  start: event.currentTarget.selectionStart ?? event.currentTarget.value.length,
                  end: event.currentTarget.selectionEnd ?? event.currentTarget.value.length,
                });
              }}
              onSelect={(event) => updateRenameSelection(event.currentTarget)}
              onMouseUp={(event) => updateRenameSelection(event.currentTarget)}
              onKeyUp={(event) => updateRenameSelection(event.currentTarget)}
              disabled={props.state.renamePending() || isReadOnlyTransfer()}
            />
            <div class="session-item-rename-actions">
              <button type="button" onClick={props.state.close}>
                Cancel
              </button>
              <button
                type="submit"
                disabled={
                  !props.state.renameValue().trim() ||
                  props.state.renamePending() ||
                  isReadOnlyTransfer()
                }
              >
                Save
              </button>
            </div>
          </form>
        </Show>
      </div>
    </Portal>
  );
}
