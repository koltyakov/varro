/* oxlint-disable anti-slop/no-module-mocking -- Keep the expected failures out of the test output. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readPermissionRules } from '../shared/permission-rules';
import { asRecord } from '../shared/type-utils';
import type { OpenCodeServer } from './server';

const mocks = vi.hoisted(() => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('./logger', () => ({ logger: mocks.logger }));

import { DictationPolishService } from './dictation-polish-service';
import { HiddenSessionManager } from './hidden-session-manager';

const WORDS = { text: 'um fix the the parser', before: 'Hi. ', after: '' };
const INPUT = { ...WORDS, chatModel: { providerID: 'test', modelID: 'chat' } };
type HelperMessage = { info: { error: { data: { message: string } } } };
type Answers = Record<string, () => object | boolean>;

function createService(apiVersion: 1 | 2, answers: Answers) {
  const request = vi.fn<OpenCodeServer['request']>(async (method, path) => {
    const answer = answers[`${method} ${path}`];
    if (!answer) throw new Error(`Unexpected request ${method} ${path}`);
    return answer();
  });
  const hidden = new HiddenSessionManager();
  const service = new DictationPolishService({ request, apiVersion }, hidden, () =>
    Promise.resolve()
  );
  const calls = () => request.mock.calls.map(([method, path]) => `${method} ${path}`);
  return { service, hidden, request, calls };
}

const config = {
  'GET /config': () => ({ small_model: 'test/small' }),
  'GET /config/providers': () => ({ providers: [] }),
} satisfies Answers;
const v2 = (text: string) => ({
  ...config,
  'GET /openapi.json': () => ({
    paths: { '/api/experimental/generate/text': { post: {} } },
  }),
  'POST /api/experimental/generate/text': () => ({ data: { text } }),
});

describe('DictationPolishService', () => {
  beforeEach(() => vi.clearAllMocks());

  it('uses the small model without creating a session on v2', async () => {
    const { service, request, calls } = createService(2, v2('{"text":" Fix the parser. "}'));
    await expect(service.polish(INPUT, '/repo')).resolves.toEqual({ text: 'Fix the parser.' });
    expect(calls()).not.toContain('POST /session');
    expect(request).toHaveBeenLastCalledWith(
      'POST',
      '/api/experimental/generate/text',
      {
        // The prompt holds the words only, not the chat's model.
        prompt: expect.toSatisfy((prompt: string) => prompt.endsWith(`\n${JSON.stringify(WORDS)}`)),
        model: { providerID: 'test', id: 'small', variant: undefined },
      },
      expect.objectContaining({ directory: '/repo' })
    );
  });

  it.each([
    ['claude-agent/opus', {}, 'claude-agent/haiku'],
    ['openai/gpt-6-sol', {}, 'openai/gpt-6-luna'],
    ['claude-agent/opus', { small_model: 'test/small' }, 'test/small'],
    [null, {}, 'openai/gpt-6-luna'],
  ])('polishes for a chat on %s with config %o using %s', async (chat, settings, expected) => {
    const { service, request } = createService(2, {
      ...v2('{"text":"Fix the parser."}'),
      'GET /config': () => settings,
      'GET /config/providers': () => ({
        providers: [
          {
            id: 'openai',
            models: {
              'gpt-6-luna-healthcare': { release_date: '2026-12-11' },
              'gpt-6-luna': {},
              'gpt-6-sol': {},
            },
          },
          { id: 'claude-agent', models: { haiku: {}, opus: {} } },
        ],
      }),
    });
    const [providerID = '', modelID = ''] = chat?.split('/') ?? [];
    await service.polish({ ...WORDS, chatModel: chat ? { providerID, modelID } : null });
    const [expectedProvider, id] = expected.split('/');
    expect(request).toHaveBeenLastCalledWith(
      'POST',
      '/api/experimental/generate/text',
      expect.objectContaining({ model: { providerID: expectedProvider, id } }),
      expect.anything()
    );
  });

  it.each([
    ['no JSON', 'Fix the parser.'],
    ['empty text', '{"text":" "}'],
    ['an answer to the prompt', JSON.stringify({ text: 'Here is the parser. '.repeat(40) })],
  ])('rejects %s and keeps the dictated words out of the log', async (_name, output) => {
    const { service } = createService(2, v2(output));
    await expect(service.polish(INPUT)).rejects.toThrow('no usable text');
    expect(JSON.stringify(mocks.logger.warn.mock.calls)).not.toContain('parser');
  });

  it('uses a hidden session without tools on v1 and deletes it', async () => {
    const { service, hidden, request, calls } = createService(1, {
      ...config,
      'POST /session': () => ({ id: 'helper' }),
      'POST /session/helper/message': () => ({
        info: {},
        parts: [{ type: 'text', text: '{"text":"Fix the parser."}' }],
      }),
      'DELETE /session/helper': () => true,
    });
    await expect(service.polish(INPUT, '/repo')).resolves.toEqual({ text: 'Fix the parser.' });
    expect(request).toHaveBeenCalledWith(
      'POST',
      '/session',
      expect.objectContaining({ metadata: { varroInternal: 'dictation-polish' } }),
      { directory: '/repo' }
    );
    const session = asRecord(request.mock.calls.find(([, path]) => path === '/session')?.[2]);
    const rules = readPermissionRules(session?.permission);
    expect(rules).toContainEqual({ permission: '*', pattern: '*', action: 'deny' });
    // The only exception returns the answer.
    expect(rules.filter((rule) => rule.action !== 'deny')).toEqual([
      { permission: 'StructuredOutput', pattern: '*', action: 'allow' },
    ]);
    expect(calls().at(-1)).toBe('DELETE /session/helper');
    expect(hidden.isHidden('helper')).toBe(true);
  });

  it('stops and deletes the hidden session when the user cancels', async () => {
    const controller = new AbortController();
    let respond: ((value: HelperMessage) => void) | undefined;
    const { service, calls } = createService(1, {
      ...config,
      'POST /session': () => ({ id: 'helper' }),
      'POST /session/helper/message': () =>
        new Promise<HelperMessage>((resolve) => {
          respond = resolve;
        }),
      'POST /session/helper/abort': () => {
        respond?.({ info: { error: { data: { message: 'Aborted' } } } });
        return true;
      },
      'DELETE /session/helper': () => true,
    });
    const result = service.polish(INPUT, undefined, controller.signal);
    await vi.waitFor(() => expect(respond).toBeDefined());
    controller.abort(new Error('Cancelled'));
    await expect(result).rejects.toThrow('Cancelled');
    await vi.waitFor(() =>
      expect(calls().slice(-2)).toEqual(['POST /session/helper/abort', 'DELETE /session/helper'])
    );
    expect(mocks.logger.warn).not.toHaveBeenCalled();
  });
});
