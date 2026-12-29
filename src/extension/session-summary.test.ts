import { describe, expect, it } from 'vitest';
import { sessionSummary } from './session-summary';

describe('session tree file statistics', () => {
  it('adds subagent edits outside the root diff without recounting paths covered by the snapshot', async () => {
    const patch = (file: string, additions: number, deletions: number) => ({
      type: 'tool',
      tool: 'apply_patch',
      state: { status: 'completed', metadata: { files: [{ file, additions, deletions }] } },
    });
    const summary = await sessionSummary.fromRemote(
      [{ file: 'src/shared.ts', additions: 10, deletions: 4 }],
      [{ parts: [patch('src/shared.ts', 10, 4)] }],
      [{ id: 'child' }, { id: 'nested' }],
      async () => [
        [{ parts: [patch('/repo/src/shared.ts', 4, 2), patch('child.ts', 3, 1)] }],
        [{ parts: [patch('/repo/child.ts', 4, 2), patch('nested.ts', 1, 0)] }],
      ]
    );
    expect(summary).toMatchObject({ files: 3, additions: 18, deletions: 7 });
  });
});

describe('paused session duration', () => {
  const metadata = { varro: { pauses: [{ messageId: 'paused', pausedAt: 11_000 }] } };
  const prompt = { info: { id: 'prompt', role: 'user', time: { created: 1_000 } }, parts: [] };
  const paused = { info: { id: 'paused', role: 'assistant', time: { created: 2_000 } }, parts: [] };

  it('retains work before a pause and closes the live duration in local and remote summaries', async () => {
    const messages = [prompt, paused];
    expect(sessionSummary.fromLocal({ messages, descendants: [] }, metadata)).toMatchObject({
      durationMs: 10_000,
      activeStartedAt: null,
    });
    expect(
      await sessionSummary.fromRemote([], messages, [], async () => [], metadata)
    ).toMatchObject({
      durationMs: 10_000,
      activeStartedAt: null,
    });
    expect(paused.info.time).toEqual({ created: 2_000 });
  });

  it.each([true, false])(
    'excludes an hour paused before resuming with a new prompt: %s',
    async (newPrompt) => {
      const messages = [
        prompt,
        paused,
        ...(newPrompt
          ? [{ info: { id: 'resume', role: 'user', time: { created: 3_611_000 } }, parts: [] }]
          : []),
        {
          info: {
            id: 'answer',
            role: 'assistant',
            time: { created: 3_611_000, completed: 3_616_000 },
          },
          parts: [],
        },
      ];
      expect(
        await sessionSummary.fromRemote([], messages, [], async () => [], metadata)
      ).toMatchObject({
        durationMs: 15_000,
        activeStartedAt: null,
      });
    }
  );

  it('starts the resumed live timer at the new work period and clamps late completions', () => {
    const messages = [
      prompt,
      { ...paused, info: { ...paused.info, time: { created: 2_000, completed: 3_600_000 } } },
      { info: { id: 'resume', role: 'user', time: { created: 3_611_000 } }, parts: [] },
      { info: { id: 'answer', role: 'assistant', time: { created: 3_612_000 } }, parts: [] },
    ];
    expect(sessionSummary.fromLocal({ messages, descendants: [] }, metadata)).toMatchObject({
      durationMs: 10_000,
      activeStartedAt: 3_611_000,
    });
  });
});

describe('session summary costs', () => {
  it('preserves fractional costs from full histories with descendant token snapshots', async () => {
    const messages = [{ info: { role: 'assistant', cost: 0.004, tokens: { input: 100 } } }];
    const descendants = [
      {
        id: 'child',
        tokens: { input: 900 },
        messages: [{ info: { role: 'assistant', cost: 0.066, tokens: { input: 800 } } }],
      },
    ];
    const local = sessionSummary.fromLocal({ messages, descendants });
    const remote = await sessionSummary.fromRemote([], messages, descendants, async () =>
      descendants.map((child) => child.messages)
    );
    for (const summary of [local, remote]) {
      expect(summary.tokenBreakdown?.session.cost).toBe(0.004);
      expect(summary.tokenBreakdown?.subagents.cost).toBe(0.066);
      expect(summary.tokenBreakdown?.subagents.input).toBe(900);
    }
  });
});

describe('session summary models', () => {
  it('lists distinct models with usage across the session and its descendants', async () => {
    const assistant = (providerID: string, modelID: string, input: number) => ({
      info: { role: 'assistant', providerID, modelID, tokens: { input } },
    });
    const messages = [assistant('openai', 'gpt', 10), assistant('openai', 'gpt', 20)];
    const descendants = [
      {
        id: 'child',
        tokens: undefined,
        messages: [
          assistant('anthropic', 'opus', 5),
          assistant('google', 'failed-before-usage', 0),
          {
            info: {
              role: 'assistant',
              model: { providerID: 'local', modelID: 'v2' },
              tokens: { output: 3 },
            },
          },
        ],
      },
    ];
    const local = sessionSummary.fromLocal({ messages, descendants });
    const remote = await sessionSummary.fromRemote([], messages, descendants, async () =>
      descendants.map((child) => child.messages)
    );
    for (const summary of [local, remote]) {
      expect(summary.models).toEqual([
        { providerID: 'openai', modelID: 'gpt' },
        { providerID: 'anthropic', modelID: 'opus' },
        { providerID: 'local', modelID: 'v2' },
      ]);
    }
  });
});
