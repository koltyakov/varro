import { createEffect, createMemo, createSignal, untrack, type Accessor } from 'solid-js';
import { apiCall } from './bridge';
import type { FilePart, Part } from '../types';
import { isString } from '../../shared/type-utils';

let thumbnailQueue: Promise<void> = Promise.resolve();

function loadThumbnail(path: string, signal: AbortSignal): Promise<string> {
  const request = thumbnailQueue.then(async () => {
    signal.throwIfAborted();
    const value = await apiCall<{ url: string | null }>(
      'GET',
      `${path}${path.includes('?') ? '&' : '?'}view=thumbnail`,
      undefined,
      { signal, retries: 0 }
    );
    return value.url ?? IMAGE_PLACEHOLDER;
  });
  // The caller reports failures. Keep the queue usable after cancellation or a failed preview.
  thumbnailQueue = request.then(
    () => {},
    () => {}
  );
  return request;
}

export const IMAGE_PLACEHOLDER =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="384" height="256" viewBox="0 0 384 256"><rect width="384" height="256" fill="#888" fill-opacity=".12"/><path d="M160 150l22-28 18 20 12-14 20 26h-72zm0-48h72v52h-72z" fill="none" stroke="#888" stroke-width="3"/></svg>'
  );

export function deferredFilePath(url: string): string | null {
  return url.startsWith('varro-content:') ? url.slice('varro-content:'.length) : null;
}

export async function loadFileContent(url: string, signal?: AbortSignal): Promise<string> {
  const path = deferredFilePath(url);
  if (!path) return url;
  const part = await apiCall<FilePart>('GET', path, undefined, { signal, retries: 0 });
  if (part.type !== 'file' || !isString(part.url) || deferredFilePath(part.url))
    throw new Error('Invalid attachment response');
  return part.url;
}

// A view toggle can hydrate many completed edits in separate bridge messages.
// Publish replies ready for the same paint together so each one doesn't rebuild
// the virtual range and evict another row that's still loading.
// A single detached toggle can return 24 multi-file edits together. Give the
// visible rows first paint and let range reconciliation cancel obsolete overscan.
const PREVIEWS_PER_FRAME = 4;
const previewCommits = new Map<AbortSignal, { publish: () => void; offscreen: boolean }>();
let previewFrame = 0;
function publishPreviews() {
  const ready = [...previewCommits].toSorted(
    ([, a], [, b]) => Number(a.offscreen) - Number(b.offscreen)
  );
  for (const [signal, preview] of ready.slice(0, PREVIEWS_PER_FRAME)) {
    if (previewCommits.delete(signal)) preview.publish();
  }
  previewFrame = previewCommits.size ? requestAnimationFrame(publishPreviews) : 0;
}

