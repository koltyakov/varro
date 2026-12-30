/* oxlint-disable anti-slop/no-module-mocking -- Keep the expected failures out of the test output. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { summarizeBackgroundCommand } from '../shared/background-process';
import type { OpenCodeServer } from './server';

const mocks = vi.hoisted(() => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('./logger', () => ({ logger: mocks.logger }));

import { redactCommand, ShellTitleService } from './shell-title-service';

const GENERATE = '/api/experimental/generate/text';

function createService(options: { apiVersion?: 1 | 2; enabled?: boolean; text?: string } = {}) {
  const request = vi.fn<OpenCodeServer['request']>(async (_method, path) => {
    if (path === '/config') return { small_model: 'test/small' };
    if (path === '/openapi.json') return { paths: { [GENERATE]: { post: {} } } };
    if (path === GENERATE) return { data: { text: options.text ?? '{"title":"Running tests."}' } };
    throw new Error(`Unexpected request ${path}`);
  });
  const service = new ShellTitleService(
    { request, apiVersion: options.apiVersion ?? 2 },
    () => options.enabled ?? true
  );
  return { service, request };
}

describe('ShellTitleService', () => {
  beforeEach(() => vi.clearAllMocks());

  it('asks the small model once and cleans up the title', async () => {
    const { service, request } = createService();
    await expect(
      service.generate({ command: 'npm test', sessionID: 'ses_one' }, '/repo')
    ).resolves.toEqual({ title: 'Running tests' });
    const calls = request.mock.calls.filter(([, path]) => path === GENERATE);
    expect(calls).toHaveLength(1);
    expect(calls[0]![2]).toMatchObject({
      model: { providerID: 'test', id: 'small' },
      prompt: expect.stringContaining('{"command":"npm test"}'),
    });
    expect(calls[0]![3]).toMatchObject({ directory: '/repo' });
  });

  describe('one title per command', () => {
    // Every generation answers differently, as a real model may.
    function createCounting() {
      const { service, request } = createService();
      const answer = request.getMockImplementation()!;
      let count = 0;
      request.mockImplementation(async (method, path, ...rest) =>
        path === GENERATE
          ? { data: { text: `{"title":"Title ${++count}"}` } }
          : answer(method, path, ...rest)
      );
      return {
        ask: async (command: string) =>
          (await service.generate({ command, sessionID: 'ses_one' })).title,
        generated: () => count,
      };
    }
    const long = `node -e "${'step(); '.repeat(200)}"`;
    const summary = summarizeBackgroundCommand(long);

    it('shares one generation between views that ask at the same time or later', async () => {
      const { ask, generated } = createCounting();
      expect(await Promise.all([ask('npm test'), ask('npm  test')])).toEqual([
        'Title 1',
        'Title 1',
      ]);
      expect(await ask('npm test')).toBe('Title 1');
      expect(await ask('npm test -- parser')).toBe('Title 2');
      expect(generated()).toBe(2);
    });

    it.each([
      ['tool row', [long, summary, long]],
      ['background row', [summary, long, summary, long]],
    ])('names a long command once when the %s asks first', async (_name, commands) => {
      const { ask, generated } = createCounting();
      expect(new Set(await Promise.all(commands.map(ask)))).toEqual(new Set(['Title 1']));
      expect(generated()).toBe(1);
    });
  });

  it('asks again after a failure', async () => {
    const { service, request } = createService();
    const input = { command: 'npm test', sessionID: 'ses_one' };
    const answer = request.getMockImplementation()!;
    request.mockRejectedValue(new Error('500 provider failed'));
    await expect(service.generate(input)).resolves.toEqual({ title: null });
    request.mockImplementation(answer);
    await expect(service.generate(input)).resolves.toEqual({ title: 'Running tests' });
  });

  it.each([{ enabled: false }, { apiVersion: 1 as const }])(
    'contacts nothing with %o',
    async (options) => {
      const { service, request } = createService(options);
      await expect(
        service.generate({ command: 'npm test', sessionID: 'ses_one' })
      ).resolves.toEqual({ title: null });
      expect(request).not.toHaveBeenCalled();
    }
  );

  it.each(['not json', '{"title":""}', `{"title":"${'long '.repeat(30)}"}`])(
    'returns no title for unusable output %s',
    async (text) => {
      const { service } = createService({ text });
      await expect(
        service.generate({ command: 'npm test', sessionID: 'ses_one' })
      ).resolves.toEqual({ title: null });
    }
  );

  it('returns no title when the model fails, and keeps the command out of the log', async () => {
    const { service, request } = createService();
    request.mockRejectedValue(new Error('500 provider failed'));
    await expect(
      service.generate({ command: 'deploy private-host', sessionID: 'ses_one' })
    ).resolves.toEqual({ title: null });
    expect(mocks.logger.warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(mocks.logger.warn.mock.calls)).not.toContain('private-host');
  });

  it.each([
    'curl -H "Authorization: Bearer hunter2secret" https://api.test',
    'curl -u admin:hunter2secret https://api.test',
    'curl "https://api.test/items?key=hunter2secret"',
    'tool login --token hunter2secret',
    "tool login --db-password 'hunter2secret'",
    'GITHUB_TOKEN=hunter2secret npm publish',
    'export AWS_SECRET_ACCESS_KEY=hunter2secret && deploy',
    'echo ghp_hunter2secret0123456789',
  ])('hides the credential in %s', (command) => {
    expect(redactCommand(command)).not.toContain('hunter2secret');
  });

  it('leaves ordinary commands unchanged', () => {
    const command = 'cd src && npm run test -- src/token.test.ts --user=me | head -20';
    expect(redactCommand(command)).toBe(command);
  });
});
