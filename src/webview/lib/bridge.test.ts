import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SlowApiRequest } from './bridge';
import { fixture } from '../test-fixtures';

type TestRuntimeValue =
  | string
  | number
  | boolean
  | bigint
  | symbol
  | null
  | undefined
  | TestRuntimeObject
  | readonly TestRuntimeValue[];
interface TestRuntimeObject {
  readonly [key: string]: TestRuntimeValue;
  readonly type?: string;
  readonly id?: string | number;
  readonly message?: string;
}
interface TestRuntimeRecord {
  [key: string]: TestRuntimeValue;
}

declare global {
  interface Window {
    __sendToExtension?: (message: TestRuntimeValue) => void;
  }
}

const BRIDGE_CLEANUP_KEY = '__cleanupVarroBridge';
// SAFETY: The fixture provides the unknown fields read by this statement.
const bridgeWindow = fixture<TestRuntimeRecord>(window);

let cleanup: (() => void) | null = null;

async function loadBridge() {
  const bridge = await import('./bridge');
  cleanup = bridge.cleanupBridge;
  return bridge;
}

beforeEach(() => {
  vi.resetModules();
  cleanup = null;
  delete window.__sendToExtension;
  delete bridgeWindow[BRIDGE_CLEANUP_KEY];
});

afterEach(() => {
  cleanup?.();
  cleanup = null;
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete window.__sendToExtension;
  delete bridgeWindow[BRIDGE_CLEANUP_KEY];
});

