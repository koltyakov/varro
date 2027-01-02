/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- These proxy tests deliberately exercise malformed HTTP payloads and partial VS Code and service boundaries. */
import {
  deferred,
  settle,
  serverWith,
  callbackPart,
  createCallbacks,
  createProxy,
  expectApiResponse,
  makePayload,
  requestsTo,
  useFakeClock,
} from '../rest-proxy.test-support';
import { describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve as resolvePath } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createStepFilesBudget } from '../session-step-files';
import type { RestProxyCallbacks } from './types';
import { OpenCodeResponseTooLargeError, type OpenCodeRequestOptions } from '../open-code-transport';

import type { SessionStepFiles } from '../../shared/protocol';
import { STEP_FILES_TOOL } from '../../shared/tool-normalization';
import { readLocalSessionSummary as readLocalSummary } from '../local-session-summary';
describe('step files', () => {
  const path = '/varro/session/root/step-files';
  const stepRecord = (id: string, files: string[]) => ({
    id,
    ranShell: false,
    steps: [{ startedAt: 1, completedAt: 9, files }],
  });

  it('combines local records for the chat and its subagents without reading the API', async () => {
    const request = vi.fn<RestProxyCallbacks['server']['request']>(async () => []);
    const { proxy, callbacks } = createProxy({
      readLocalSessionStepRecords: vi.fn(async () => [
        stepRecord('root', ['/repo/a.ts']),
        stepRecord('child', ['/repo/a.ts', '/repo/b.ts']),
      ]),
      server: serverWith(request),
    });

    await proxy.handleRequest(makePayload(1, 'GET', path));

    expect(request).not.toHaveBeenCalled();
    expectApiResponse(callbacks, {
      id: 1,
      data: { applies: true, files: [{ path: '/repo/a.ts' }, { path: '/repo/b.ts' }] },
    });
  });

  it('does not treat a hidden helper session as a subagent', async () => {
    const { proxy, callbacks } = createProxy({
      readLocalSessionStepRecords: vi.fn(async () => [
        stepRecord('root', ['/repo/manual.ts']),
        stepRecord('helper', ['/repo/manual.ts']),
      ]),
    });
    vi.mocked(callbacks.hiddenSessions.isHidden).mockImplementation((id) => id === 'helper');

    await proxy.handleRequest(makePayload(1, 'GET', path));

    expectApiResponse(callbacks, { id: 1, data: { applies: false, files: [] } });
  });

  function createApiTree(
    children: Record<string, object[]>,
    read: (id: string, options: OpenCodeRequestOptions) => unknown
  ) {
    return vi.fn(
      async (
        _method: string,
        target: string,
        _body?: unknown,
        options?: OpenCodeRequestOptions
      ) => {
        const [, , id, action] = target.split('/');
        if (action?.startsWith('children')) return { data: children[id!] ?? [] };
        if (!action) return { id, time: { created: 1 } };
        return read(id!, options ?? {});
      }
    );
  }

  it.each([1, 2] as const)('reads the v%s session tree from the API as a fallback', async (api) => {
    // Subagents are listed by parent, whatever folder they run in.
    const request = createApiTree(
      {
        root: [{ id: 'child', parentID: 'root', directory: '/repo/sub' }, { id: 'helper' }],
        child: [{ id: 'grandchild', parentID: 'child', directory: '/elsewhere' }],
        helper: [{ id: 'nested-helper' }],
      },
      (id) =>
        api === 2
          ? stepRecord(id, [`/repo/${id}.ts`])
          : {
              data: [
                {
                  info: { id: 'msg_1', role: 'assistant', time: { created: 1, completed: 9 } },
                  parts: [{ type: 'patch', files: [`/repo/${id}.ts`] }],
                },
              ],
            }
    );
    const { proxy, callbacks } = createProxy({
      readLocalSessionStepRecords: vi.fn(async () => null),
      server: callbackPart('server', { apiVersion: api, request }),
    });
    vi.mocked(callbacks.hiddenSessions.isHidden).mockImplementation((id) => id === 'helper');

    await proxy.handleRequest(makePayload(1, 'GET', path));

    expectApiResponse(callbacks, {
      id: 1,
      data: {
        applies: true,
        files: [
          // The panel uses these to check that the chat's own edits are the whole change.
          { path: '/repo/root.ts', ownSteps: [1] },
          { path: '/repo/child.ts' },
          { path: '/repo/grandchild.ts' },
        ],
      },
    });
  });

  it('shares one read budget between all sessions and returns what fits', async () => {
    const children = Array.from({ length: 12 }, (_, index) => ({ id: `child-${index}` }));
    let allowed = createStepFilesBudget().bytes;
    const request = createApiTree({ root: children }, (id, { stepFilesBudget: budget }) => {
      // The root uses half; every child uses all that its reader has left.
      const bytes = id === 'root' ? budget!.bytes / 2 : budget!.bytes;
      budget!.bytes -= bytes;
      allowed -= bytes;
      return stepRecord(id, [`/repo/${id}.ts`]);
    });
    const { proxy, callbacks } = createProxy({
      readLocalSessionStepRecords: vi.fn(async () => null),
      server: callbackPart('server', { apiVersion: 2, request }),
    });

    await proxy.handleRequest(makePayload(1, 'GET', path));

    const reads = request.mock.calls.filter(([, target]) => target.endsWith('/step-files'));
    expect(reads).toHaveLength(5);
    expect(allowed).toBeGreaterThanOrEqual(0);
    expectApiResponse(callbacks, {
      id: 1,
      data: {
        applies: true,
        files: ['root', 'child-0', 'child-1', 'child-2', 'child-3'].map((id) => ({
          path: `/repo/${id}.ts`,
        })),
        truncated: true,
      },
    });
  });

  it('reports an oversized v1 history as unknown instead of edit-only', async () => {
    const request = createApiTree({}, () => {
      throw new OpenCodeResponseTooLargeError(1);
    });
    const { proxy, callbacks } = createProxy({
      readLocalSessionStepRecords: vi.fn(async () => null),
      server: callbackPart('server', { apiVersion: 1, request }),
    });

    await proxy.handleRequest(makePayload(1, 'GET', path));

    expectApiResponse(callbacks, { id: 1, data: { applies: true, files: [], truncated: true } });
  });

  it.each([
    [true, undefined],
    [false, [{ from: 1, through: 2, directory: '/repo' }]],
  ])('when attach-only is %s, reports covered ranges %j', async (isAttachOnly, ranges) => {
    const tree = 'a'.repeat(40);
    const request = createApiTree({}, (id) => ({
      id,
      ranShell: true,
      steps: [
        {
          location: { projectID: 'project', directory: '/repo', checkout: '/repo' },
          startedAt: 1,
          completedAt: 2,
          start: tree,
          end: tree,
          files: [],
        },
      ],
    }));
    const { proxy, callbacks } = createProxy({
      readLocalSessionStepRecords: vi.fn(async () => null),
      server: callbackPart('server', { apiVersion: 2, isAttachOnly, request }),
    });

    await proxy.handleRequest(makePayload(1, 'GET', path));

    const response = vi.mocked(callbacks.postApiResponse).mock.calls[0]![1] as {
      data: SessionStepFiles;
    };
    expect(response.data.applies).toBe(true);
    expect(response.data.covered?.ranges).toEqual(ranges);
  });

  it.each([
    ['the history of the root', 'step-files'],
    ['the list of its subagents', 'children'],
  ])('answers before the panel gives up when %s hangs', async (_name, hanging) => {
    vi.useFakeTimers();
    // Node's timeout signal does not use the fake clock.
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((delay) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error('timeout')), delay);
      return controller.signal;
    });
    try {
      const request = vi.fn((_method: string, target: string) =>
        target.includes(`/${hanging}`)
          ? new Promise(() => {})
          : Promise.resolve(
              target.includes('/children')
                ? { data: [] }
                : stepRecord(target.split('/')[2]!, [`/repo/${target.split('/')[2]}.ts`])
            )
      );
      const { proxy, callbacks } = createProxy({
        readLocalSessionStepRecords: vi.fn(async () => null),
        server: callbackPart('server', { apiVersion: 2, request }),
      });

      const handled = proxy.handleRequest(makePayload(1, 'GET', path));
      await vi.advanceTimersByTimeAsync(15_000);
      await handled;

      expectApiResponse(callbacks, { id: 1, data: { applies: true, files: [], truncated: true } });
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it('rejects hidden and out-of-workspace sessions before reading records', async () => {
    const readLocalSessionStepRecords = vi.fn(async () => null);
    const { proxy, callbacks } = createProxy({ readLocalSessionStepRecords });
    vi.mocked(callbacks.hiddenSessions.isHidden).mockReturnValueOnce(true);
    await proxy.handleRequest(makePayload(1, 'GET', path));

    vi.mocked(callbacks.sessionState.isSessionInWorkspace).mockReturnValue(false);
    vi.mocked(callbacks.server.request).mockResolvedValue({ id: 'root', directory: '/other' });
    await proxy.handleRequest(makePayload(2, 'GET', path));

    for (const id of [1, 2]) {
      expectApiResponse(callbacks, {
        id,
        error: '404 Session not found',
      });
    }
    expect(readLocalSessionStepRecords).not.toHaveBeenCalled();
  });
});
describe('follow-up usage', () => {
  const summary = { supported: true, complete: true, intervals: [], pendingPromptIDs: ['p'] };

  it('reads the native summary for a session in the workspace', async () => {
    const request = vi.fn(async () => summary);
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion: 2, request }),
    });

    await proxy.handleRequest(makePayload(1, 'GET', '/varro/session/ses_child/followup-usage'));

    expect(callbacks.sessionState.isSessionInWorkspace).toHaveBeenCalledWith('ses_child', '/repo');
    expect(request).toHaveBeenCalledWith('GET', '/session/ses_child/followup-usage', undefined, {
      directory: '/repo',
      maxResponseBytes: 8 * 1024 * 1024,
      signal: expect.any(AbortSignal),
    });
    expectApiResponse(callbacks, { id: 1, data: summary });
  });

  it('authorizes hidden and out-of-workspace sessions before reading history', async () => {
    const request = vi.fn<RestProxyCallbacks['server']['request']>(async () => summary);
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion: 2, request }),
    });
    vi.mocked(callbacks.hiddenSessions.isHidden).mockReturnValueOnce(true);

    await proxy.handleRequest(makePayload(1, 'GET', '/varro/session/ses_hidden/followup-usage'));

    expectApiResponse(callbacks, { id: 1, error: '404 Session not found' });

    vi.mocked(callbacks.sessionState.isSessionInWorkspace).mockReturnValue(false);
    request.mockImplementation(async () => ({ id: 'ses_other', directory: '/other' }));
    await proxy.handleRequest(makePayload(2, 'GET', '/varro/session/ses_other/followup-usage'));

    expectApiResponse(callbacks, { id: 2, error: '404 Session not found' });
    expect(request.mock.calls.some(([, path]) => String(path).endsWith('/followup-usage'))).toBe(
      false
    );
  });

  it('reads in an explicitly requested open workspace directory', async () => {
    const request = vi.fn(async () => summary);
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion: 2, request }),
    });

    await proxy.handleRequest(
      makePayload(1, 'GET', '/varro/session/ses_child/followup-usage?directory=%2Fother')
    );

    expect(callbacks.sessionState.isSessionInWorkspace).toHaveBeenCalledWith('ses_child', '/other');
    expect(request).toHaveBeenCalledWith('GET', '/session/ses_child/followup-usage', undefined, {
      directory: '/other',
      maxResponseBytes: 8 * 1024 * 1024,
      signal: expect.any(AbortSignal),
    });
  });

  it('reports unsupported usage on API V1 without reading history', async () => {
    const { proxy, callbacks } = createProxy();

    await proxy.handleRequest(makePayload(1, 'GET', '/varro/session/ses_child/followup-usage'));

    expect(callbacks.server.request).not.toHaveBeenCalled();
    expectApiResponse(callbacks, {
      id: 1,
      data: { supported: false, complete: false, intervals: [], pendingPromptIDs: [] },
    });
  });
});
describe('RestProxy session-details', () => {
  it('returns only aggregate session edit and token data to the webview', async () => {
    const serverRequest = vi.fn((_method: string, path: string) => {
      if (path === '/session?limit=1000000') {
        return Promise.resolve([
          { id: 'session-1', directory: '/repo' },
          {
            id: 'child-1',
            parentID: 'session-1',
            directory: '/repo',
            tokens: {
              input: 400,
              output: 100,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
          },
          { id: 'grandchild-1', parentID: 'child-1', directory: '/repo' },
        ]);
      }
      if (path === '/session/grandchild-1/message') {
        return Promise.resolve([{ info: { role: 'assistant', tokens: { total: 200 } } }]);
      }
      return Promise.resolve(
        path.endsWith('/diff')
          ? [
              {
                file: 'src/a.ts',
                additions: 4,
                deletions: 1,
                before: 'FULL_BEFORE_TEXT',
                after: 'FULL_AFTER_TEXT',
                patch: 'FULL_PATCH_TEXT',
              },
              {
                file: 'src/b.ts',
                additions: 2,
                deletions: 3,
                before: 'OTHER_BEFORE_TEXT',
                after: 'OTHER_AFTER_TEXT',
              },
            ]
          : [
              { info: { role: 'user', time: { created: 1_000 } }, parts: [] },
              {
                info: {
                  role: 'assistant',
                  time: { created: 2_000, completed: 5_000 },
                  tokens: {
                    total: 1_000,
                    input: 900,
                    output: 200,
                    reasoning: 100,
                    cache: { read: 50, write: 25 },
                  },
                },
                parts: [{ type: 'text', text: 'FULL_ASSISTANT_TEXT' }],
              },
              {
                info: { role: 'user', time: { created: 6_000 } },
                parts: [],
              },
              {
                info: {
                  role: 'assistant',
                  time: { created: 7_000, completed: 12_000 },
                  tokens: {
                    input: 2_000,
                    output: 300,
                    reasoning: 50,
                    cache: { read: 100, write: 25 },
                  },
                },
                parts: [],
              },
              {
                info: {
                  role: 'assistant',
                  mode: 'subagent',
                  time: { created: 7_500, completed: 20_000 },
                },
                parts: [],
              },
              {
                info: { role: 'user', time: { created: 13_000 }, tokens: { total: 99_999 } },
                parts: [],
              },
              {
                info: {
                  role: 'assistant',
                  providerID: 'openai',
                  modelID: 'gpt-5.6-sol',
                  variant: 'high',
                  time: { created: 14_000 },
                  tokens: {},
                },
                parts: [],
              },
            ]
      );
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(82, 'GET', '/varro/session/session-1/diff-summary'));

    const childOptions = {
      directory: '/repo',
      maxResponseBytes: 16 * 1024 * 1024,
      maxProjectedResponseBytes: 16 * 1024 * 1024,
      stripSummaryDiffs: true,
      stripToolAttachments: true,
    };
    expect(serverRequest.mock.calls).toEqual([
      ['GET', '/session/session-1/diff', undefined, { directory: '/repo' }],
      [
        'GET',
        '/session/session-1/message',
        undefined,
        {
          ...childOptions,
          maxResponseBytes: 256 * 1024 * 1024,
        },
      ],
      ['GET', '/session?limit=1000000', undefined, { directory: '/repo' }],
      ['GET', '/session/child-1/message', undefined, childOptions],
      ['GET', '/session/grandchild-1/message', undefined, childOptions],
    ]);
    expectApiResponse(callbacks, {
      id: 82,
      data: {
        files: 2,
        additions: 6,
        deletions: 4,
        tokens: 4_025,
        model: { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'high' },
        tokenBreakdown: {
          session: {
            total: 3_475,
            input: 2_900,
            output: 500,
            reasoning: 150,
            cacheRead: 150,
            cacheWrite: 50,
          },
          subagents: {
            total: 700,
            input: 400,
            output: 100,
            reasoning: 0,
            cacheRead: 0,
            cacheWrite: 0,
          },
          subagentCount: 2,
        },
        nestedContextBreakdown: [
          { key: 'assistant', tokens: 10, percent: 0.3 },
          { key: 'other', tokens: 3_990, percent: 99.8 },
        ],
        durationMs: 10_000,
        activeStartedAt: 13_000,
      },
    });
    const response = (callbacks.postApiResponse as ReturnType<typeof vi.fn>).mock.calls[0]?.[1];
    expect(JSON.stringify(response)).not.toContain('FULL_');
    expect(JSON.stringify(response)).not.toContain('OTHER_');
  });

  it.each([1, 2] as const)(
    'uses the local database summary without any v%s API requests',
    async (apiVersion) => {
      const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async () => []);
      const readLocalSessionSummary = vi.fn(async () => ({
        contextCharacters: { system: 40, user: 40, assistant: 40, tool: 40 },
        messages: [
          { info: { role: 'user', time: { created: 1_000 } }, parts: [] },
          {
            info: {
              role: 'assistant',
              providerID: 'openai',
              modelID: 'gpt-5.6-sol',
              time: { created: 2_000, completed: 4_000 },
              tokens: {
                total: 130,
                input: 100,
                output: 20,
                reasoning: 0,
                cache: { read: 10, write: 0 },
              },
            },
            parts: [
              {
                type: 'tool',
                tool: 'apply_patch',
                state: {
                  status: 'completed',
                  input: {},
                  output: '',
                  metadata: {
                    files: [{ relativePath: 'src/a.ts', additions: 4, deletions: 1 }],
                  },
                },
              },
            ],
          },
        ],
        descendants: [
          {
            id: 'child-1',
            tokens: {
              input: 40,
              output: 5,
              reasoning: 0,
              cache: { read: 4, write: 0 },
            },
            messages: [],
          },
        ],
      }));
      const { proxy, callbacks } = createProxy({
        readLocalSessionSummary,
        server: callbackPart('server', { apiVersion, request: serverRequest }),
      });

      await proxy.handleRequest(makePayload(822, 'GET', '/varro/session/session-1/diff-summary'));

      expect(readLocalSessionSummary).toHaveBeenCalledWith('session-1');
      expect(serverRequest).not.toHaveBeenCalled();
      expectApiResponse(callbacks, {
        id: 822,
        data: expect.objectContaining({
          files: 1,
          additions: 4,
          deletions: 1,
          tokens: 165,
          model: { providerID: 'openai', modelID: 'gpt-5.6-sol' },
          durationMs: 3_000,
          activeStartedAt: null,
          tokenBreakdown: {
            session: {
              total: 130,
              input: 100,
              output: 20,
              reasoning: 0,
              cacheRead: 10,
              cacheWrite: 0,
            },
            subagents: {
              total: 49,
              input: 40,
              output: 5,
              reasoning: 0,
              cacheRead: 4,
              cacheWrite: 0,
            },
            subagentCount: 1,
          },
          nestedContextBreakdown: [
            { key: 'system', tokens: 10, percent: 10 },
            { key: 'user', tokens: 10, percent: 10 },
            { key: 'assistant', tokens: 10, percent: 10 },
            { key: 'tool', tokens: 10, percent: 10 },
            { key: 'other', tokens: 60, percent: 60 },
          ],
        }),
      });
    }
  );

  it.each(['stored', 'malformed', 'fork', 'revert'])(
    'uses the real local v2 reader for %s parts and falls back only when required',
    async (scenario) => {
      const parent = resolvePath('artifacts/ai-test-data');
      await mkdir(parent, { recursive: true });
      const directory = await mkdtemp(join(parent, 'local-summary-proxy-'));
      try {
        const databasePath = join(directory, 'opencode.db');
        const database = new DatabaseSync(databasePath);
        try {
          database.exec(`
            CREATE TABLE session_v2 (
              id TEXT PRIMARY KEY, parent_id TEXT, fork_session_id TEXT, revert TEXT,
              tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER,
              tokens_cache_read INTEGER, tokens_cache_write INTEGER
            );
            CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT);
            CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, data TEXT);
          `);
          database
            .prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
            .run(
              'session-1',
              null,
              scenario === 'fork' ? 'source' : null,
              scenario === 'revert' ? '{}' : null,
              10,
              3,
              0,
              0,
              0
            );
          database.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)').run(
            'reply',
            'session-1',
            'assistant',
            1,
            JSON.stringify({
              time: { created: 1_000, completed: 4_000 },
              tokens: { input: 10, output: 3 },
              content: [],
            })
          );
          database.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?)').run(
            'reply',
            'session-1',
            0,
            'tool',
            scenario === 'malformed'
              ? '{invalid'
              : JSON.stringify({
                  type: 'tool',
                  name: 'edit',
                  state: {
                    status: 'completed',
                    input: { filePath: 'src/probe.ts' },
                    metadata: { additions: 4, deletions: 1 },
                    content: [{ type: 'text', text: 'saved' }],
                  },
                })
          );
        } finally {
          database.close();
        }
        const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(
          async (_method, path) =>
            path.endsWith('/message')
              ? [
                  {
                    info: {
                      role: 'assistant',
                      time: { created: 1_000, completed: 4_000 },
                      tokens: { total: 500 },
                    },
                    parts: [],
                  },
                ]
              : []
        );
        const localReader = vi.fn((sessionID: string) =>
          readLocalSummary(sessionID, databasePath, 2)
        );
        const { proxy, callbacks } = createProxy({
          server: callbackPart('server', { apiVersion: 2, request: serverRequest }),
          readLocalSessionSummary: localReader,
        });

        await proxy.handleRequest(makePayload(829, 'GET', '/varro/session/session-1/diff-summary'));

        expect(localReader).toHaveBeenCalledExactlyOnceWith('session-1');
        if (scenario === 'stored') {
          expect(serverRequest).not.toHaveBeenCalled();
        } else {
          expect(serverRequest).toHaveBeenCalledTimes(4);
          expect(serverRequest).toHaveBeenCalledWith('GET', '/session/session-1/diff', undefined, {
            directory: '/repo',
          });
          expect(serverRequest).toHaveBeenCalledWith('GET', '/session/session-1', undefined, {
            directory: '/repo',
          });
        }
        expectApiResponse(callbacks, {
          id: 829,
          data: expect.objectContaining({
            files: scenario === 'stored' ? 1 : 0,
            additions: scenario === 'stored' ? 4 : 0,
            deletions: scenario === 'stored' ? 1 : 0,
            tokens: scenario === 'stored' ? 13 : 500,
            durationMs: 3_000,
          }),
        });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it('uses local v2 pause metadata without fetching the session header', async () => {
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async () => {
      throw new Error('API should not be used for a local summary');
    });
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion: 2, request: serverRequest }),
      readLocalSessionSummary: vi.fn(async () => ({
        metadata: { varro: { pauses: [{ messageId: 'paused', pausedAt: 11_000 }] } },
        messages: [
          { info: { id: 'prompt', role: 'user', time: { created: 1_000 } }, parts: [] },
          { info: { id: 'paused', role: 'assistant', time: { created: 2_000 } }, parts: [] },
        ],
        descendants: [],
      })),
    });
    await proxy.handleRequest(makePayload(827, 'GET', '/varro/session/session-1/diff-summary'));
    expect(serverRequest).not.toHaveBeenCalled();
    expectApiResponse(callbacks, {
      id: 827,
      data: expect.objectContaining({ durationMs: 10_000, activeStartedAt: null }),
    });
  });

  it.each(['local', 'API'])(
    'counts files edited by shell commands from %s history',
    async (source) => {
      const messages = [
        {
          info: { id: 'reply', role: 'assistant', time: { created: 1_000, completed: 4_000 } },
          parts: [
            {
              type: 'tool',
              tool: STEP_FILES_TOOL,
              state: {
                status: 'completed',
                metadata: {
                  stepFiles: {
                    matched: [{ path: '/repo/src/edited.ts' }],
                    others: [{ path: '/repo/src/other-chat.ts' }],
                    otherCount: 1,
                  },
                },
                time: { start: 4_000, end: 4_000 },
              },
            },
          ],
        },
      ];
      const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async (_method, path) =>
        path.endsWith('/message') ? messages : []
      );
      const { proxy, callbacks } = createProxy({
        server: callbackPart('server', { apiVersion: 2, request: serverRequest }),
        readLocalSessionSummary: vi.fn(async () =>
          source === 'local' ? { messages, descendants: [] } : null
        ),
      });
      await proxy.handleRequest(makePayload(831, 'GET', '/varro/session/session-1/diff-summary'));
      expectApiResponse(callbacks, {
        id: 831,
        data: expect.objectContaining({ files: 1, additions: 0, deletions: 0 }),
      });
    }
  );

  it('preserves v2 API pause metadata when SQLite is unavailable', async () => {
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async (_method, path) => {
      if (path === '/session/session-1')
        return { metadata: { varro: { pauses: [{ messageId: 'paused', pausedAt: 11_000 }] } } };
      if (path.endsWith('/message'))
        return [
          { info: { id: 'prompt', role: 'user', time: { created: 1_000 } }, parts: [] },
          { info: { id: 'paused', role: 'assistant', time: { created: 2_000 } }, parts: [] },
        ];
      return [];
    });
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { apiVersion: 2, request: serverRequest }),
      readLocalSessionSummary: vi.fn(async () => null),
    });
    await proxy.handleRequest(makePayload(828, 'GET', '/varro/session/session-1/diff-summary'));
    expect(serverRequest).toHaveBeenCalledWith('GET', '/session/session-1', undefined, {
      directory: '/repo',
    });
    expectApiResponse(callbacks, {
      id: 828,
      data: expect.objectContaining({ durationMs: 10_000, activeStartedAt: null }),
    });
  });

  it('falls back to API summaries when the local database read fails', async () => {
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async () => []);
    const readLocalSessionSummary = vi.fn(async () => {
      throw new Error('database unavailable');
    });
    const { proxy } = createProxy({
      readLocalSessionSummary,
      server: serverWith(serverRequest),
    });

    await proxy.handleRequest(makePayload(823, 'GET', '/varro/session/session-1/diff-summary'));

    expect(readLocalSessionSummary).toHaveBeenCalledWith('session-1');
    expect(serverRequest).toHaveBeenCalledWith('GET', '/session/session-1/diff', undefined, {
      directory: '/repo',
    });
  });

  it.each([null, { messages: [], descendants: [] }])(
    'falls back to API history when the local database has no messages: %j',
    async (local) => {
      const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async (_method, path) =>
        path.endsWith('/message')
          ? [
              {
                info: {
                  role: 'assistant',
                  time: { created: 1_000, completed: 4_000 },
                  tokens: { total: 500 },
                },
              },
            ]
          : []
      );
      const { proxy, callbacks } = createProxy({
        readLocalSessionSummary: vi.fn(async () => local),
        server: serverWith(serverRequest),
      });

      await proxy.handleRequest(makePayload(824, 'GET', '/varro/session/session-1/diff-summary'));

      expectApiResponse(callbacks, {
        id: 824,
        data: expect.objectContaining({ tokens: 500, durationMs: 3_000 }),
      });
    }
  );

  it('preserves API history statistics and tool edits when snapshot diffs fail', async () => {
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async (_method, path) => {
      if (path.endsWith('/diff')) throw new Error('500 missing snapshot object');
      if (path.endsWith('/message')) {
        return [
          { info: { role: 'user', time: { created: 1_000 } }, parts: [] },
          {
            info: {
              role: 'assistant',
              providerID: 'openai',
              modelID: 'gpt-6-astra',
              time: { created: 2_000, completed: 4_000 },
              tokens: { total: 500 },
            },
            parts: [
              {
                type: 'tool',
                tool: 'apply_patch',
                state: {
                  metadata: { files: [{ relativePath: 'src/a.ts', additions: 4, deletions: 1 }] },
                },
              },
            ],
          },
        ];
      }
      return [];
    });
    const { proxy, callbacks } = createProxy({
      readLocalSessionSummary: vi.fn(async () => null),
      server: serverWith(serverRequest),
    });

    await proxy.handleRequest(makePayload(825, 'GET', '/varro/session/session-1/diff-summary'));

    expectApiResponse(callbacks, {
      id: 825,
      data: expect.objectContaining({
        files: 1,
        additions: 4,
        deletions: 1,
        tokens: 500,
        durationMs: 3_000,
        model: { providerID: 'openai', modelID: 'gpt-6-astra' },
      }),
    });
  });

  it('excludes generated dependency files from the session diff summary', async () => {
    const serverRequest = vi.fn((_method: string, path: string) => {
      if (path === '/session?limit=1000000') {
        return Promise.resolve([{ id: 'session-1', directory: '/repo' }]);
      }
      if (path === '/session/session-1/diff') {
        return Promise.resolve([
          { file: 'node_modules/dep/index.js', additions: 40, deletions: 10 },
          { file: 'src/a.ts', additions: 4, deletions: 1 },
        ]);
      }
      return Promise.resolve([]);
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(88, 'GET', '/varro/session/session-1/diff-summary'));

    expectApiResponse(callbacks, {
      id: 88,
      data: expect.objectContaining({ files: 1, additions: 4, deletions: 1 }),
    });
  });

  it('summarizes large unique diff lists without quadratic file deduplication', async () => {
    const fileCount = 20_000;
    const diffs = Array.from({ length: fileCount }, (_, index) => ({
      file: `/repo/src/file-${index}.ts`,
      additions: 1,
      deletions: 0,
    }));
    diffs.push({ file: 'src/file-0.ts', additions: 1, deletions: 0 });
    const serverRequest = vi.fn((_method: string, path: string) => {
      if (path === '/session/session-1/diff') return Promise.resolve(diffs);
      if (path === '/session?limit=1000000') {
        return Promise.resolve([{ id: 'session-1', directory: '/repo' }]);
      }
      return Promise.resolve([]);
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(89, 'GET', '/varro/session/session-1/diff-summary'));

    expectApiResponse(callbacks, {
      id: 89,
      data: expect.objectContaining({
        files: fileCount,
        additions: fileCount + 1,
        deletions: 0,
      }),
    });
  });

  it('includes a descendant beyond OpenCode default session-list page in token totals', async () => {
    const fullSessionList = [
      { id: 'session-1', directory: '/repo' },
      ...Array.from({ length: 100 }, (_, index) => ({
        id: `unrelated-${index}`,
        directory: '/repo',
      })),
      {
        id: 'late-descendant',
        parentID: 'session-1',
        directory: '/repo',
        tokens: { total: 9 },
      },
    ];
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/session') return fullSessionList.slice(0, 100);
      if (path === '/session?limit=1000000') return fullSessionList;
      if (path === '/session/session-1/message') {
        return [{ info: { role: 'assistant', tokens: { total: 1 } } }];
      }
      return [];
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(821, 'GET', '/varro/session/session-1/diff-summary'));

    expect(serverRequest).toHaveBeenCalledWith('GET', '/session?limit=1000000', undefined, {
      directory: '/repo',
    });
    expectApiResponse(callbacks, {
      id: 821,
      data: expect.objectContaining({
        tokens: 10,
        tokenBreakdown: expect.objectContaining({
          subagents: expect.objectContaining({ total: 9 }),
          subagentCount: 1,
        }),
      }),
    });
  });

  it('falls back to message tool metadata when the session diff is empty', async () => {
    const serverRequest = vi.fn((_method: string, path: string) => {
      if (path === '/session?limit=1000000') return Promise.resolve([]);
      return Promise.resolve(
        path.endsWith('/diff')
          ? []
          : [
              {
                info: {
                  role: 'assistant',
                  time: { created: 1_000, completed: 4_000 },
                  tokens: { total: 500 },
                },
                parts: [
                  {
                    type: 'tool',
                    tool: 'apply_patch',
                    state: {
                      status: 'completed',
                      metadata: {
                        files: [
                          {
                            filePath: '/repo/src/a.ts',
                            relativePath: 'src/a.ts',
                            type: 'update',
                            additions: 4,
                            deletions: 1,
                          },
                          {
                            filePath: '/repo/src/b.ts',
                            relativePath: 'src/b.ts',
                            type: 'add',
                            additions: 2,
                            deletions: 0,
                          },
                        ],
                      },
                    },
                  },
                  { type: 'patch', files: ['/repo/src/a.ts', '/repo/src/b.ts'] },
                ],
              },
            ]
      );
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(83, 'GET', '/varro/session/session-1/diff-summary'));

    expectApiResponse(callbacks, {
      id: 83,
      data: {
        files: 2,
        additions: 6,
        deletions: 1,
        tokens: 500,
        tokenBreakdown: {
          session: {
            total: 500,
            input: 0,
            output: 0,
            reasoning: 0,
            cacheRead: 0,
            cacheWrite: 0,
          },
          subagents: {
            total: 0,
            input: 0,
            output: 0,
            reasoning: 0,
            cacheRead: 0,
            cacheWrite: 0,
          },
          subagentCount: 0,
        },
        durationMs: 3_000,
        activeStartedAt: null,
      },
    });
  });

  it('marks file totals unknown without rereading oversized message histories', async () => {
    let messageAttempts = 0;
    const serverRequest = vi.fn((_method: string, path: string) => {
      if (path === '/session?limit=1000000' || path.endsWith('/diff')) {
        return Promise.resolve([]);
      }
      if (path === '/session/session-1/message') {
        messageAttempts += 1;
        return Promise.reject(new OpenCodeResponseTooLargeError(16 * 1024 * 1024));
      }
      return Promise.resolve([]);
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(831, 'GET', '/varro/session/session-1/diff-summary'));

    expect(messageAttempts).toBe(1);
    expectApiResponse(callbacks, {
      id: 831,
      data: expect.objectContaining({
        files: 0,
        filesTruncated: true,
        historyLimit: 'session',
        historyStatsUnavailable: true,
        additions: 0,
        deletions: 0,
      }),
    });
  });

  it('keeps independent diffs and cools down oversized root reads across revisions and header requests', async () => {
    useFakeClock();
    const path = '/varro/session/root/diff-summary';
    const local = vi.fn(async () => null);
    const request = vi.fn(async (_method: string, target: string) => {
      if (target === '/session?limit=1000000') return [{ id: 'child', parentID: 'root' }];
      if (target.endsWith('/diff')) return [{ file: 'a.ts', additions: 4, deletions: 2 }];
      if (target === '/session/root/message')
        throw new OpenCodeResponseTooLargeError(16 * 1024 * 1024);
      return [];
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(request),
      readLocalSessionSummary: local,
    });

    await proxy.handleRequest(makePayload(1, 'GET', `${path}?revision=1`));
    await vi.advanceTimersByTimeAsync(60_000);
    await proxy.handleRequest(makePayload(2, 'GET', `${path}?revision=2`));
    await proxy.handleRequest(makePayload(3, 'GET', path));
    expectApiResponse(callbacks, {
      id: 3,
      data: expect.objectContaining({
        historyLimit: 'session',
        historyStatsUnavailable: true,
        files: 1,
        additions: 4,
        deletions: 2,
      }),
    });
    expect(local).toHaveBeenCalledTimes(1);
    expect(requestsTo(request, '/session/root/message')).toBe(1);
    expect(requestsTo(request, '/session/root/diff')).toBe(1);
    expect(requestsTo(request, '/session?limit=1000000')).toBe(0);
    expect(requestsTo(request, '/session/child/message')).toBe(0);

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await proxy.handleRequest(makePayload(4, 'GET', `${path}?revision=3`));
    expect(local).toHaveBeenCalledTimes(2);
    expect(requestsTo(request, '/session/root/message')).toBe(2);
  });

  it('reuses a partial local tree when a child exhausts the shared budget', async () => {
    useFakeClock();
    const readLocalSessionSummary = vi.fn(async () => ({
      messages: [{ info: { role: 'assistant', tokens: { input: 10 } } }],
      descendants: [{ id: 'child', tokens: { output: 4 }, messages: [] }],
      subagentHistoryLimited: true,
    }));
    const request = vi.fn<RestProxyCallbacks['server']['request']>();
    const { proxy, callbacks } = createProxy({
      readLocalSessionSummary,
      server: serverWith(request),
    });
    const path = '/varro/session/root/diff-summary';
    await proxy.handleRequest(makePayload(1, 'GET', `${path}?revision=1`));
    await vi.advanceTimersByTimeAsync(60_000);
    await proxy.handleRequest(makePayload(2, 'GET', path));
    expectApiResponse(callbacks, {
      id: 2,
      data: expect.objectContaining({ historyLimit: 'subagent', tokens: 14 }),
    });
    expect(readLocalSessionSummary).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'preserves the parent and siblings when a child exceeds its budget (snapshot: %s)',
    async (snapshot) => {
      useFakeClock();
      const path = '/varro/session/root/diff-summary';
      const request = vi.fn(async (_method: string, target: string) => {
        if (target === '/session?limit=1000000')
          return [
            {
              id: 'large',
              parentID: 'root',
              tokens: snapshot ? { input: 7, cache: { read: 100 } } : undefined,
            },
            { id: 'small', parentID: 'root' },
          ];
        if (target === '/session/large/message')
          throw new OpenCodeResponseTooLargeError(16 * 1024 * 1024);
        if (target === '/session/small/message')
          return [
            {
              info: { role: 'assistant', tokens: { total: 11 } },
              parts: [{ type: 'patch', files: ['/repo/a.ts', 'b.ts'] }],
            },
          ];
        if (target === '/session/root/message')
          return [
            {
              info: {
                role: 'assistant',
                tokens: { total: 20 },
                time: { created: 1, completed: 501 },
                providerID: 'p',
                modelID: 'm',
              },
              parts: [{ type: 'patch', files: ['a.ts'] }],
            },
          ];
        return [];
      });
      const { proxy, callbacks } = createProxy({ server: serverWith(request) });

      for (const id of [1, 2]) {
        await proxy.handleRequest(makePayload(id, 'GET', `${path}?revision=${id}`));
        expectApiResponse(callbacks, {
          id,
          data: {
            files: 2,
            additions: 0,
            deletions: 0,
            tokens: snapshot ? 38 : 31,
            historyLimit: 'subagent',
            durationMs: 500,
            activeStartedAt: null,
            model: { providerID: 'p', modelID: 'm' },
            models: [{ providerID: 'p', modelID: 'm' }],
          },
        });
        await vi.advanceTimersByTimeAsync(10_000);
      }
      expect(requestsTo(request, '/session/root/message')).toBe(2);
      expect(requestsTo(request, '/session/small/message')).toBe(2);
      expect(requestsTo(request, '/session/large/message')).toBe(1);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await proxy.handleRequest(makePayload(3, 'GET', path));
      expect(requestsTo(request, '/session/large/message')).toBe(2);
    }
  );

  it('does not treat a temporary child failure as a size limit', async () => {
    const request = vi.fn(async (_method: string, target: string) => {
      if (target === '/session?limit=1000000') return [{ id: 'child', parentID: 'root' }];
      if (target === '/session/child/message') throw new Error('offline');
      return [];
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(request) });
    for (const id of [1, 2]) {
      await proxy.handleRequest(
        makePayload(id, 'GET', `/varro/session/root/diff-summary?revision=${id}`)
      );
      expectApiResponse(callbacks, { id, error: 'offline' });
    }
    expect(requestsTo(request, '/session/child/message')).toBe(2);
  });

  it('recovers explicit file edits from an oversized message history', async () => {
    let messageAttempts = 0;
    const serverRequest = vi.fn((_method: string, path: string) => {
      if (path === '/session?limit=1000000') {
        return Promise.resolve([{ id: 'session-1' }]);
      }
      if (path.endsWith('/diff')) return Promise.resolve([]);
      if (path === '/session/session-1/message') {
        messageAttempts += 1;
        return Promise.resolve([
          {
            info: {
              role: 'user',
              time: { created: 1 },
              summary: { diffs: [], diffsOmitted: true, diffsTruncated: true },
            },
            parts: [
              {
                type: 'tool',
                tool: 'apply_patch',
                state: {
                  metadata: {
                    files: [
                      { relativePath: 'src/a.ts', additions: 4, deletions: 1 },
                      { relativePath: 'src/b.ts', additions: 2, deletions: 0 },
                      {
                        relativePath: 'node_modules/pkg/index.js',
                        additions: 100,
                        deletions: 0,
                      },
                    ],
                  },
                },
              },
            ],
          },
        ]);
      }
      return Promise.resolve([]);
    });
    const { proxy, callbacks } = createProxy({ server: serverWith(serverRequest) });

    await proxy.handleRequest(makePayload(832, 'GET', '/varro/session/session-1/diff-summary'));

    expectApiResponse(callbacks, {
      id: 832,
      data: expect.objectContaining({
        files: 2,
        additions: 6,
        deletions: 1,
      }),
    });
    const response = (callbacks.postApiResponse as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as {
      data: Record<string, unknown>;
    };
    expect(response.data.filesTruncated).toBeUndefined();
    expect(messageAttempts).toBe(1);
  });

  it('shares the session list across concurrent diff summaries', async () => {
    const sessionList = deferred<unknown>();
    const serverRequest = vi.fn((_method: string, path: string) => {
      if (path === '/session?limit=1000000') return sessionList.promise;
      return Promise.resolve([]);
    });
    const { proxy } = createProxy({ server: serverWith(serverRequest) });

    const requests = [
      proxy.handleRequest(makePayload(84, 'GET', '/varro/session/session-1/diff-summary')),
      proxy.handleRequest(makePayload(85, 'GET', '/varro/session/session-2/diff-summary')),
    ];
    await settle(() => {
      expect(requestsTo(serverRequest, '/session?limit=1000000')).toBe(1);
    });
    sessionList.resolve([{ id: 'session-1' }, { id: 'session-2' }]);

    await Promise.all(requests);

    expect(requestsTo(serverRequest, '/session?limit=1000000')).toBe(1);
  });

  it('reuses a completed diff summary for the same session revision', async () => {
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async () => []);
    const { proxy } = createProxy({ server: serverWith(serverRequest) });
    const path = '/varro/session/session-1/diff-summary?revision=123';

    await proxy.handleRequest(makePayload(84, 'GET', path));
    await proxy.handleRequest(makePayload(85, 'GET', path));

    expect(requestsTo(serverRequest, '/session?limit=1000000')).toBe(1);
    expect(requestsTo(serverRequest, '/session/session-1/diff')).toBe(1);
    expect(requestsTo(serverRequest, '/session/session-1/message')).toBe(1);
  });

  it.each(['', '?revision=123'])(
    'shares a pending summary beyond its cache TTL (%s)',
    async (query) => {
      const summary = deferred<{ messages: unknown[]; descendants: [] }>();
      const readLocalSessionSummary = vi.fn(() => summary.promise);
      const { proxy } = createProxy({ readLocalSessionSummary });
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
      const path = `/varro/session/session-1/diff-summary${query}`;
      try {
        const first = proxy.handleRequest(makePayload(84, 'GET', path));
        await settle(() => expect(readLocalSessionSummary).toHaveBeenCalledTimes(1));
        clock.mockReturnValue(4_000);
        const second = proxy.handleRequest(makePayload(85, 'GET', path));
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        summary.resolve({ messages: [], descendants: [] });
        await Promise.all([first, second]);
        expect(readLocalSessionSummary).toHaveBeenCalledTimes(1);
      } finally {
        clock.mockRestore();
      }
    }
  );

  it('refreshes an unversioned diff summary after the previous request settles', async () => {
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async () => []);
    const { proxy } = createProxy({ server: serverWith(serverRequest) });
    const path = '/varro/session/session-1/diff-summary';

    await proxy.handleRequest(makePayload(84, 'GET', path));
    await proxy.handleRequest(makePayload(85, 'GET', path));

    expect(requestsTo(serverRequest, '/session/session-1/diff')).toBe(2);
    expect(requestsTo(serverRequest, '/session/session-1/message')).toBe(2);
  });

  it('lists a v2 history again for a diff summary only after the server reports a change', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const rows: Array<{ id: string; parentID?: string }> = [{ id: 'session-1' }];
      const serverRequest = vi.fn(async (_method: string, path: string) =>
        path === '/session?limit=1000000' ? [...rows] : []
      );
      const server = {
        ...createCallbacks().server,
        apiVersion: 2 as const,
        request: serverRequest as RestProxyCallbacks['server']['request'],
        sessionListRevision: 1,
      };
      const { proxy } = createProxy({ server });
      const read = async (id: number, at: number) => {
        now.mockReturnValue(at);
        await proxy.handleRequest(makePayload(id, 'GET', '/varro/session/session-1/diff-summary'));
      };
      await read(90, 1_000);
      await read(91, 31_000);
      expect(requestsTo(serverRequest, '/session?limit=1000000')).toBe(1);
      expect(requestsTo(serverRequest, '/session/session-1/message')).toBe(2);

      rows.push({ id: 'child', parentID: 'session-1' });
      server.sessionListRevision = 2;
      await read(92, 34_000);
      expect(requestsTo(serverRequest, '/session/child/message')).toBe(1);
      await read(93, 95_000);
      expect(requestsTo(serverRequest, '/session?limit=1000000')).toBe(3);
    } finally {
      now.mockRestore();
    }
  });

  it('globally bounds descendant history requests across concurrent diff summaries', async () => {
    const gate = deferred<void>();
    let activeDescendantRequests = 0;
    let peakDescendantRequests = 0;
    const descendants = ['session-1', 'session-2'].flatMap((parentID) =>
      Array.from({ length: 9 }, (_, index) => ({
        id: `${parentID}-child-${index}`,
        parentID,
      }))
    );
    const serverRequest = vi.fn(async (_method: string, path: string) => {
      if (path === '/session?limit=1000000') {
        return [{ id: 'session-1' }, { id: 'session-2' }, ...descendants];
      }
      if (/^\/session\/session-\d-child-\d+\/message$/.test(path)) {
        activeDescendantRequests += 1;
        peakDescendantRequests = Math.max(peakDescendantRequests, activeDescendantRequests);
        try {
          await gate.promise;
          return [];
        } finally {
          activeDescendantRequests -= 1;
        }
      }
      return [];
    });
    const { proxy } = createProxy({ server: serverWith(serverRequest) });

    const requests = [
      proxy.handleRequest(makePayload(86, 'GET', '/varro/session/session-1/diff-summary')),
      proxy.handleRequest(makePayload(87, 'GET', '/varro/session/session-2/diff-summary')),
    ];
    await settle(() => expect(activeDescendantRequests).toBe(4));
    expect(
      serverRequest.mock.calls.filter(([, path]) => /\/session-\d-child-\d+\/message$/.test(path))
    ).toHaveLength(4);
    gate.resolve();
    await Promise.all(requests);

    expect(peakDescendantRequests).toBe(4);
    expect(
      serverRequest.mock.calls.filter(([, path]) => /\/session-\d-child-\d+\/message$/.test(path))
    ).toHaveLength(18);
  });
});
