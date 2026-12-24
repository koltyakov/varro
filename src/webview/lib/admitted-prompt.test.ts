import { flush } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageEntry } from '../types';
import { promptWasAdmitted } from './admitted-prompt';
import { client } from './client';
import { setState } from './state';

function page(ids: string[], nextCursor?: string) {
  const entries = ids.map((id): MessageEntry => ({
    info: {
      id,
      sessionID: 'session-1',
      role: 'user',
      time: { created: 1 },
      agent: 'build',
      model: { providerID: 'openai', modelID: 'gpt-4o' },
    },
    parts: [],
  }));
  return Object.assign(entries, { nextCursor });
}

describe('promptWasAdmitted', () => {
  const messages = vi.spyOn(client.session, 'messages');

  beforeEach(() => {
    messages.mockReset();
  });

  afterEach(() => {
    setState(storePath('messages', []));
    flush();
  });

  it('finds a prompt already shown in the chat without a request', async () => {
    setState(storePath('messages', page(['prompt'])));
    flush();
    await expect(promptWasAdmitted('session-1', 'prompt')).resolves.toBe(true);
    expect(messages).not.toHaveBeenCalled();
  });

  it('reads older pages until it finds the prompt', async () => {
    messages.mockResolvedValueOnce(page(['new'], 'older')).mockResolvedValueOnce(page(['prompt']));
    await expect(promptWasAdmitted('session-1', 'prompt', 'reply')).resolves.toBe(true);
    expect(messages.mock.calls.map(([, options]) => options?.before)).toEqual([undefined, 'older']);
  });

  it('stops at a message that precedes the prompt', async () => {
    messages.mockResolvedValue(page(['reply', 'new'], 'older'));
    await expect(promptWasAdmitted('session-1', 'prompt', 'reply')).resolves.toBe(false);
    expect(messages).toHaveBeenCalledOnce();
  });

  it('reads the whole history when no earlier message is known', async () => {
    messages.mockResolvedValueOnce(page(['b'], 'older')).mockResolvedValueOnce(page(['a']));
    await expect(promptWasAdmitted('session-1', 'prompt')).resolves.toBe(false);
    expect(messages).toHaveBeenCalledTimes(2);
  });

  it('fails instead of reporting a missing prompt when history cannot be read', async () => {
    messages.mockRejectedValueOnce(new Error('Still offline'));
    await expect(promptWasAdmitted('session-1', 'prompt')).rejects.toThrow('Still offline');
    messages.mockResolvedValue(page(['new'], 'same'));
    await expect(promptWasAdmitted('session-1', 'prompt')).rejects.toThrow('did not advance');
  });
});
