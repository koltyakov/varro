import { flush as flushSolid } from 'solid-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import { LspPicker } from './LspPicker';
import type { LspStatus } from '../../shared/protocol';

const ITEMS: LspStatus[] = [
  { id: 'typescript', name: 'TypeScript', root: '/repo', status: 'connected' },
  { id: 'oxlint', name: 'Oxlint', root: '', status: 'error' },
];

let container: HTMLDivElement | null = null;
let cleanup: (() => void) | undefined;

function mountView(view: Parameters<typeof render>[0]) {
  cleanup = render(view, container!);
  flushSolid();
}

async function flushMicrotasks(count = 2) {
  for (let i = 0; i < count; i += 1) {
    await Promise.resolve();
  }
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  cleanup?.();
  flushSolid();
  cleanup = undefined;
  container?.remove();
  container = null;
  vi.restoreAllMocks();
});

describe('LspPicker', () => {
  it('right-aligns the popup to the composer boundary like the MCP and limits popups', async () => {
    const boundary = document.createElement('div');
    vi.spyOn(boundary, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 100));
    vi.spyOn(container!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 380, 24));

    mountView(() => LspPicker({ items: ITEMS, boundaryRef: boundary, onClose: vi.fn() }));
    await flushMicrotasks();
    flushSolid();

    const menu = container?.querySelector<HTMLDivElement>('.lsp-picker-menu');
    expect(container?.firstElementChild).toBe(menu);
    expect(menu?.style.left).toBe('auto');
    expect(menu?.style.right).toBe('-20px');
  });

  it('lists servers by name as a read-only menu and focuses it', async () => {
    mountView(() => LspPicker({ items: ITEMS, onClose: vi.fn() }));
    await flushMicrotasks();

    const menu = container?.querySelector<HTMLDivElement>('.lsp-picker-menu');
    expect(document.activeElement).toBe(menu);
    const names = Array.from(container?.querySelectorAll('.lsp-picker-item .dropdown-name') ?? []);
    expect(names.map((name) => name.textContent)).toEqual(['Oxlint', 'TypeScript']);
    expect(menu?.querySelector('button')).toBeNull();

    const hints = Array.from(
      container?.querySelectorAll<HTMLElement>('.lsp-picker-item .dropdown-hint') ?? []
    );
    expect(hints.map((hint) => hint.textContent)).toEqual(['workspace root', '/repo']);
    expect(hints[1]?.title).toBe('/repo');
    expect(hints[0]?.hasAttribute('title')).toBe(false);
  });

  it('shows statuses like the MCP picker: a dot, with a visible label only when not connected', () => {
    mountView(() => LspPicker({ items: ITEMS, onClose: vi.fn() }));

    const tags = Array.from(
      container?.querySelectorAll<HTMLElement>('.lsp-picker-item .mcp-status-tag') ?? []
    );
    expect(tags.map((tag) => tag.className)).toEqual([
      'mcp-status-tag status-error',
      'mcp-status-tag status-connected',
    ]);
    expect(container?.querySelector('.lsp-picker-item .model-capability-tag')).toBeNull();
    for (const tag of tags) expect(tag.lastElementChild?.className).toBe('mcp-status-dot');

    const [error, connected] = tags;
    expect(error?.querySelector('.mcp-status-label')?.textContent).toBe('error');
    expect(error?.hasAttribute('title')).toBe(false);
    expect(connected?.querySelector('.sr-only')?.textContent).toBe('connected');
    expect(connected?.querySelector('.mcp-status-label')).toBeNull();
    expect(connected?.title).toBe('Connected');
  });

  it('marks errored servers with a focusable (!) hint like MCP failures', () => {
    mountView(() => LspPicker({ items: ITEMS, onClose: vi.fn() }));

    const [errorRow, connectedRow] = Array.from(
      container?.querySelectorAll<HTMLElement>('.lsp-picker-item') ?? []
    );
    const hint = errorRow?.querySelector<HTMLElement>('.mcp-error-hint.is-error');
    expect(hint?.getAttribute('role')).toBe('img');
    expect(hint?.getAttribute('aria-label')).toContain('OpenCode server log');
    expect(hint?.tabIndex).toBe(0);
    // The hint precedes the status, matching the MCP row order.
    expect(hint?.nextElementSibling?.classList.contains('mcp-status-tag')).toBe(true);
    expect(connectedRow?.querySelector('.mcp-error-hint')).toBeNull();
  });

  it('closes on Escape', () => {
    const onClose = vi.fn();
    mountView(() => LspPicker({ items: ITEMS, onClose }));

    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    container?.querySelector('.lsp-picker-menu')?.dispatchEvent(event);
    flushSolid();

    expect(event.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
