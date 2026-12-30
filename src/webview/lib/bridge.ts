import { getHostExtension } from '../host/extensions';
import { snapshot } from 'solid-js';
import type { SlowRequest } from '../../shared/connection-notices';
import type { ExtensionMessage, WebviewMessage } from '../../shared/protocol';
import type { FileReference } from '../../shared/file-reference';
import { parseExtensionMessage } from '../../shared/extension-message';
import { isString, type UnknownRecord, isObject, isRecord } from './runtime-values';

type MessageHandler = (msg: ExtensionMessage) => void;
type SendResult = { sent: boolean; error?: unknown };
export type SlowApiRequest = SlowRequest & { id: number };
export type OpenPathResult = Extract<
  ExtensionMessage,
  { type: 'vscode/open-result' }
>['payload']['status'];
type SlowApiRequestHandler = (requests: readonly SlowApiRequest[]) => void;
type ApiCallOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
  retries?: number;
  permissionAutomationLease?: number;
  permissionAutomationSessionID?: string;
  queuedMessageDispatch?: { itemId: string; lease: number };
  interruptedRecovery?: true;
  /** False keeps a long request out of the active chat's slow-request warning. */
  reportSlow?: boolean;
};

const handlers = new Set<MessageHandler>();
const slowApiRequestHandlers = new Set<SlowApiRequestHandler>();
const slowApiRequests = new Map<number, SlowApiRequest>();
let disposed = false;
let bridgeInitialized = false;
let unsubscribeHost: (() => void) | undefined;
const BRIDGE_CLEANUP_KEY = '__cleanupVarroBridge';
type BridgeWindow = Window & {
  [BRIDGE_CLEANUP_KEY]?: () => void;
  __sendToExtension?: (message: WebviewMessage) => void;
};
// SAFETY: Browser globals may carry the two optional bridge callbacks declared above.
const bridgeWindow = window as BridgeWindow;

bridgeWindow[BRIDGE_CLEANUP_KEY]?.();

const STREAM_BATCH_MS = 16;
const MAX_STREAM_BATCH_SIZE = 64;
let streamBatch: ExtensionMessage[] = [];
let streamBatchTimer: ReturnType<typeof setTimeout> | undefined;

function flushStreamBatch() {
  if (streamBatchTimer !== undefined) clearTimeout(streamBatchTimer);
  streamBatchTimer = undefined;
  if (streamBatch.length === 0) return;
  const messages = streamBatch;
  streamBatch = [];
  for (const message of messages) {
    try {
      for (const handler of handlers) handler(message);
    } catch (error) {
      // Preserve normal uncaught-error reporting without losing subsequent packets in the batch.
      queueMicrotask(() => {
        throw error;
      });
    }
  }
}

const messageListener = (event: Pick<MessageEvent, 'data'>) => {
  const msg = parseExtensionMessage(event.data);
  if (!msg) return;
  if (
    msg.type === 'server/event' &&
    (msg.payload.type === 'message.part.updated' ||
      msg.payload.type.startsWith('session.next.tool.'))
  ) {
    streamBatch.push(msg);
    if (streamBatch.length >= MAX_STREAM_BATCH_SIZE) flushStreamBatch();
    else streamBatchTimer ??= setTimeout(flushStreamBatch, STREAM_BATCH_MS);
    return;
  }
  // Permissions, questions, completion, and RPC messages are ordering barriers and remain immediate.
  flushStreamBatch();
  for (const handler of handlers) handler(msg);
};

export function cleanupBridge() {
  if (!bridgeInitialized && disposed) return;
  if (streamBatchTimer !== undefined) clearTimeout(streamBatchTimer);
  streamBatchTimer = undefined;
  streamBatch = [];
  window.removeEventListener('message', messageListener);
  unsubscribeHost?.();
  unsubscribeHost = undefined;
  bridgeInitialized = false;
  handlers.clear();
  for (const p of pending.values()) {
    p.cancelHostRequest();
    p.reject(new Error('Bridge cleaned up'));
  }
  pending.clear();
  for (const request of pendingOpenPaths.values()) {
    clearTimeout(request.timer);
    request.reject(new Error('Bridge cleaned up'));
  }
  pendingOpenPaths.clear();
  slowApiRequests.clear();
  notifySlowApiRequestsChanged();
  slowApiRequestHandlers.clear();
  for (const retry of pendingRetries) {
    clearTimeout(retry.timer);
    pendingRetries.delete(retry);
    retry.reject(new Error('Bridge cleaned up'));
  }
  disposed = true;
  if (bridgeWindow[BRIDGE_CLEANUP_KEY] === cleanupBridge) {
    delete bridgeWindow[BRIDGE_CLEANUP_KEY];
  }
}

