/* oxlint-disable anti-slop/no-module-mocking -- Exercise local image lifecycle with a mocked host API. */
import { createSignal, flush as flushSolid } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { render } from '@solidjs/web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalImageResponse } from '../../shared/local-images';
import { setState } from '../lib/state';

const bridge = vi.hoisted(() => ({
  apiCall:
    vi.fn<
      (
        method: string,
        path: string,
        body: { path: string; directory?: string; sessionID?: string; original?: boolean },
        options: { signal: AbortSignal; retries: number; timeoutMs: number }
      ) => Promise<LocalImageResponse>
    >(),
  postMessage: vi.fn(),
}));
vi.mock('../lib/bridge', () => bridge);

import { LocalMarkdownImage, resetUnavailableLocalImages } from './LocalMarkdownImage';

const thumbnail = {
  url: 'data:image/webp;base64,AAAA',
  path: '/workspace/chart.png',
  mime: 'image/webp',
};
let container: HTMLDivElement;
let cleanup: (() => void) | undefined;

function mount(onUnavailable?: () => void) {
  cleanup = render(
    () => (
      <LocalMarkdownImage
        source="chart.png"
        alt="Local chart"
        directory="/workspace"
        sessionID="session-1"
        onUnavailable={onUnavailable}
      />
    ),
    container
  );
  flushSolid();
}

beforeEach(() => {
  resetUnavailableLocalImages();
  bridge.apiCall.mockReset().mockResolvedValue(thumbnail);
  bridge.postMessage.mockReset();
  setState(storePath('remoteImages', 'off'));
  flushSolid();
  container = document.createElement('div');
  document.body.append(container);
});

afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  flushSolid();
  container.remove();
  vi.unstubAllGlobals();
});

