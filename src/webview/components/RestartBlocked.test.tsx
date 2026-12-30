import { flush as flushSolid } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import { resetDefaultAppState, setState, state } from '../lib/state';

const postMessageMock = vi.hoisted(() => vi.fn());

/* oxlint-disable anti-slop/no-module-mocking -- These tests exercise RestartBlocked's bridge module integration. */
vi.mock('../lib/bridge', () => ({
  postMessage: postMessageMock,
}));

import { RestartBlocked } from './RestartBlocked';

describe('RestartBlocked', () => {
  let container: HTMLDivElement;
  let cleanup: (() => void) | undefined;

  function button(label: string) {
    const match = Array.from(container.querySelectorAll('button')).find(
      (element) => (element.getAttribute('aria-label') ?? element.textContent?.trim()) === label
    );
    if (!match) throw new Error(`Missing restart button: ${label}`);
    return match;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    flushSolid();
    resetDefaultAppState();
    flushSolid();
    setState(
      storePath('restartBlocked', {
        totalSessionCount: 3,
        directories: [
          { directory: '/repo-a', sessionCount: 2 },
          { directory: '/repo-b', sessionCount: 1 },
        ],
      })
    );
    flushSolid();
    container = document.createElement('div');
    document.body.appendChild(container);
    cleanup = render(() => RestartBlocked(), container);
    flushSolid();
  });

  afterEach(() => {
    cleanup?.();
    flushSolid();
    container.remove();
    flushSolid();
    resetDefaultAppState();
    flushSolid();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('wraps long directories between path segments without changing their text', () => {
    setState(
      storePath('restartBlocked', {
        totalSessionCount: 1,
        directories: [{ directory: '/Users/dev/very-long-project/packages/web', sessionCount: 1 }],
      })
    );
    flushSolid();

    const path = container.querySelector<HTMLElement>(
      '[title="/Users/dev/very-long-project/packages/web"]'
    );
    expect(path?.textContent).toBe('/Users/dev/very-long-project/packages/web');
    // One break opportunity after each separator: "/", "Users/", "dev/", ... "packages/".
    expect(path?.querySelectorAll('wbr')).toHaveLength(5);
  });

  it('renders directory counts and periodically checks again', async () => {
    expect(container.textContent).toContain('all 3 sessions finish');
    expect(container.textContent).toContain('Checking every 3 seconds');
    const rows = container.querySelectorAll('li');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('/repo-a');
    expect(rows[0]?.textContent).toContain('2 sessions');
    expect(rows[1]?.textContent).toContain('/repo-b');
    expect(rows[1]?.textContent).toContain('1 session');

    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await vi.advanceTimersByTimeAsync(3000);
    expect(postMessageMock).not.toHaveBeenCalled();
    visibility.mockReturnValue('visible');
    await vi.advanceTimersByTimeAsync(3000);
    flushSolid();

    expect(postMessageMock).toHaveBeenCalledWith({
      type: 'server/restart/check',
      payload: { checkId: expect.any(Number) },
    });
  });

  it('shortens the workspace home prefix and preserves distinct full paths', () => {
    setState(storePath('editorContext', 'workspacePath', '/Users/dev/work/varro'));
    setState(
      storePath('restartBlocked', {
        totalSessionCount: 2,
        directories: [
          { directory: '/Users/dev/work/varro', sessionCount: 1 },
          { directory: '/Users/dev2/work/varro', sessionCount: 1 },
        ],
      })
    );
    flushSolid();
    expect(container.querySelector('[title="/Users/dev/work/varro"]')?.textContent).toBe(
      '~/work/varro'
    );
    expect(container.textContent).toContain('/Users/dev2/work/varro');
    expect(container.textContent).toContain('both sessions finish');
  });

  it('keeps the confirmation and project list current and lets users keep waiting', async () => {
    button('Force restart').click();
    flushSolid();
    expect(container.querySelector('h2')?.textContent).toBe('Force restart OpenCode?');
    expect(container.textContent).toContain('may interrupt all 3 sessions');
    expect(document.activeElement).toBe(button('Keep waiting'));
    expect(postMessageMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3000);
    expect(postMessageMock).toHaveBeenCalledWith({
      type: 'server/restart/check',
      payload: { checkId: expect.any(Number) },
    });
    setState(
      storePath('restartBlocked', {
        totalSessionCount: 1,
        directories: [{ directory: null, sessionCount: 1 }],
      })
    );
    flushSolid();
    expect(container.textContent).toContain('may interrupt the last session');
    expect(container.textContent).toContain('Unknown directory');
    expect(container.querySelectorAll('li')).toHaveLength(1);
    button('Keep waiting').click();
    flushSolid();
    expect(document.activeElement).toBe(button('Force restart'));
    expect(container.textContent).toContain('the last session finishes');
    expect(postMessageMock).toHaveBeenCalledTimes(1);
  });

  it('returns to waiting on Escape without cancelling or restarting', () => {
    button('Force restart').click();
    flushSolid();
    button('Force restart').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
    );
    flushSolid();
    expect(container.querySelector('h2')?.textContent).toBe('Waiting to restart OpenCode');
    expect(document.activeElement).toBe(button('Force restart'));
    expect(state.restartBlocked).not.toBeNull();
    expect(postMessageMock).not.toHaveBeenCalled();
  });

  it('requires a separate confirmation and suppresses duplicate requests while restarting', async () => {
    button('Force restart').click();
    flushSolid();
    const confirm = button('Force restart');
    confirm.dispatchEvent(new MouseEvent('click', { detail: 2, bubbles: true }));
    flushSolid();
    expect(postMessageMock).not.toHaveBeenCalled();
    confirm.click();
    flushSolid();
    expect(container.querySelector('h2')?.textContent).toBe('Restarting OpenCode');
    expect(container.querySelector('button')).toBeNull();
    await vi.advanceTimersByTimeAsync(5000);
    flushSolid();
    expect(postMessageMock).toHaveBeenCalledTimes(1);
    expect(postMessageMock).toHaveBeenCalledWith({
      type: 'server/restart',
      payload: { force: true },
    });
    button('Force restart').click();
    flushSolid();
    expect(container.querySelector('h2')?.textContent).toBe('Force restart OpenCode?');
    expect(postMessageMock).toHaveBeenCalledTimes(1);
  });

  it.each(['Close restart status', 'Cancel restart'])(
    'closes via %s without restarting',
    (label) => {
      button(label).click();
      flushSolid();

      expect(state.restartBlocked).toBeNull();
      expect(postMessageMock).not.toHaveBeenCalled();
    }
  );
});