export function onMessage(handler: MessageHandler): () => void {
  handlers.add(handler);
  return () => handlers.delete(handler);
}

export function onSlowApiRequestsChange(handler: SlowApiRequestHandler): () => void {
  slowApiRequestHandlers.add(handler);
  handler([...slowApiRequests.values()]);
  return () => slowApiRequestHandlers.delete(handler);
}

export function postMessage(msg: WebviewMessage): boolean {
  return sendToExtension(msg).sent;
}

/** Plain message containers already visited, mapped to their store-free replacements. */
type StoreValueCopies = Map<object, unknown>;

function isPlainContainer<T extends object>(value: T): boolean {
  if (Array.isArray(value)) return true;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// `snapshot` unwraps only a store proxy passed to it directly, so messages that wrap store values
// in plain objects or arrays need each nested proxy replaced. Unchanged containers are reused.
function snapshotStoreValues<T>(value: T, seen: StoreValueCopies): T {
  if (!isObject(value)) return value;
  if (seen.has(value)) {
    // SAFETY: seen maps each visited container to itself or its same-shaped replacement.
    return seen.get(value) as T;
  }
  const plain = snapshot(value);
  if (plain !== value || !isPlainContainer(value)) return plain;
  // A cycle back to this container reuses it as is.
  seen.set(value, value);
  const copy = Array.isArray(value)
    ? snapshotArrayItems(value, seen)
    : isRecord(value)
      ? snapshotRecordFields(value, seen)
      : undefined;
  if (!copy) return value;
  seen.set(value, copy);
  // SAFETY: the copy differs from the original only where store proxies became plain snapshots.
  return copy as T;
}

function snapshotArrayItems<Item>(
  items: readonly Item[],
  seen: StoreValueCopies
): Item[] | undefined {
  let copy: Item[] | undefined;
  for (let index = 0; index < items.length; index++) {
    const item = items[index]!;
    const next = snapshotStoreValues(item, seen);
    if (next === item) continue;
    copy ??= items.slice();
    copy[index] = next;
  }
  return copy;
}

function snapshotRecordFields(
  record: UnknownRecord,
  seen: StoreValueCopies
): UnknownRecord | undefined {
  let copy: UnknownRecord | undefined;
  for (const key of Object.keys(record)) {
    const field = record[key];
    const next = snapshotStoreValues(field, seen);
    if (next === field) continue;
    copy ??= { ...record };
    copy[key] = next;
  }
  return copy;
}

function sendToExtension(msg: WebviewMessage): SendResult {
  if (disposed) return { sent: false };
  const send = getHostExtension()?.services?.send ?? bridgeWindow.__sendToExtension;
  if (!send) return { sent: false };
  try {
    // Solid store proxies cannot cross the host's structured-clone boundary.
    send(snapshotStoreValues(msg, new Map()));
    return { sent: true };
  } catch (error) {
    return { sent: false, error };
  }
}

let reqId = 0;
let openPathRequestId = 0;
const pendingOpenPaths = new Map<
  number,
  {
    resolve(result: OpenPathResult): void;
    reject(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
  }
>();
const pending = new Map<
  number,
  {
    resolve(v: UnknownRecord[string]): void;
    reject(cause: unknown): void;
    timer: ReturnType<typeof setTimeout>;
    slowTimer: ReturnType<typeof setTimeout>;
    cleanupAbort?: () => void;
    cancelHostRequest(): void;
  }
>();
type PendingRetry = {
  timer: number;
  reject(error: Error): void;
};
const pendingRetries = new Set<PendingRetry>();
const API_CALL_TIMEOUT_MS = 35_000;
const API_CALL_LONG_TIMEOUT_MS = 40_000;
const API_CALL_MCP_AUTH_TIMEOUT_MS = 315_000;
const API_CALL_RETRY_DELAY_MS = 150;
export const SLOW_API_REQUEST_THRESHOLD_MS = 15_000;

const handleBridgeMessage: MessageHandler = (msg) => {
  if (msg.type === 'vscode/open-result') {
    const request = pendingOpenPaths.get(msg.payload.requestId);
    if (!request) return;
    clearTimeout(request.timer);
    pendingOpenPaths.delete(msg.payload.requestId);
    request.resolve(msg.payload.status);
    return;
  }
  if (msg.type === 'api/response') {
    const p = pending.get(msg.payload.id);
    if (!p) return;
    if (msg.payload.error) p.reject(new Error(msg.payload.error));
    else p.resolve(msg.payload.data);
  }
};

export function initializeBridge() {
  if (bridgeInitialized) return;
  disposed = false;
  bridgeInitialized = true;
  handlers.add(handleBridgeMessage);
  const subscribe = getHostExtension()?.services?.subscribe;
  if (subscribe) unsubscribeHost = subscribe((data) => messageListener({ data }));
  else window.addEventListener('message', messageListener);
  bridgeWindow[BRIDGE_CLEANUP_KEY] = cleanupBridge;
}

initializeBridge();

export function openPathWithResult(
  payload: FileReference & {
    sessionID?: string;
    directory?: string;
    kind?: 'auto' | 'file' | 'directory';
    exact?: boolean;
  }
): Promise<OpenPathResult> {
  const requestId = ++openPathRequestId;
  return new Promise((resolve, reject) => {
    // File resolution may wait for the user to choose an ambiguous reference.
    const timer = setTimeout(() => {
      pendingOpenPaths.delete(requestId);
      reject(new Error('Timed out opening file'));
    }, 300_000);
    pendingOpenPaths.set(requestId, { resolve, reject, timer });
    if (!postMessage({ type: 'vscode/open', payload: { ...payload, requestId } })) {
      clearTimeout(timer);
      pendingOpenPaths.delete(requestId);
      reject(new Error('Extension bridge unavailable'));
    }
  });
}

export function apiCall<T = unknown>(
  method: string,
  path: string,
  body?: UnknownRecord[string],
  options?: ApiCallOptions
): Promise<T> {
  return sendApiCall(method, path, body, {
    timeoutMs: options?.timeoutMs ?? defaultTimeoutForRequest(method, path),
    signal: options?.signal,
    retries: options?.retries ?? 1,
    permissionAutomationLease: options?.permissionAutomationLease,
    permissionAutomationSessionID: options?.permissionAutomationSessionID,
    queuedMessageDispatch: options?.queuedMessageDispatch,
    interruptedRecovery: options?.interruptedRecovery,
    reportSlow: options?.reportSlow,
  });
}

function sendApiCall<T>(
  method: string,
  path: string,
  body: UnknownRecord[string],
  options: ApiCallOptions & { timeoutMs: number; retries: number }
): Promise<T> {
  if (disposed) return Promise.reject(new Error('Bridge cleaned up'));
  const id = ++reqId;
  const cancelKey = crypto.randomUUID();
  const startedAt = Date.now();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let sent = false;
    let cancelSent = false;
    const cancelHostRequest = () => {
      if (!sent || cancelSent) return;
      cancelSent = true;
      postMessage({ type: 'api/cancel', payload: { id, cancelKey } });
    };
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      const entry = pending.get(id);
      if (entry) {
        clearTimeout(entry.timer);
        clearTimeout(entry.slowTimer);
        entry.cleanupAbort?.();
        pending.delete(id);
      }
      if (slowApiRequests.delete(id)) notifySlowApiRequestsChanged();
      callback();
    };

    const timer = setTimeout(() => {
      cancelHostRequest();
      finish(() => reject(new Error(`API call timed out: ${method} ${path}`)));
    }, options.timeoutMs);
    const slowTimer = setTimeout(() => {
      if (!pending.has(id) || options.reportSlow === false) return;
      slowApiRequests.set(id, {
        id,
        method: method.toUpperCase(),
        path: sanitizeDiagnosticPath(path),
        startedAt,
      });
      notifySlowApiRequestsChanged();
    }, SLOW_API_REQUEST_THRESHOLD_MS);

    let cleanupAbort: (() => void) | undefined;
    pending.set(id, {
      // SAFETY: The surrounding shape or discriminator check establishes the T contract used below.
      resolve: (value) => finish(() => resolve(value as T)),
      reject: (error) => finish(() => reject(error)),
      timer,
      slowTimer,
      cleanupAbort,
      cancelHostRequest,
    });

    if (options.signal) {
      const abort = () => {
        cancelHostRequest();
        finish(() => {
          reject(
            options.signal?.reason instanceof Error
              ? options.signal.reason
              : new Error('API call aborted')
          );
        });
      };

      if (options.signal.aborted) {
        abort();
        return;
      }

      options.signal.addEventListener('abort', abort, { once: true });
      cleanupAbort = () => options.signal?.removeEventListener('abort', abort);
      pending.get(id)!.cleanupAbort = cleanupAbort;
    }

    const payload: Extract<WebviewMessage, { type: 'api/request' }>['payload'] = {
      id,
      cancelKey,
      method,
      path,
      body,
    };
    if (options.permissionAutomationLease !== undefined) {
      payload.permissionAutomationLease = options.permissionAutomationLease;
    }
    if (options.permissionAutomationSessionID !== undefined) {
      payload.permissionAutomationSessionID = options.permissionAutomationSessionID;
    }
    if (options.queuedMessageDispatch) {
      payload.queuedMessageDispatch = options.queuedMessageDispatch;
    }
    if (options.interruptedRecovery) payload.interruptedRecovery = true;
    const sendResult = sendToExtension({
      type: 'api/request',
      payload,
    });
    sent = sendResult.sent;
    const sendError = sendResult.error;

    if (sent) return;

    finish(() => {
      if (options.retries > 0 && !options.signal?.aborted) {
        const retry: PendingRetry = {
          timer: 0,
          reject: (error: Error) => reject(error),
        };
        retry.timer = window.setTimeout(() => {
          pendingRetries.delete(retry);
          if (disposed) {
            reject(new Error('Bridge cleaned up'));
            return;
          }
          void sendApiCall<T>(method, path, body, {
            ...options,
            retries: options.retries - 1,
          }).then(resolve, reject);
        }, API_CALL_RETRY_DELAY_MS);
        pendingRetries.add(retry);
        return;
      }
      // sendError may cross the webview host realm boundary (e.g. a
      // DataCloneError from structured clone), where instanceof Error fails;
      // any thrown value is a send failure, not a missing transport.
      reject(
        sendError !== undefined
          ? new Error(
              `Extension transport failed: ${method} ${path}: ${describeSendError(sendError)}`
            )
          : new Error(`Extension transport unavailable: ${method} ${path}`)
      );
    });
  });
}

function describeSendError<T>(value: T): string {
  if (value && isObject(value) && 'message' in value) {
    // SAFETY: The surrounding shape or discriminator check establishes the owner type contract used below.
    const message = (value as { message: unknown }).message;
    if (isString(message) && message) return message;
  }
  return String(value);
}

function sanitizeDiagnosticPath(path: string): string {
  return parsePathname(path);
}

function parsePathname(path: string): string {
  try {
    return new URL(path, 'http://varro.local').pathname;
  } catch {
    return path.split(/[?#]/)[0] || '/';
  }
}

function notifySlowApiRequestsChanged() {
  const requests = [...slowApiRequests.values()];
  for (const handler of slowApiRequestHandlers) handler(requests);
}

function defaultTimeoutForRequest(method: string, path: string) {
  const pathname = parsePathname(path);
  if (method.toUpperCase() === 'POST' && /^\/mcp\/[^/]+\/auth\/authenticate$/.test(pathname)) {
    return API_CALL_MCP_AUTH_TIMEOUT_MS;
  }
  return /\/prompt_async$|\/summarize$/.test(pathname)
    ? API_CALL_LONG_TIMEOUT_MS
    : API_CALL_TIMEOUT_MS;
}
