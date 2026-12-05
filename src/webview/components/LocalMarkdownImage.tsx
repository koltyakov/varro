import { createEffect, createMemo, createSignal, onCleanup, Show, untrack } from 'solid-js';
import { VARRO_API_ENDPOINTS } from '../../shared/protocol';
import type { LocalImageRequest, LocalImageResponse } from '../../shared/local-images';
import { apiCall } from '../lib/bridge';
import { ImagePreviewOverlay, createImagePreviewEffect } from './ImagePreview';
import type { PreviewImage } from './ImagePreview';

const UNAVAILABLE_LIMIT = 500;
/** Remember failures so remounted rows collapse immediately instead of reserving a frame again. */
const unavailable = new Set<string>();

const THUMBNAIL_TTL_MS = 5 * 60_000;
const THUMBNAIL_CACHE_LIMIT = 64;
const THUMBNAIL_CACHE_MAX_BYTES = 4 * 1024 * 1024;
/**
 * Loaded thumbnails by scope. Streaming Markdown rebuilds an image's host when its paragraph
 * settles, so a cached thumbnail paints on the new host's first frame instead of the placeholder.
 */
const thumbnails = new Map<string, { image: LocalImageResponse; expires: number }>();

function scopeKey(scope: Pick<LocalImageRequest, 'path' | 'directory' | 'sessionID'>) {
  return JSON.stringify([scope.path, scope.directory ?? '', scope.sessionID ?? '']);
}

function rememberUnavailable(key: string) {
  thumbnails.delete(key);
  unavailable.delete(key);
  unavailable.add(key);
  if (unavailable.size > UNAVAILABLE_LIMIT) {
    const oldest = unavailable.values().next().value;
    if (oldest !== undefined) unavailable.delete(oldest);
  }
}

function cachedThumbnail(key: string): LocalImageResponse | null {
  const entry = thumbnails.get(key);
  if (!entry) return null;
  if (entry.expires <= Date.now()) {
    thumbnails.delete(key);
    return null;
  }
  return entry.image;
}

function rememberThumbnail(key: string, image: LocalImageResponse) {
  thumbnails.delete(key);
  thumbnails.set(key, { image, expires: Date.now() + THUMBNAIL_TTL_MS });
  let bytes = 0;
  for (const value of thumbnails.values()) bytes += value.image.url.length * 2;
  while (thumbnails.size > THUMBNAIL_CACHE_LIMIT || bytes > THUMBNAIL_CACHE_MAX_BYTES) {
    const oldest = thumbnails.keys().next().value;
    if (oldest === undefined) break;
    bytes -= thumbnails.get(oldest)!.image.url.length * 2;
    thumbnails.delete(oldest);
  }
}

/** Test-only reset for the module-level failure and thumbnail caches. */
export function resetUnavailableLocalImages() {
  unavailable.clear();
  thumbnails.clear();
}

/**
 * Reserve the frame before requesting media; original bytes are only used by an open preview.
 * Unavailable images render nothing and call `onUnavailable` so the host can drop its frame.
 */
export function LocalMarkdownImage(props: {
  source: string;
  alt: string;
  directory?: string;
  sessionID?: string;
  onUnavailable?: () => void;
}) {
  const currentScope = (): Pick<LocalImageRequest, 'path' | 'directory' | 'sessionID'> => ({
    path: props.source,
    directory: props.directory,
    sessionID: props.sessionID,
  });
  const [image, setImage] = createSignal<LocalImageResponse | null>(
    untrack(() => cachedThumbnail(scopeKey(currentScope())))
  );
  const [failed, setFailed] = createSignal(false);
  const [preview, setPreview] = createSignal<PreviewImage | null>(null);
  const [nearViewport, setNearViewport] = createSignal(false);
  const [element, setElement] = createSignal<HTMLSpanElement>();
  let controller: AbortController | undefined;
  let previewController: AbortController | undefined;
  onCleanup(() => {
    controller?.abort();
    previewController?.abort();
  });
  const closePreview = () => {
    previewController?.abort();
    setPreview(null);
  };
  createImagePreviewEffect(() => preview() !== null, closePreview);

  const request = (signal: AbortSignal, original = false, scope = currentScope()) => {
    const body: LocalImageRequest = { ...scope };
    if (original) body.original = true;
    return apiCall<LocalImageResponse>('POST', VARRO_API_ENDPOINTS.localImage, body, {
      signal,
      retries: 0,
      timeoutMs: 20_000,
    });
  };

  const markUnavailable = (key: string) => {
    rememberUnavailable(key);
    setImage(null);
    setFailed(true);
    props.onUnavailable?.();
  };

  // Effect callbacks rerun on every compute. Message completion and session refreshes re-read
  // these props with equal values, so dedupe by key rather than abort a loaded thumbnail and
  // repaint the placeholder.
  const load = createMemo(
    () => {
      const scope = currentScope();
      const key = scopeKey(scope);
      // Known failures skip the viewport wait so the frame never paints.
      if (unavailable.has(key)) return { scope, key, known: true };
      return nearViewport() ? { scope, key, known: false } : null;
    },
    { equals: (a, b) => a?.key === b?.key && a?.known === b?.known }
  );

  createEffect(load, (next) => {
    if (!next) return;
    if (next.known) {
      markUnavailable(next.key);
      return;
    }
    setFailed(false);
    closePreview();
    const cached = cachedThumbnail(next.key);
    if (cached) {
      setImage(cached);
      return;
    }
    const current = new AbortController();
    controller = current;
    setImage(null);
    void request(current.signal, false, next.scope).then(
      (result) => {
        if (current.signal.aborted) return;
        rememberThumbnail(next.key, result);
        setImage(result);
      },
      () => {
        if (!current.signal.aborted) markUnavailable(next.key);
      }
    );
    return () => current.abort();
  });

  createEffect(element, (node) => {
    if (!node) return;
    if (typeof IntersectionObserver === 'undefined') {
      setNearViewport(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        setNearViewport(true);
        observer.disconnect();
      },
      { rootMargin: '200px' }
    );
    observer.observe(node);
    return () => observer.disconnect();
  });

  async function openPreview() {
    const loaded = image();
    if (!loaded) return;
    previewController?.abort();
    const current = new AbortController();
    previewController = current;
    setPreview({
      url: loaded.url,
      alt: props.alt,
      title: props.alt || loaded.path,
      mime: loaded.mime,
    });
    try {
      const original = await request(current.signal, true);
      if (!current.signal.aborted)
        setPreview({
          url: original.url,
          alt: props.alt,
          title: props.alt || original.path,
          mime: original.mime,
        });
    } catch {
      // Keep showing the thumbnail when the original can no longer be read.
    }
  }

  return (
    <Show when={!failed()}>
      <span ref={setElement} class="local-markdown-image" title={props.source}>
        <Show
          when={image()}
          fallback={
            <span class="local-markdown-image-placeholder" role="status">
              {props.alt || 'Loading local image...'}
            </span>
          }
        >
          {(loaded) => (
            <button
              type="button"
              class="remote-markdown-image-preview"
              aria-label={`Open image preview: ${props.alt || props.source}`}
              ref={(button) =>
                button.addEventListener('click', (event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  void openPreview();
                })
              }
            >
              <img src={loaded().url} alt={props.alt} />
            </button>
          )}
        </Show>
      </span>
      <ImagePreviewOverlay image={preview()} onClose={closePreview} />
    </Show>
  );
}
