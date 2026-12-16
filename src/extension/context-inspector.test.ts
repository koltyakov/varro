import { describe, expect, it, vi } from 'vitest';
import { contextSnapshot } from '../shared/context-inspector';
import {
  callbackPart,
  createProxy,
  expectApiResponse,
  makePayload,
} from './rest-proxy.test-support';
import { promptIndex } from './context-inspector';
import { OpenCodeV2Adapter } from './opencode/v2/adapter';
import { isAllowedApiRequest } from './webview-host/api-policy';

const usage = {
  sessionID: 'ses_one',
  throughSeq: 17,
  estimatedTotal: 90,
  window: { measured: 110, limit: 200, compactionTrigger: 170, reserve: 30 },
  buckets: [
    { id: 'chat', tokens: 30, count: 1, items: [{ label: 'private user snippet', tokens: 30 }] },
    { id: 'files', tokens: 60, count: 1, items: [{ label: 'src/main.ts', tokens: 60 }] },
  ],
  prompt: { system: [{ text: 'private instructions' }] },
};

describe('context inspection', () => {
  it('loads bounded metadata through the authorized proxy, keeping estimates independent', async () => {
    const wire = vi.fn(async () => ({ data: usage }));
    const adapter = new OpenCodeV2Adapter(wire);
    const openContextInspector = vi.fn();
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion: 2, request: adapter.request.bind(adapter) }),
      openContextInspector,
    });
    try {
      await proxy.handleRequest(makePayload(1, 'GET', '/session/ses_one/context-usage'));
      const data = contextSnapshot(usage, 'ses_one');
      expectApiResponse(callbacks, { id: 1, data });
      expect(data.measured).toBe(110);
      expect(data.estimatedTotal).toBe(90);
      expect(data.buckets[0]?.label).toBe('Files');
      expect(JSON.stringify(data)).not.toContain('private');
      expect(wire).toHaveBeenCalledWith(
        'GET',
        '/api/experimental/session/ses_one/context/usage?topItems=8&includeText=false',
        undefined,
        expect.objectContaining({ maxResponseBytes: 2097152 })
      );
      await proxy.handleRequest(makePayload(2, 'POST', '/session/ses_one/context-inspector'));
      expect(openContextInspector).toHaveBeenCalledWith('ses_one', '/repo');
      expect(wire).toHaveBeenCalledTimes(1);
    } finally {
      proxy.dispose();
    }
  });
  it('does not expose raw reads, tickets or text flags through the chat API', () => {
    expect(isAllowedApiRequest('GET', '/session/ses_one/context-usage')).toBe(true);
    expect(isAllowedApiRequest('GET', '/session/ses_one/context-usage?includeText=true')).toBe(
      false
    );
    expect(isAllowedApiRequest('GET', '/session/ses_one/context-raw?includePrompt=true')).toBe(
      false
    );
    expect(isAllowedApiRequest('POST', '/api/experimental/client-mcp/token?name=vscode')).toBe(
      false
    );
    expect(() => contextSnapshot(usage, 'ses_two')).toThrow();
    expect(
      contextSnapshot({ ...usage, window: { measured: 0, limit: 0 } }, 'ses_one').measured
    ).toBe(0);
  });
  it('accepts newer chat events while keeping previews pinned to the displayed instruction', () => {
    const row = { index: 0, slot: 'system', wire: 'system[2]', title: 'Project rules', tokens: 1 };
    const raw = {
      sessionID: 'ses_one',
      throughSeq: 19,
      parts: [row],
    };
    const list = promptIndex(raw, usage.sessionID, usage.throughSeq);
    expect(list.throughSeq).toBe(19);
    expect(list.parts[0]?.text).toBeUndefined();
    const reveal = { index: 0, key: list.previews.get(0)! };
    const updated = { ...raw, throughSeq: 22, parts: [{ ...row, text: 'new prompt' }] };
    expect(promptIndex(updated, usage.sessionID, list.throughSeq, reveal).parts[0]?.text).toBe(
      'new prompt'
    );
    const moved = { ...updated, parts: [{ ...row, title: 'Other rules', text: 'other prompt' }] };
    expect(() => promptIndex(moved, usage.sessionID, list.throughSeq, reveal)).toThrow(
      'Prompt changed'
    );
    expect(() => promptIndex(raw, 'ses_two', usage.throughSeq)).toThrow();
  });
  it('rejects stale prompt order and limits previews to the requested instruction or tool', () => {
    const raw = {
      sessionID: 'ses_one',
      throughSeq: 17,
      parts: [
        { index: 0, slot: 'system', tokens: 1, text: 'visible'.repeat(2000) + '\n  last line\n' },
        { index: 1, slot: 'tools', tokens: 2, text: 'private tools' },
        {
          index: 2,
          slot: 'messages',
          role: 'user',
          tokens: 3,
          title: 'private snippet',
          text: 'private body',
        },
      ],
    };
    expect(() => promptIndex(raw, 'ses_one', 18)).toThrow('Context changed');
    const list = promptIndex(raw, 'ses_one', 17);
    expect(JSON.stringify(list)).not.toMatch(/private|visible/);
    const key = list.previews.get(0)!;
    const selected = promptIndex(raw, 'ses_one', 17, { index: 0, key });
    expect(selected.parts[0]?.text).toBe(raw.parts[0]?.text);
    expect(JSON.stringify(selected)).not.toContain('private');
    expect(list.previews.has(2)).toBe(false);
    expect(() => promptIndex(raw, 'ses_one', 17, { index: 2, key })).toThrow('Prompt changed');
  });
});