/** Detail data belongs to the mounted disclosure, not the canonical streaming store. */
export function createDeferredPart<T extends Part & { deferred?: string }>(
  source: Accessor<T>,
  enabled: Accessor<boolean>,
  offscreen?: Accessor<boolean | undefined>
) {
  const [loaded, setLoaded] = createSignal<T>();
  const [error, setError] = createSignal('');
  const [loading, setLoading] = createSignal(false);
  const [attempt, setAttempt] = createSignal(0);
  const requestPath = createMemo(() => (enabled() ? source().deferred : undefined));
  const requestKey = createMemo(() => ({ path: requestPath(), attempt: attempt() }));
  type RequestKey = ReturnType<typeof requestKey>;
  let invalidate: ((key: RequestKey) => void) | undefined;
  createEffect(requestKey, (key) => {
    const { path } = key;
    setError('');
    setLoading(false);
    // History and live events can address the same running call with different
    // directory queries. Keep its painted details while the replacement loads.
    // Closing the disclosure still releases them immediately.
    const previous = untrack(loaded);
    if (!path || previous?.type !== 'tool' || previous.state.status !== 'running') {
      setLoaded(undefined);
    }
    if (!path) return undefined;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;
    let dirty = false;
    let nextRequestAt = 0;
    let started = false;
    const refresh = () => {
      if (
        inFlight ||
        timer !== undefined ||
        controller.signal.aborted ||
        untrack(requestKey) !== key
      )
        return;
      const delay = nextRequestAt - Date.now();
      if (delay > 0) {
        timer = setTimeout(() => {
          timer = undefined;
          refresh();
        }, delay);
        return;
      }
      started = true;
      const part = untrack(source);
      dirty = false;
      inFlight = true;
      nextRequestAt = Date.now() + 100;
      setError('');
      setLoading(true);
      void apiCall<T>('GET', path, undefined, { signal: controller.signal, retries: 0 })
        .then((value) => {
          if (controller.signal.aborted) return;
          if (
            value.id !== part.id ||
            value.messageID !== part.messageID ||
            value.sessionID !== part.sessionID ||
            value.type !== part.type
          )
            throw new Error('Invalid message detail response');
          const publish = () => setLoaded(() => value);
          if (
            part.type === 'tool' &&
            part.state.status === 'completed' &&
            part.state.deferredFiles?.length
          ) {
            previewCommits.set(controller.signal, { publish, offscreen: !!offscreen?.() });
            previewFrame ||= requestAnimationFrame(publishPreviews);
          } else publish();
        })
        // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Promise rejection values have no typed contract.
        .catch((reason: unknown) => {
          if (!controller.signal.aborted)
            setError(reason instanceof Error ? reason.message : String(reason));
        })
        .finally(() => {
          inFlight = false;
          if (controller.signal.aborted) return;
          setLoading(false);
          if (dirty) refresh();
        });
    };
    // One request at a time, at most ten per second, only while the disclosure
    // owns its details. Stream updates coalesce without starving a pending read.
    invalidate = (current) => {
      if (current !== key) return;
      dirty = true;
      refresh();
    };
    // A part update may invalidate before this path's owner has installed its callback.
    queueMicrotask(() => {
      if (!started && !controller.signal.aborted && untrack(requestKey) === key) refresh();
    });
    return () => {
      invalidate = undefined;
      if (previewCommits.delete(controller.signal) && !previewCommits.size) {
        cancelAnimationFrame(previewFrame);
        previewFrame = 0;
      }
      controller.abort();
      clearTimeout(timer);
    };
  });
  createEffect(
    () => {
      const key = requestKey();
      const part = source();
      if (part.type === 'tool') {
        const state = part.state;
        void state.input;
        if (state.status === 'pending') void state.raw;
        else {
          void state.metadata;
          if (state.status === 'completed') void state.output;
          if (state.status === 'error') void state.error;
        }
      }
      return key;
    },
    (key) => invalidate?.(key)
  );
  const detail = () => {
    const value = loaded();
    const current = source();
    if (
      !value ||
      !requestPath() ||
      value.type !== current.type ||
      value.id !== current.id ||
      value.messageID !== current.messageID ||
      value.sessionID !== current.sessionID
    )
      return undefined;
    if (
      value.type === 'tool' &&
      current.type === 'tool' &&
      (value.callID !== current.callID ||
        value.tool !== current.tool ||
        value.state.status !== current.state.status)
    )
      return undefined;
    return value;
  };
  return {
    part: () => detail() ?? source(),
    loading: () => (loading() || !!requestPath()) && !detail() && !error(),
    error,
    retry: () => setAttempt((value) => value + 1),
  };
}

export function createDeferredImage(
  source: Accessor<string>,
  thumbnail: boolean,
  enabled: Accessor<boolean> = () => true
) {
  const [resolved, setResolved] = createSignal<{ source: string; url: string }>();
  const [error, setError] = createSignal('');
  const [attempt, setAttempt] = createSignal(0);
  createEffect(
    () => ({ url: source(), active: enabled(), attempt: attempt() }),
    ({ url, active }) => {
      setError('');
      const path = deferredFilePath(url);
      if (!active || !path) return undefined;
      const controller = new AbortController();
      const request = thumbnail
        ? loadThumbnail(path, controller.signal)
        : loadFileContent(url, controller.signal);
      void request
        .then((value) => {
          if (!controller.signal.aborted) setResolved({ source: url, url: value });
        })
        // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Promise rejection values have no typed contract.
        .catch((reason: unknown) => {
          if (!controller.signal.aborted)
            setError(reason instanceof Error ? reason.message : String(reason));
        });
      return () => {
        controller.abort();
        setResolved(undefined);
      };
    }
  );
  return {
    url: () =>
      !deferredFilePath(source())
        ? source()
        : resolved()?.source === source()
          ? resolved()!.url
          : IMAGE_PLACEHOLDER,
    error,
    retry: () => setAttempt((value) => value + 1),
  };
}
