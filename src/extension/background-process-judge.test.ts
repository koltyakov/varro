import { describe, expect, it, vi } from 'vitest';
import type { ShellInfo } from '@opencode/client';
import { BackgroundProcessJudge } from './background-process-judge';
import * as extensionConfig from './extension-config';
import { configurePromptTrace } from './prompt-trace';

const shell: ShellInfo = {
  id: 'sh_server',
  status: 'running',
  command: 'python3 tools/serve.py 18765',
  cwd: '/repo',
  shell: '/bin/zsh',
  file: '/output',
  metadata: { sessionID: 'ses_one' },
  time: { started: 1 },
};
const specification = { paths: { '/api/experimental/generate': { post: {} } } };

describe('background process model judgment', () => {
  it('traces the owning conversation and shell request', async () => {
    const trace = vi.spyOn(extensionConfig, 'readPromptTrace').mockReturnValue(true);
    configurePromptTrace(extensionConfig.readPromptTrace);
    const request = vi.fn(async (_method: string, path: string) => {
      if (path === '/api/session/ses_one')
        return { data: { model: { providerID: 'test', id: 'small' } } };
      if (path === '/session/ses_one') return { id: 'ses_one' };
      if (path === '/openapi.json') return specification;
      return { data: { text: '{"blocking":false}' } };
    });
    try {
      expect(
        await new BackgroundProcessJudge(request).classify(
          shell,
          '/repo',
          new AbortController().signal
        )
      ).toEqual({ service: true });
      expect(request).toHaveBeenLastCalledWith(
        'POST',
        '/api/experimental/generate',
        expect.objectContaining({
          prompt: expect.stringMatching(
            /^VARRO_TRACE_V1 \{"purpose":"background-process-judge","sessionID":"ses_one","rootSessionID":"ses_one","requestID":"sh_server"\}\n/
          ),
        }),
        expect.any(Object)
      );
    } finally {
      trace.mockRestore();
      configurePromptTrace(() => false);
    }
  });

  it.each([true, false])(
    'uses the owning model and a tool-free request for blocking=%s',
    async (blocking) => {
      const request = vi.fn(async (_method: string, path: string) =>
        path.startsWith('/api/session/')
          ? {
              data: {
                model: { providerID: 'openai', id: 'current-model', variant: 'low' },
                title: 'Preview server',
              },
            }
          : path === '/openapi.json'
            ? specification
            : { data: { text: JSON.stringify({ blocking }) } }
      );
      const judge = new BackgroundProcessJudge(request);
      expect(await judge.classify(shell, '/repo', new AbortController().signal)).toEqual({
        service: !blocking,
      });
      expect(request).toHaveBeenLastCalledWith(
        'POST',
        '/api/experimental/generate',
        {
          model: { providerID: 'openai', id: 'current-model', variant: 'low' },
          prompt: expect.stringContaining(shell.command),
        },
        { directory: '/repo', signal: expect.any(AbortSignal) }
      );
      expect(request.mock.calls.map(([method, path]) => [method, path])).toEqual([
        ['GET', '/api/session/ses_one'],
        ['GET', '/openapi.json'],
        ['POST', '/api/experimental/generate'],
      ]);
    }
  );

  it('does not generate without an identified session model', async () => {
    const request = vi.fn(async () => ({ data: {} }));
    expect(
      await new BackgroundProcessJudge(request).classify(
        shell,
        '/repo',
        new AbortController().signal
      )
    ).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    '{}',
    '{"blocking":"false"}',
    '',
    '{"blocking":false',
    'Here is the verdict: {"blocking":false}',
    '```json\n{"blocking":false}\n```',
    'null',
    'false',
    '[{"blocking":false}]',
  ])('leaves invalid verdict %s undecided', async (text) => {
    const request = vi.fn(async (_method: string, path: string) =>
      path.startsWith('/api/session/')
        ? { data: { model: { providerID: 'openai', id: 'current-model' } } }
        : path === '/openapi.json'
          ? specification
          : { data: { text } }
    );
    expect(
      await new BackgroundProcessJudge(request).classify(
        shell,
        '/repo',
        new AbortController().signal
      )
    ).toBeNull();
  });

  describe('stuck detection', () => {
    const evidence = {
      quietSeconds: 600,
      quietCpuMs: 20,
      outputBytes: 42,
      outputTail: 'typecheck=0\n',
      processTree: [
        { pid: 10, ppid: 1, state: 'S', ageMs: 900_000, cpuMs: 30, command: 'make test' },
        { pid: 11, ppid: 10, state: 'S', ageMs: 600_000, cpuMs: 0, command: 'gofmt' },
      ],
    };
    const judgeWith = (text: string) => {
      const request = vi.fn(async (_method: string, path: string) =>
        path.startsWith('/api/session/')
          ? { data: { model: { providerID: 'openai', id: 'current-model' } } }
          : path === '/openapi.json'
            ? specification
            : { data: { text } }
      );
      return { request, judge: new BackgroundProcessJudge(request) };
    };

    it('flags a blocking process with a cleaned reason and sends the quiet evidence', async () => {
      const { request, judge } = judgeWith(
        JSON.stringify({
          blocking: true,
          stuck: true,
          reason: ` gofmt\u0000 waits on stdin\n${'x'.repeat(400)}`,
        })
      );
      const verdict = await judge.classify(shell, '/repo', new AbortController().signal, evidence);
      expect(verdict?.service).toBe(false);
      expect(verdict?.stuck).toMatch(/^gofmt waits on stdin x+$/);
      expect(verdict?.stuck).toHaveLength(240);
      for (const fragment of [
        '"stuck":true|false',
        '"quietSeconds":600',
        '"outputTail":"typecheck=0\\n"',
        '"ageSeconds":600,"cpuSeconds":0,"command":"gofmt"',
        'linters, formatters',
      ])
        expect(request).toHaveBeenLastCalledWith(
          'POST',
          '/api/experimental/generate',
          expect.objectContaining({ prompt: expect.stringContaining(fragment) }),
          expect.any(Object)
        );
    });

    it.each([
      ['no quiet evidence', { blocking: true, stuck: true, reason: 'hung' }, false],
      ['a service verdict', { blocking: false, stuck: true, reason: 'hung' }, true],
      ['a missing reason', { blocking: true, stuck: true }, true],
      ['a blank reason', { blocking: true, stuck: true, reason: ' \n ' }, true],
      ['a non-boolean stuck value', { blocking: true, stuck: 'true', reason: 'hung' }, true],
      ['an intentional wait', { blocking: true, stuck: false, reason: 'sleep 600' }, true],
    ])('does not flag %s', async (_name, response, withEvidence) => {
      const { judge } = judgeWith(JSON.stringify(response));
      const verdict = await judge.classify(
        shell,
        '/repo',
        new AbortController().signal,
        withEvidence ? evidence : undefined
      );
      expect(verdict).toEqual({ service: !response.blocking });
    });

    it('asks only for lifetime without evidence', async () => {
      const { request, judge } = judgeWith('{"blocking":true}');
      await judge.classify(shell, '/repo', new AbortController().signal);
      for (const fragment of ['stuck', 'outputTail'])
        expect(request).toHaveBeenLastCalledWith(
          'POST',
          '/api/experimental/generate',
          expect.objectContaining({ prompt: expect.not.stringContaining(fragment) }),
          expect.any(Object)
        );
    });
  });

  describe('auto-approve model reuse', () => {
    const generate = (sessionModel?: { providerID: string; id: string; variant?: string }) =>
      vi.fn(async (_method: string, path: string) =>
        path.startsWith('/api/session/')
          ? { data: { model: sessionModel } }
          : path === '/openapi.json'
            ? specification
            : { data: { text: '{"blocking":true}' } }
      );

    it('generates with the resolved reviewer model and offers the owning model as fallback', async () => {
      const request = generate({ providerID: 'openai', id: 'current-model', variant: 'high' });
      const resolve = vi.fn(async () => ({ providerID: 'openai', modelID: 'reviewer' }));
      expect(
        await new BackgroundProcessJudge(request, resolve).classify(
          shell,
          '/repo',
          new AbortController().signal
        )
      ).toEqual({ service: false });
      expect(resolve).toHaveBeenCalledWith(
        { providerID: 'openai', modelID: 'current-model', variant: 'high' },
        '/repo'
      );
      expect(request).toHaveBeenLastCalledWith(
        'POST',
        '/api/experimental/generate',
        expect.objectContaining({ model: { providerID: 'openai', id: 'reviewer' } }),
        expect.any(Object)
      );
    });

    it('uses a configured reviewer even without an owning session model', async () => {
      const request = generate(undefined);
      const resolve = vi.fn(async () => ({ providerID: 'openai', modelID: 'reviewer' }));
      await new BackgroundProcessJudge(request, resolve).classify(
        shell,
        '/repo',
        new AbortController().signal
      );
      expect(resolve).toHaveBeenCalledWith(null, '/repo');
      expect(request).toHaveBeenLastCalledWith(
        'POST',
        '/api/experimental/generate',
        expect.objectContaining({ model: { providerID: 'openai', id: 'reviewer' } }),
        expect.any(Object)
      );
    });

    it('falls back to the owning model when reviewer resolution fails', async () => {
      const request = generate({ providerID: 'openai', id: 'current-model' });
      const resolve = vi.fn(async () => {
        throw new Error('config unavailable');
      });
      await new BackgroundProcessJudge(request, resolve).classify(
        shell,
        '/repo',
        new AbortController().signal
      );
      expect(request).toHaveBeenLastCalledWith(
        'POST',
        '/api/experimental/generate',
        expect.objectContaining({ model: { providerID: 'openai', id: 'current-model' } }),
        expect.any(Object)
      );
    });
  });

  it('does not start generation after cancellation', async () => {
    const controller = new AbortController();
    const request = vi.fn(async () => {
      controller.abort();
      return { data: { model: { providerID: 'openai', id: 'current-model' } } };
    });
    await expect(
      new BackgroundProcessJudge(request).classify(shell, '/repo', controller.signal)
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });
});
