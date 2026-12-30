import { ariaBoolean } from '../../lib/aria';
import { createEffect, Show, createSignal } from 'solid-js';
import { Portal } from '@solidjs/web';
import { supportsEditors, supportsTerminals } from '../../host/extensions';
import { postMessage } from '../../lib/bridge';
import { client } from '../../lib/client';
import { setState } from '../../lib/state';
import { clampPopupToViewport } from '../../lib/popup-position';
import { folderIcon, gitIcon } from '../../lib/ui-icons';
import { getLeafPathName } from '../../../shared/path-display';
import { isSameWorkspacePath } from '../../../shared/workspace-path';
import { Tooltip } from '../Tooltip';
import { UiIcon } from '../UiIcon';
import {
  canShowWorktreeFiles,
  copySessionFolderPath,
  mergeSessionWorktree,
  moveSessionWorktreeResults,
  openSessionTerminal,
  showWorktreeChanges,
  showWorktreeFiles,
} from './session-location-actions';

export function SessionLocationIndicator(props: {
  sessionId: string;
  directory: string;
  isGitWorktree?: boolean;
  moved?: boolean;
  readOnly?: boolean;
}) {
  const [isGitWorktree, setIsGitWorktree] = createSignal(false);
  const [position, setPosition] = createSignal<{ x: number; y: number } | null>(null);
  let button: HTMLButtonElement | undefined;
  let menu: HTMLDivElement | undefined;
  const close = () => setPosition(null);

  createEffect(
    () => [props.sessionId, props.directory] as const,
    () => {
      close();
    }
  );

  createEffect(
    () => [props.sessionId, props.directory, props.isGitWorktree] as const,
    ([sessionId, directory, knownWorktree]) => {
      setIsGitWorktree(false);
      if (knownWorktree !== undefined) {
        setIsGitWorktree(knownWorktree);
        return;
      }
      let cancelled = false;
      void client.varro.session
        .location(sessionId, { directory })
        .then((location) => {
          if (!cancelled && isSameWorkspacePath(location.directory, directory)) {
            setIsGitWorktree(location.isGitWorktree);
            setState((draft) => {
              const session = draft.sessions.find(
                (entry) => entry.id === sessionId && isSameWorkspacePath(entry.directory, directory)
              );
              if (session) session.isGitWorktree = location.isGitWorktree;
            });
          }
        })
        .catch(() => {
          // The known session path remains useful if optional worktree metadata is unavailable.
        });
      return () => {
        cancelled = true;
      };
    }
  );

  createEffect(position, (shown) => {
    if (!shown) return;
    const closeOutside = (event: Event) => {
      if (
        event.target instanceof Node &&
        (menu?.contains(event.target) || button?.contains(event.target))
      )
        return;
      close();
    };
    window.addEventListener('pointerdown', closeOutside, true);
    window.addEventListener('contextmenu', closeOutside, true);
    window.addEventListener('focusin', closeOutside);
    queueMicrotask(() => {
      if (!menu) return;
      clampPopupToViewport(menu);
      menu.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    });

    return () => {
      window.removeEventListener('pointerdown', closeOutside, true);
      window.removeEventListener('contextmenu', closeOutside, true);
      window.removeEventListener('focusin', closeOutside);
    };
  });

  return (
    <Show when={props.moved || isGitWorktree()}>
      <Tooltip
        content={isGitWorktree() ? getLeafPathName(props.directory) : props.directory}
        placement="bottom"
        disabled={position() !== null}
      >
        <button
          ref={(element) => {
            button = element;
          }}
          type="button"
          class="chat-header-btn chat-header-location"
          aria-label={isGitWorktree() ? 'Session Git worktree' : 'Session folder'}
          aria-haspopup="menu"
          aria-expanded={ariaBoolean(position() ? 'true' : undefined)}
          onClick={() => {
            const rect = button!.getBoundingClientRect();
            setPosition({ x: rect.left, y: rect.bottom });
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setPosition({ x: event.clientX, y: event.clientY });
          }}
        >
          <UiIcon source={isGitWorktree() ? gitIcon : folderIcon} width={14} height={14} />
        </button>
      </Tooltip>
      <Show when={position()}>
        {(point) => (
          <Portal>
            <div
              ref={(element) => {
                menu = element;
              }}
              class="session-item-actions-menu context-menu"
              role="menu"
              aria-label="Session folder actions"
              style={{ left: `${point().x}px`, top: `${point().y}px` }}
              onKeyDown={(event) => {
                if (event.key !== 'Escape') return;
                event.preventDefault();
                close();
                button?.focus();
              }}
            >
              <Show when={supportsEditors()}>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const payload = { sessionId: props.sessionId, directory: props.directory };
                    close();
                    postMessage({ type: 'vscode/open-folder', payload });
                  }}
                >
                  Open in Editor
                </button>
              </Show>
              <Show when={supportsTerminals()}>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const sessionId = props.sessionId;
                    const directory = props.directory;
                    close();
                    void openSessionTerminal(sessionId, directory);
                  }}
                >
                  Open in Terminal
                </button>
              </Show>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const directory = props.directory;
                  close();
                  void copySessionFolderPath(directory);
                }}
              >
                Copy path
              </button>
              <Show when={isGitWorktree() && canShowWorktreeFiles(props.directory)}>
                <div class="session-item-actions-separator" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const sessionId = props.sessionId;
                    const directory = props.directory;
                    close();
                    void showWorktreeChanges(sessionId, directory);
                  }}
                >
                  Worktree changes
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const sessionId = props.sessionId;
                    const directory = props.directory;
                    close();
                    void showWorktreeFiles(sessionId, directory);
                  }}
                >
                  Worktree files
                </button>
              </Show>
              <Show when={isGitWorktree()}>
                <div class="session-item-actions-separator" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  disabled={props.readOnly}
                  onClick={() => {
                    const sessionId = props.sessionId;
                    const directory = props.directory;
                    close();
                    void mergeSessionWorktree(sessionId, directory);
                  }}
                >
                  Merge changes
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={props.readOnly}
                  onClick={() => {
                    const sessionId = props.sessionId;
                    const directory = props.directory;
                    close();
                    void moveSessionWorktreeResults(sessionId, directory);
                  }}
                >
                  Move changes
                </button>
              </Show>
            </div>
          </Portal>
        )}
      </Show>
    </Show>
  );
}