describe('LocalMarkdownImage', () => {
  it('automatically loads a thumbnail even when remote images are disabled', async () => {
    mount();
    await vi.waitFor(() =>
      expect(container.querySelector('img')?.getAttribute('src')).toBe(thumbnail.url)
    );
    expect(bridge.apiCall).toHaveBeenCalledExactlyOnceWith(
      'POST',
      '/varro/local-image',
      { path: 'chart.png', directory: '/workspace', sessionID: 'session-1' },
      { signal: expect.any(AbortSignal), retries: 0, timeoutMs: 20_000 }
    );
  });

  it('does not load offscreen images and starts when they approach the viewport', async () => {
    let enter: (() => void) | undefined;
    const disconnect = vi.fn();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
          enter = () => callback([{ isIntersecting: true }]);
        }
        observe() {}
        disconnect = disconnect;
      }
    );
    mount();
    expect(bridge.apiCall).not.toHaveBeenCalled();
    enter?.();
    flushSolid();
    await vi.waitFor(() => expect(bridge.apiCall).toHaveBeenCalledOnce());
    expect(disconnect).toHaveBeenCalled();
  });

  it('loads the original only when the preview opens', async () => {
    const original = { ...thumbnail, url: 'data:image/png;base64,BBBB', mime: 'image/png' };
    bridge.apiCall.mockResolvedValueOnce(thumbnail).mockResolvedValueOnce(original);
    mount();
    await vi.waitFor(() => expect(container.querySelector('img')).not.toBeNull());
    container.querySelector('button')?.click();
    flushSolid();
    await vi.waitFor(() =>
      expect(document.body.querySelector('.chat-image-preview-img')?.getAttribute('src')).toBe(
        original.url
      )
    );
    expect(bridge.apiCall.mock.calls[1]?.[2]).toEqual({
      path: 'chart.png',
      directory: '/workspace',
      sessionID: 'session-1',
      original: true,
    });
    document.body.querySelector<HTMLButtonElement>('[aria-label="Close image preview"]')?.click();
    flushSolid();
    expect(bridge.apiCall.mock.calls[1]?.[3].signal.aborted).toBe(true);
  });

  it('cancels pending work on unmount and ignores late results', async () => {
    let resolve: ((value: LocalImageResponse) => void) | undefined;
    bridge.apiCall.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      })
    );
    mount();
    const signal = bridge.apiCall.mock.calls[0]?.[3].signal;
    cleanup?.();
    cleanup = undefined;
    expect(signal?.aborted).toBe(true);
    resolve?.(thumbnail);
    await Promise.resolve();
    expect(container.querySelector('img')).toBeNull();
  });

  it('renders nothing and notifies the host when a file is unavailable', async () => {
    bridge.apiCall.mockRejectedValueOnce(new Error('Local image is not in an open workspace'));
    const onUnavailable = vi.fn();
    mount(onUnavailable);
    await vi.waitFor(() => expect(onUnavailable).toHaveBeenCalledOnce());
    flushSolid();
    expect(container.textContent).toBe('');
    expect(container.querySelector('.local-markdown-image')).toBeNull();
  });

  it('collapses a remounted unavailable image without requesting it again', async () => {
    bridge.apiCall.mockRejectedValueOnce(new Error('Local image is not in an open workspace'));
    mount(vi.fn());
    await vi.waitFor(() => expect(bridge.apiCall).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(container.querySelector('.local-markdown-image')).toBeNull());
    cleanup?.();
    cleanup = undefined;
    flushSolid();

    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    const onUnavailable = vi.fn();
    mount(onUnavailable);
    expect(onUnavailable).toHaveBeenCalledOnce();
    expect(container.querySelector('.local-markdown-image')).toBeNull();
    expect(bridge.apiCall).toHaveBeenCalledOnce();
  });

  it('keeps a loaded thumbnail when its scope is re-read with the same values', async () => {
    // Message completion and session refreshes re-notify these inputs with equal values.
    const [directory, setDirectory] = createSignal('/workspace', { equals: false });
    cleanup = render(
      () => (
        <LocalMarkdownImage
          source="chart.png"
          alt="Local chart"
          directory={directory()}
          sessionID="session-1"
        />
      ),
      container
    );
    flushSolid();
    await vi.waitFor(() => expect(container.querySelector('img')).not.toBeNull());
    const image = container.querySelector('img');

    setDirectory('/workspace');
    flushSolid();

    expect(container.querySelector('.local-markdown-image-placeholder')).toBeNull();
    expect(container.querySelector('img')).toBe(image);
    expect(bridge.apiCall).toHaveBeenCalledOnce();
    expect(bridge.apiCall.mock.calls[0]?.[3].signal.aborted).toBe(false);
  });

  it('reloads when the image scope changes', async () => {
    const [directory, setDirectory] = createSignal('/workspace');
    cleanup = render(
      () => (
        <LocalMarkdownImage
          source="chart.png"
          alt="Local chart"
          directory={directory()}
          sessionID="session-1"
        />
      ),
      container
    );
    flushSolid();
    await vi.waitFor(() => expect(container.querySelector('img')).not.toBeNull());

    setDirectory('/other');
    flushSolid();

    await vi.waitFor(() => expect(bridge.apiCall).toHaveBeenCalledTimes(2));
    expect(bridge.apiCall.mock.calls[0]?.[3].signal.aborted).toBe(true);
    expect(bridge.apiCall.mock.calls[1]?.[2]).toEqual({
      path: 'chart.png',
      directory: '/other',
      sessionID: 'session-1',
    });
  });

  it('paints a remounted thumbnail from the cache only for the same path, folder, and session', async () => {
    const mountScope = (sessionID: string) => {
      cleanup?.();
      cleanup = render(
        () => (
          <LocalMarkdownImage
            source="chart.png"
            alt="Local chart"
            directory="/workspace"
            sessionID={sessionID}
          />
        ),
        container
      );
      flushSolid();
    };
    mountScope('session-1');
    await vi.waitFor(() => expect(container.querySelector('img')).not.toBeNull());

    mountScope('session-1');
    expect(container.querySelector('.local-markdown-image-placeholder')).toBeNull();
    expect(container.querySelector('img')?.getAttribute('src')).toBe(thumbnail.url);
    expect(bridge.apiCall).toHaveBeenCalledOnce();

    mountScope('session-2');
    expect(container.querySelector('.local-markdown-image-placeholder')).not.toBeNull();
    await vi.waitFor(() => expect(bridge.apiCall).toHaveBeenCalledTimes(2));
    expect(bridge.apiCall.mock.calls[1]?.[2]).toEqual({
      path: 'chart.png',
      directory: '/workspace',
      sessionID: 'session-2',
    });
  });

  it('keeps the thumbnail preview when the original cannot be read', async () => {
    bridge.apiCall
      .mockResolvedValueOnce(thumbnail)
      .mockRejectedValueOnce(new Error('Local image is not in an open workspace'));
    const onUnavailable = vi.fn();
    mount(onUnavailable);
    await vi.waitFor(() => expect(container.querySelector('img')).not.toBeNull());
    container.querySelector('button')?.click();
    flushSolid();
    await vi.waitFor(() => expect(bridge.apiCall).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    flushSolid();
    expect(document.body.querySelector('.chat-image-preview-img')?.getAttribute('src')).toBe(
      thumbnail.url
    );
    expect(container.querySelector('img')).not.toBeNull();
    expect(onUnavailable).not.toHaveBeenCalled();
  });
});
