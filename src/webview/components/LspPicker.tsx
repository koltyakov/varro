import { createMemo, For, onSettled, Show } from 'solid-js';
import { OPENCODE_LSP_DOCS_URL } from '../../shared/opencode-install';
import type { LspStatus } from '../../shared/protocol';
import { postMessage } from '../lib/bridge';
import {
  alignPopupToBoundary,
  clampPopupToViewport,
  observePopupViewport,
} from '../lib/popup-position';
import { McpErrorHint } from './McpErrorHint';

// OpenCode's LSP status carries no error text, so the hint explains where details live.
const LSP_ERROR_HINT =
  'OpenCode could not start or reach this language server. Details are in the OpenCode server log.';

export function LspPicker(props: {
  items: LspStatus[];
  onClose: () => void;
  popoverRef?: (el: HTMLDivElement) => void;
  /** Right-aligns the popup to this element, like the MCP and provider limits popups. */
  boundaryRef?: HTMLElement;
}) {
  let menuRef: HTMLDivElement | undefined;
  const items = createMemo(() =>
    props.items.toSorted((left, right) => left.name.localeCompare(right.name))
  );

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    const reposition = () => {
      if (!menuRef) return;
      if (props.boundaryRef) alignPopupToBoundary(menuRef, props.boundaryRef, 'right');
      clampPopupToViewport(menuRef);
    };

    menuRef?.focus();
    if (menuRef) cleanups.push(observePopupViewport(menuRef, reposition));

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  return (
    <div
      ref={(el) => {
        menuRef = el;
        props.popoverRef?.(el);
      }}
      class="dropdown-menu lsp-picker-menu"
      tabindex={-1}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        props.onClose();
      }}
      onClick={(event) => event.stopPropagation()}
      style={{ outline: 'none' }}
    >
      <div class="dropdown-header mcp-picker-header">
        <span>LSPs</span>
        <button
          type="button"
          class="permission-mode-learn-more lsp-picker-docs"
          title="Open the OpenCode docs for configuring LSP servers"
          onClick={() => {
            postMessage({ type: 'vscode/open-external', payload: { url: OPENCODE_LSP_DOCS_URL } });
            props.onClose();
          }}
        >
          Docs
        </button>
      </div>
      <div class="model-picker-list overflow-y-auto py-1">
        <For each={items()}>
          {(item) => (
            <div class="dropdown-item lsp-picker-item">
              <span class="dropdown-name-wrap">
                <span class="dropdown-name">{item.name}</span>
                <span
                  class={['dropdown-hint', { 'lsp-workspace-root': !item.root }]}
                  title={item.root || undefined}
                >
                  {item.root || 'workspace root'}
                </span>
              </span>
              <span class="dropdown-meta">
                <Show when={item.status === 'error'}>
                  <McpErrorHint message={LSP_ERROR_HINT} focusable />
                </Show>
                <span
                  class={`mcp-status-tag status-${item.status}`}
                  title={item.status === 'connected' ? 'Connected' : undefined}
                >
                  <span class={item.status === 'connected' ? 'sr-only' : 'mcp-status-label'}>
                    {item.status}
                  </span>
                  <span class="mcp-status-dot" aria-hidden="true" />
                </span>
              </span>
            </div>
          )}
        </For>
      </div>
    </div>
  );
}