describe('bridge', () => {
  it('waits for a file picker decision and accepts cancellation after thirty seconds', async () => {
    const bridge = await loadBridge();
    vi.useFakeTimers();
    const send = vi.fn();
    window.__sendToExtension = send;
    const settled = vi.fn();
    const request = bridge
      .openPathWithResult({
        path: 'models/file.py',
        line: 710,
        endLine: 744,
        sessionID: 'nested-session',
        directory: '/repo/packages/app',
      })
      .then(settled, settled);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(settled).not.toHaveBeenCalled();
    const requestId = send.mock.lastCall![0].payload.requestId;
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'vscode/open-result', payload: { requestId, status: 'cancelled' } },
      })
    );
    await request;
    expect(settled).toHaveBeenCalledExactlyOnceWith('cancelled');
  });

  it('exposes startup cleanup until the bridge is disposed', async () => {
    const bridge = await loadBridge();

    expect(bridgeWindow[BRIDGE_CLEANUP_KEY]).toBe(bridge.cleanupBridge);
    bridge.cleanupBridge();

    expect(bridgeWindow[BRIDGE_CLEANUP_KEY]).toBeUndefined();
  });

  it('disposes the previous bridge when the bundle is evaluated again', async () => {
    const firstBridge = await loadBridge();
    const firstHandler = vi.fn();
    firstBridge.onMessage(firstHandler);

    vi.resetModules();
    const secondBridge = await loadBridge();
    const secondHandler = vi.fn();
    secondBridge.onMessage(secondHandler);
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'command/focus-input' } }));

    expect(firstHandler).not.toHaveBeenCalled();
    expect(secondHandler).toHaveBeenCalledOnce();
  });

  it('can be initialized again after cleanup', async () => {
    const bridge = await loadBridge();
    const oldHandler = vi.fn();
    const newHandler = vi.fn();
    const send = vi.fn();
    window.__sendToExtension = send;
    bridge.onMessage(oldHandler);

    bridge.cleanupBridge();
    bridge.initializeBridge();
    bridge.onMessage(newHandler);
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'command/focus-input' } }));

    expect(oldHandler).not.toHaveBeenCalled();
    expect(newHandler).toHaveBeenCalledOnce();
    expect(bridgeWindow[BRIDGE_CLEANUP_KEY]).toBe(bridge.cleanupBridge);

    const request = bridge.apiCall('GET', '/session');
    // SAFETY: apiCall always posts an api/request payload with a numeric request ID.
    const message = send.mock.calls[0]?.[0] as { payload: { id: number } };
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'api/response', payload: { id: message.payload.id, data: { ok: true } } },
      })
    );
    await expect(request).resolves.toEqual({ ok: true });
  });

  it('subscribes and unsubscribes message handlers', async () => {
    const bridge = await loadBridge();
    const handler = vi.fn();
    const stop = bridge.onMessage(handler);
    const firstMessage = { type: 'command/focus-input' };

    window.dispatchEvent(new MessageEvent('message', { data: firstMessage }));
    stop();
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'command/abort' } }));

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(firstMessage);
  });

  it('sends API request bodies without cloning and resolves matching responses', async () => {
    const bridge = await loadBridge();
    const send = vi.fn();
    const body = { nested: { value: 1 } };

    window.__sendToExtension = send;
    const request = bridge.apiCall<{ ok: boolean }>('POST', '/session', body);
    // SAFETY: The fixture provides the complete domain shape read by this statement.
    const message = send.mock.calls[0]?.[0] as {
      payload: { id: number; cancelKey: string; body?: { nested: { value: number } } };
    };
    body.nested.value = 2;

    expect(message).toEqual({
      type: 'api/request',
      payload: {
        id: 1,
        cancelKey: expect.any(String),
        method: 'POST',
        path: '/session',
        body: { nested: { value: 2 } },
      },
    });

    window.dispatchEvent(
      new MessageEvent('message', {
        data: {
          type: 'api/response',
          payload: { id: message.payload.id, data: { ok: true } },
        },
      })
    );

    await expect(request).resolves.toEqual({ ok: true });
    expect(message.payload.body).toBe(body);
  });

  it('sends permission automation ownership as request metadata', async () => {
    const bridge = await loadBridge();
    const send = vi.fn();
    window.__sendToExtension = send;

    const request = bridge.apiCall(
      'POST',
      '/permission/permission-1/reply',
      { reply: 'once' },
      {
        permissionAutomationLease: 4,
        permissionAutomationSessionID: 'session-1',
      }
    );
    // SAFETY: apiCall always posts an api/request payload with a numeric request ID.
    const message = send.mock.calls[0]?.[0] as { payload: { id: number } };

    expect(message).toMatchObject({
      type: 'api/request',
      payload: {
        permissionAutomationLease: 4,
        permissionAutomationSessionID: 'session-1',
        body: { reply: 'once' },
      },
    });

    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'api/response', payload: { id: message.payload.id, data: true } },
      })
    );
    await expect(request).resolves.toBe(true);
  });

  it('sends interrupted recovery as host-only request metadata', async () => {
    const bridge = await loadBridge();
    const send = vi.fn();
    window.__sendToExtension = send;

    const request = bridge.apiCall(
      'POST',
      '/session/session-1/prompt_async',
      { messageID: 'msg_recovery', parts: [] },
      { interruptedRecovery: true }
    );
    // SAFETY: apiCall always posts an api/request payload with a numeric request ID.
    const message = send.mock.calls[0]?.[0] as { payload: { id: number } };

    expect(message).toMatchObject({
      type: 'api/request',
      payload: {
        interruptedRecovery: true,
        body: { messageID: 'msg_recovery', parts: [] },
      },
    });

    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'api/response', payload: { id: message.payload.id } },
      })
    );
    await expect(request).resolves.toBeUndefined();
  });

  it('reports sanitized requests that remain pending for 15 seconds', async () => {
    vi.useFakeTimers();
    const bridge = await loadBridge();
    const snapshots: Array<readonly SlowApiRequest[]> = [];
    window.__sendToExtension = vi.fn();
    bridge.onSlowApiRequestsChange((requests) => snapshots.push(requests));

    const request = bridge.apiCall('GET', '/session/session-1?token=secret');
    vi.advanceTimersByTime(14_999);
    expect(snapshots.at(-1)).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(snapshots.at(-1)).toMatchObject([{ id: 1, method: 'GET', path: '/session/session-1' }]);

    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'api/response', payload: { id: 1, data: true } },
      })
    );
    await expect(request).resolves.toBe(true);
    expect(snapshots.at(-1)).toEqual([]);
  });

  it('leaves requests that report their own progress out of the slow-request warning', async () => {
    vi.useFakeTimers();
    const bridge = await loadBridge();
    const handler = vi.fn();
    window.__sendToExtension = vi.fn();
    bridge.onSlowApiRequestsChange(handler);

    const cancelled = [
      bridge.apiCall('POST', '/session/one/side-question', {}, { reportSlow: false }),
      bridge.apiCall('GET', '/session/two'),
    ].map((request) => expect(request).rejects.toThrow('Bridge cleaned up'));
    vi.advanceTimersByTime(15_000);

    expect(handler.mock.calls.at(-1)?.[0]).toMatchObject([{ path: '/session/two' }]);
    bridge.cleanupBridge();
    await Promise.all(cancelled);
  });

  it('keeps slow request state until every slow request settles', async () => {
    vi.useFakeTimers();
    const bridge = await loadBridge();
    const handler = vi.fn();
    window.__sendToExtension = vi.fn();
    bridge.onSlowApiRequestsChange(handler);

    const first = bridge.apiCall('GET', '/session/one');
    const second = bridge.apiCall('GET', '/session/two');
    vi.advanceTimersByTime(15_000);
    expect(handler.mock.calls.at(-1)?.[0]).toHaveLength(2);

    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'api/response', payload: { id: 1, data: true } },
      })
    );
    await first;
    expect(handler.mock.calls.at(-1)?.[0]).toHaveLength(1);

    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'api/response', payload: { id: 2, data: true } },
      })
    );
    await second;
    expect(handler.mock.calls.at(-1)?.[0]).toEqual([]);
  });

  it('rejects API requests when the extension returns an error', async () => {
    const bridge = await loadBridge();
    const send = vi.fn();

    window.__sendToExtension = send;
    const request = bridge.apiCall('DELETE', '/session/1');
    const rejection = expect(request).rejects.toThrow('permission denied');
    // SAFETY: The fixture provides the [{ payload: { id: number } }] | undefined fields read by this statement.
    const firstCall = send.mock.calls[0] as [{ payload: { id: number } }] | undefined;
    if (!firstCall) throw new Error('Expected bridge request to be sent');
    const id = firstCall[0].payload.id;

    window.dispatchEvent(
      new MessageEvent('message', {
        data: {
          type: 'api/response',
          payload: { id, error: 'permission denied' },
        },
      })
    );

    await rejection;
  });

  it('rejects pending API requests when the bridge is cleaned up', async () => {
    const bridge = await loadBridge();
    window.__sendToExtension = vi.fn();

    const request = bridge.apiCall('GET', '/session');
    const rejection = expect(request).rejects.toThrow('Bridge cleaned up');
    bridge.cleanupBridge();

    await rejection;
  });

  it.each([
    { method: 'POST', path: '/slow?next=/prompt_async', timeoutMs: 35_000 },
    {
      method: 'POST',
      path: '/session/1/prompt_async?directory=%2Frepo',
      timeoutMs: 40_000,
    },
    { method: 'POST', path: '/session/1/summarize?directory=%2Frepo', timeoutMs: 40_000 },
    {
      method: 'POST',
      path: '/mcp/browser%20server/auth/authenticate?directory=%2Frepo',
      timeoutMs: 315_000,
    },
    {
      method: 'GET',
      path: '/mcp/browser%20server/auth/authenticate?directory=%2Frepo',
      timeoutMs: 35_000,
    },
  ])('uses the endpoint timeout for $method $path', async ({ method, path, timeoutMs }) => {
    vi.useFakeTimers();
    const bridge = await loadBridge();
    window.__sendToExtension = vi.fn();

    const request = bridge.apiCall(method, path);
    const rejection = expect(request).rejects.toThrow(`API call timed out: ${method} ${path}`);
    let settled = false;
    void request.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );

    await vi.advanceTimersByTimeAsync(timeoutMs - 1);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await rejection;
  });

  it('fails fast when the extension transport is unavailable', async () => {
    vi.useFakeTimers();
    const transportLookup = vi.fn(() => undefined);
    Object.defineProperty(window, '__sendToExtension', {
      configurable: true,
      get: transportLookup,
    });
    const bridge = await loadBridge();

    const rejection = expect(bridge.apiCall('GET', '/session')).rejects.toThrow(
      'Extension transport unavailable: GET /session'
    );
    // One lookup on the first send, then exactly one retry after the 150 ms startup delay.
    await vi.advanceTimersByTimeAsync(149);
    expect(transportLookup).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(transportLookup).toHaveBeenCalledTimes(2);
    await rejection;
  });

  it('retries once when transport is unavailable during startup', async () => {
    vi.useFakeTimers();
    const bridge = await loadBridge();
    const send = vi.fn();

    const request = bridge.apiCall<{ ok: boolean }>('GET', '/session');
    await Promise.resolve();

    window.__sendToExtension = send;
    await vi.advanceTimersByTimeAsync(150);

    // SAFETY: The fixture provides the { payload: { id: number } } | undefined fields read by this statement.
    const id = (send.mock.calls[0]?.[0] as { payload: { id: number } } | undefined)?.payload.id;
    if (!id) throw new Error('Expected retried request id');

    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'api/response', payload: { id, data: { ok: true } } },
      })
    );

    await expect(request).resolves.toEqual({ ok: true });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending transport retry during cleanup', async () => {
    vi.useFakeTimers();
    const bridge = await loadBridge();
    const request = bridge.apiCall('GET', '/session');
    const rejection = expect(request).rejects.toThrow('Bridge cleaned up');

    bridge.cleanupBridge();
    window.__sendToExtension = vi.fn();
    await vi.advanceTimersByTimeAsync(150);

    await rejection;
    expect(window.__sendToExtension).not.toHaveBeenCalled();
  });

  it('sends reactive prompt data through a structured-clone transport', async () => {
    const bridge = await loadBridge();
    const { createStore } = await import('solid-js');
    const [state] = createStore({
      model: { providerID: 'openai', modelID: 'gpt-5.6-luna' },
      parts: [{ type: 'text', text: 'A prompt from reactive session state' }],
    });
    expect(() => structuredClone(state.model)).toThrow();
    const send = vi.fn((message: TestRuntimeValue) => {
      const cloned = structuredClone(message);
      const request = fixture<{ payload: { id: number } }>(cloned);
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'api/response', payload: { id: request.payload.id, data: null } },
        })
      );
    });
    window.__sendToExtension = send;

    await expect(
      bridge.apiCall(
        'POST',
        '/session/session-1/prompt_async',
        {
          model: state.model,
          parts: state.parts,
        },
        { retries: 0 }
      )
    ).resolves.toBeNull();
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: 'api/request',
        payload: expect.objectContaining({
          body: {
            model: { providerID: 'openai', modelID: 'gpt-5.6-luna' },
            parts: [{ type: 'text', text: 'A prompt from reactive session state' }],
          },
        }),
      })
    );
  });

  it('rejects synchronous extension sender failures without leaving a pending request', async () => {
    const bridge = await loadBridge();
    window.__sendToExtension = vi.fn(() => {
      throw new Error('sender failed');
    });

    await expect(bridge.apiCall('GET', '/session', undefined, { retries: 0 })).rejects.toThrow(
      'Extension transport failed: GET /session: sender failed'
    );

    bridge.cleanupBridge();
  });

  it('reports sender failures that throw values failing instanceof Error', async () => {
    const bridge = await loadBridge();
    window.__sendToExtension = vi.fn(() => {
      // Cross-realm DOMExceptions (e.g. DataCloneError from structured clone
      // in the webview host) fail instanceof Error checks; they must still be
      // reported as send failures, not as a missing transport.
      throw { name: 'DataCloneError', message: '#<Object> could not be cloned.' };
    });

    await expect(bridge.apiCall('GET', '/session', undefined, { retries: 0 })).rejects.toThrow(
      'Extension transport failed: GET /session: #<Object> could not be cloned.'
    );

    bridge.cleanupBridge();
  });

  it('converts direct sender failures into unavailable delivery', async () => {
    const bridge = await loadBridge();
    window.__sendToExtension = vi.fn(() => {
      throw new Error('Webview is disposed');
    });

    // oxlint-disable-next-line require-post-message-target-origin -- This is Varro's typed extension bridge, not Window.postMessage.
    expect(bridge.postMessage({ type: 'ready' })).toBe(false);
  });

  it('finishes cleanup when cancellation hits a disposed sender', async () => {
    const bridge = await loadBridge();
    window.__sendToExtension = vi
      .fn()
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        throw new Error('Webview is disposed');
      });
    const request = bridge.apiCall('GET', '/session');
    const rejection = expect(request).rejects.toThrow('Bridge cleaned up');

    expect(() => bridge.cleanupBridge()).not.toThrow();

    await rejection;
    expect(bridgeWindow[BRIDGE_CLEANUP_KEY]).toBeUndefined();
  });

  it('does not create API requests after cleanup', async () => {
    const bridge = await loadBridge();
    window.__sendToExtension = vi.fn();
    bridge.cleanupBridge();

    await expect(bridge.apiCall('GET', '/session')).rejects.toThrow('Bridge cleaned up');
    expect(window.__sendToExtension).not.toHaveBeenCalled();
  });

  it('aborts in-flight API requests', async () => {
    const bridge = await loadBridge();
    const send = vi.fn();
    window.__sendToExtension = send;
    const controller = new AbortController();

    const request = bridge.apiCall('GET', '/session', undefined, { signal: controller.signal });
    // SAFETY: The fixture provides the { payload: { id: number; cancelKey: string }; } fields read by this statement.
    const sentRequest = send.mock.calls[0]?.[0] as {
      payload: { id: number; cancelKey: string };
    };
    controller.abort(new Error('request cancelled'));

    await expect(request).rejects.toThrow('request cancelled');
    expect(send).toHaveBeenLastCalledWith({
      type: 'api/cancel',
      payload: {
        id: sentRequest.payload.id,
        cancelKey: sentRequest.payload.cancelKey,
      },
    });
  });

  it('rejects immediately when the signal is already aborted', async () => {
    const bridge = await loadBridge();
    window.__sendToExtension = vi.fn();
    const controller = new AbortController();
    controller.abort(new Error('already cancelled'));

    await expect(
      bridge.apiCall('GET', '/session', undefined, { signal: controller.signal })
    ).rejects.toThrow('already cancelled');

    expect(window.__sendToExtension).not.toHaveBeenCalled();
    bridge.cleanupBridge();
  });
});
