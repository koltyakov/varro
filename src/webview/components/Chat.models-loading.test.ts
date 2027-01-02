import { storePath } from '@solidjs/signals';
import { render } from '@solidjs/web';
import { flush } from 'solid-js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetDefaultAppState, setShowModels, setShowSessionPicker, setState } from '../lib/state';
import type { Session } from '../types';
import { Chat } from './Chat';

// The Models code loads once per test file, so the first load needs a file without other tests.

let container: HTMLDivElement;
let cleanup: (() => void) | undefined;
let desktop = false;
const mediaListeners = new Set<(event: MediaQueryListEvent) => void>();

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(min-width: 1400px)' && desktop,
    media: query,
    addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
      if (query === '(min-width: 1400px)') mediaListeners.add(listener);
    },
    removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) =>
      mediaListeners.delete(listener),
  }));
});

afterEach(() => {
  cleanup?.();
  flush();
  container.remove();
  resetDefaultAppState();
  flush();
  vi.unstubAllGlobals();
});

function session(id: string, updated: number): Session {
  return {
    id,
    projectID: 'project-1',
    directory: '/repo',
    title: id,
    version: '1',
    time: { created: updated - 1_000, updated },
  };
}

it('shows loading dots before rendering Models on desktop from the session picker', async () => {
  setState(storePath('sessions', [session('session-1', 500), session('session-2', 400)]));
  setState(storePath('activeSessionId', 'session-1'));
  setShowSessionPicker(true);
  setShowModels(true);
  flush();
  cleanup = render(() => Chat(), container);
  flush();

  const loading = container.querySelector('[role="status"][aria-label="Loading models"]');
  expect(loading?.parentElement?.classList.contains('models-panel')).toBe(true);
  expect(loading?.querySelectorAll('.chat-messages-loading-dot')).toHaveLength(3);
  expect(container.querySelector('.models-header')).toBeNull();

  desktop = true;
  // SAFETY: Chat reads only these two fields of a media query event.
  const change = { matches: true, media: '(min-width: 1400px)' } as MediaQueryListEvent;
  for (const listener of mediaListeners) listener(change);
  flush();
  await vi.waitFor(() => {
    flush();
    expect(container.querySelector('.models-header')).toBeInstanceOf(HTMLDivElement);
  });
  expect(container.querySelector('[aria-label="Loading models"]')).toBeNull();

  setShowModels(false);
  flush();
  expect(container.querySelector('.models-panel')).toBeNull();
  setShowModels(true);
  flush();
  await vi.waitFor(() => {
    flush();
    expect(container.querySelector('.models-header')).toBeInstanceOf(HTMLDivElement);
  });
  expect(container.querySelector('[aria-label="Loading models"]')).toBeNull();
});
