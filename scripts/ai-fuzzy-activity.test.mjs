import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { executeActivityScenario, shouldRetryActivityWithFreshStream } from './ai-fuzzy-live.mjs';

const tool = (id, status) => ({ id, type: 'tool', state: { status } });

function harness({ stale = false, settledEarly = false, attached = false } = {}) {
  let reads = 0;
  let time = 0;
  const calls = [];
  const client = {
    isBusy: async () => !settledEarly,
    messages: async () => {
      reads++;
      return [
        { info: { id: 'user', role: 'user' }, parts: [{ type: 'text', text: '[marked]' }] },
        {
          info: { id: 'old', role: 'assistant', parentID: 'other' },
          parts: [tool('old-tool', 'completed')],
        },
        {
          info: { id: 'assistant', role: 'assistant', parentID: 'user' },
          parts: [
            tool('one', stale || reads > 1 ? 'completed' : 'running'),
            tool('two', stale || reads > 1 ? 'completed' : 'pending'),
            tool('final', 'running'),
          ],
        },
      ];
    },
  };
  const cdp = {
    captureActionState: async () => ({ disclosures: [] }),
    snapshot: async () => ({
      jumpToLatest: !attached,
      transcript: { scrollTop: attached ? 900 : 500, scrollHeight: 1000, clientHeight: 100 },
    }),
    click: async (selector) => {
      calls.push(selector);
      attached = true;
      return true;
    },
    key: async (selector, key) => {
      calls.push(`${selector}: ${key}`);
      attached = true;
      return true;
    },
  };
  return {
    calls,
    options: {
      cdp,
      client,
      sessionId: 'session',
      marker: '[marked]',
      scope: { messageIds: ['assistant'] },
      timeoutMs: 1_500,
      pollIntervalMs: 50,
      now: () => time,
      wait: async (ms) => {
        time += Math.max(1, ms);
      },
      runActions: async (_cdp, plan) => {
        calls.push(...plan.map((item) => item.action));
        return plan.map((item) => ({ ...item, executed: true }));
      },
    },
  };
}

test('AI07 executes disclosure, outer wheel, two detached completions, and live return', async () => {
  const { options, calls } = harness();
  const result = await executeActivityScenario(options);
  assert.equal(result.executed, true);
  assert.deepEqual(calls, [
    'expand disclosure',
    'wheel transcript',
    '[aria-label="Scroll to latest message"]',
  ]);
  assert.deepEqual(result.completedWhileDetached, ['one', 'two']);
  assert.deepEqual(result.runningAtReturn, ['final']);
  assert.equal(result.visualVerification, 'NEEDS_AI_REVIEW');
});

test('AI07 stays detached across short checks until one continuous tool window is available', async () => {
  const { options } = harness();
  const messages = options.client.messages;
  let clickedAt;
  const click = options.cdp.click;
  options.cdp.click = async (selector) => {
    clickedAt = options.now();
    return click(selector);
  };
  options.client.messages = async () => {
    const entries = await messages();
    const parts = entries.at(-1).parts;
    parts.pop();
    const elapsed = options.now();
    if (elapsed < 150) parts.push(tool(`short-${elapsed}`, 'running'));
    else if (elapsed >= 250) parts.push(tool('verification', 'running'));
    return entries;
  };
  const result = await executeActivityScenario(options);
  assert.equal(result.executed, true, result.reason);
  assert.ok(clickedAt >= 350);
  assert.deepEqual(result.completedWhileDetached, ['one', 'two']);
  assert.deepEqual(result.runningAtReturn, ['verification']);
});

test('AI07 never dispatches on a series of unrelated short tools', async () => {
  const { options, calls } = harness();
  const messages = options.client.messages;
  options.client.messages = async () => {
    const entries = await messages();
    entries.at(-1).parts.at(-1).id = `tool-${options.now()}`;
    return entries;
  };
  options.client.isBusy = async () => options.now() < 300;
  const result = await executeActivityScenario(options);
  assert.equal(result.executed, false);
  assert.equal(result.actions.at(-1).dispatched, false);
  assert.equal(result.actions.at(-1).outcome, 'no-running-tool-before-dispatch');
  assert.deepEqual(calls, ['expand disclosure', 'wheel transcript']);
});

test('AI07 excludes completed shell calls with unsuccessful exits from detached progress', async () => {
  const { options } = harness();
  const messages = options.client.messages;
  options.client.messages = async () => {
    const entries = await messages();
    const [one, two] = entries.at(-1).parts;
    one.state.metadata = { exit: 0 };
    two.state.metadata = { exit: 127 };
    return entries;
  };
  const result = await executeActivityScenario(options);
  assert.equal(result.executed, false);
  assert.deepEqual(result.completedWhileDetached, ['one']);
  assert.equal(result.failurePhase, 'detached-completions');
});

test('AI07 collapses an already-open disclosure before verifying native expansion', async () => {
  const { options, calls } = harness();
  options.cdp.captureActionState = async () => ({
    disclosures: [{ visible: true, expanded: true }],
  });
  const result = await executeActivityScenario(options);
  assert.equal(result.executed, true, result.reason);
  assert.deepEqual(calls, [
    'collapse disclosure',
    'expand disclosure',
    'wheel transcript',
    '[aria-label="Scroll to latest message"]',
  ]);
  assert.deepEqual(result.completedWhileDetached, ['one', 'two']);
});

test('AI07 reveals an offscreen expanded disclosure before interacting with it', async () => {
  const { options, calls } = harness();
  let snapshots = 0;
  options.cdp.captureActionState = async () => ({
    disclosures: [{ visible: ++snapshots > 1, expanded: true }],
  });
  const result = await executeActivityScenario(options);
  assert.equal(result.executed, true, result.reason);
  assert.deepEqual(calls, [
    'wheel transcript',
    'collapse disclosure',
    'expand disclosure',
    'wheel transcript',
    '[aria-label="Scroll to latest message"]',
  ]);
  assert.equal(result.actions[0].delta, -180);
  assert.deepEqual(
    result.actions.slice(0, 4).map((action) => action.step),
    [1, 2, 3, 4]
  );
});

test('AI07 waits for measured bottom when the jump control disappears before scrolling settles', async () => {
  const { options } = harness();
  const snapshot = options.cdp.snapshot;
  let returningSamples = 0;
  options.cdp.snapshot = async () => {
    const state = await snapshot();
    if (!state.jumpToLatest && ++returningSamples === 1) state.transcript.scrollTop = 850;
    return state;
  };
  const result = await executeActivityScenario(options);
  assert.equal(result.executed, true);
  assert.equal(returningSamples, 2);
  assert.equal(result.actions.at(-1).after.snapshot.transcript.scrollTop, 900);
  assert.deepEqual(result.runningAtReturn, ['final']);
});

test('AI07 keeps the recorded 238px detachment after the jump button hides and returns with End', async () => {
  const { options, calls } = harness();
  let snapshots = 0;
  let returned = false;
  options.cdp.snapshot = async () => ({
    jumpToLatest: ++snapshots === 1,
    transcript: {
      scrollTop: returned ? 18793 : 18555,
      scrollHeight: snapshots === 1 ? 19382 : 19307,
      clientHeight: 514,
    },
  });
  const key = options.cdp.key;
  options.cdp.key = async (...args) => {
    returned = true;
    return key(...args);
  };
  const result = await executeActivityScenario(options);
  assert.equal(result.executed, true, result.reason);
  assert.deepEqual(result.completedWhileDetached, ['one', 'two']);
  assert.equal(result.observations[1].detached, true);
  assert.equal(result.observations[1].snapshot.transcript.scrollTop, 18555);
  assert.deepEqual(calls, ['expand disclosure', 'wheel transcript', '.interactive-list: End']);
  assert.deepEqual(result.actions.at(-1).inputs, ['End']);
  assert.deepEqual(result.runningAtReturn, ['final']);
});

test('AI07 accepts initial detachment below the jump-button threshold', async () => {
  const { options } = harness();
  const snapshot = options.cdp.snapshot;
  options.cdp.snapshot = async () => {
    const state = await snapshot();
    if (state.jumpToLatest) state.transcript.scrollTop = 804;
    state.jumpToLatest = false;
    return state;
  };
  const result = await executeActivityScenario(options);
  assert.equal(result.executed, true, result.reason);
  assert.equal(result.observations[0].detached, true);
});

test('AI07 falls back to native End if the jump button disappears before dispatch', async () => {
  const { options } = harness();
  options.cdp.click = async () => false;
  const result = await executeActivityScenario(options);
  assert.equal(result.executed, true, result.reason);
  assert.deepEqual(result.actions.at(-1).inputs, ['jump-to-latest', 'End']);
});

test('AI07 still fails when the transcript actually reaches bottom before detached completions', async () => {
  const { options, calls } = harness();
  const snapshot = options.cdp.snapshot;
  let samples = 0;
  options.cdp.snapshot = async () => {
    const state = await snapshot();
    if (++samples > 1) state.transcript.scrollTop = 899;
    return state;
  };
  const result = await executeActivityScenario(options);
  assert.equal(result.executed, false);
  assert.equal(result.failurePhase, 'detached-completions');
  assert.deepEqual(result.completedWhileDetached, []);
  assert.equal(shouldRetryActivityWithFreshStream(result, 1, 3), false);
  assert.deepEqual(calls, ['expand disclosure', 'wheel transcript']);
});

test('AI07 retries within budget when the stream settles after just one detached completion', async () => {
  const { options } = harness();
  const messages = options.client.messages;
  options.client.messages = async () =>
    (await messages()).map((entry) => ({
      ...entry,
      parts: entry.parts.filter((part) => part.id !== 'two' && part.id !== 'final'),
    }));
  let reads = 0;
  options.client.isBusy = async () => ++reads === 1;
  const result = await executeActivityScenario(options);
  assert.equal(result.executed, false);
  assert.deepEqual(result.completedWhileDetached, ['one']);
  assert.equal(shouldRetryActivityWithFreshStream(result, 2, 3), true);
  assert.equal(shouldRetryActivityWithFreshStream(result, 3, 3), false);
});

test('AI07 verifies native End reaches bottom rather than trusting dispatch', async () => {
  const { options } = harness();
  const snapshot = options.cdp.snapshot;
  options.cdp.snapshot = async () => ({ ...(await snapshot()), jumpToLatest: false });
  options.cdp.key = async () => true;
  const result = await executeActivityScenario(options);
  assert.equal(result.executed, false);
  assert.equal(result.failurePhase, 'return-while-tool-active');
  assert.equal(result.actions.at(-1).dispatched, true);
  assert.equal(result.actions.at(-1).executed, false);
});

test('AI07 preserves failed native return evidence when neither input is available', async () => {
  const { options } = harness();
  options.cdp.click = async () => false;
  options.cdp.key = async () => false;
  const result = await executeActivityScenario(options);
  assert.equal(result.executed, false);
  assert.equal(result.failurePhase, 'return-while-tool-active');
  assert.deepEqual(result.actions.at(-1).inputs, ['jump-to-latest', 'End']);
  assert.equal(result.actions.at(-1).dispatched, false);
});

test('AI07 does not count already completed or unrelated tools', async () => {
  const { options } = harness({ stale: true });
  const result = await executeActivityScenario(options);
  assert.equal(result.executed, false);
  assert.equal(result.failurePhase, 'detached-completions');
  assert.deepEqual(result.completedWhileDetached, []);
});

test('AI07 fails rather than retrying around an ended stream or failed detachment', async () => {
  for (const flags of [{ settledEarly: true }, { attached: true }]) {
    const { options, calls } = harness(flags);
    const result = await executeActivityScenario(options);
    assert.equal(result.executed, false);
    assert.ok(!calls.includes('[aria-label="Scroll to latest message"]'));
  }
});

test('AI07 preserves action failure evidence and never proceeds to return', async () => {
  const { options, calls } = harness();
  options.runActions = async () => [
    { action: 'expand disclosure', executed: false, reason: 'missing target' },
  ];
  const result = await executeActivityScenario(options);
  assert.equal(result.failurePhase, 'disclosure-and-wheel');
  assert.equal(result.actions[0].reason, 'missing target');
  assert.deepEqual(calls, []);
});

test('AI07 does not count busy reasoning as a running tool at return', async () => {
  const { options, calls } = harness();
  const messages = options.client.messages;
  options.client.messages = async () =>
    (await messages()).map((entry) => ({
      ...entry,
      parts: entry.parts.filter((part) => part.id !== 'final'),
    }));
  const result = await executeActivityScenario(options);
  assert.equal(result.executed, false);
  assert.equal(result.failurePhase, 'return-while-tool-active');
  assert.deepEqual(calls, ['expand disclosure', 'wheel transcript']);
  assert.equal(result.actions.at(-1).dispatched, false);
  assert.equal(result.actions.at(-1).outcome, 'no-running-tool-before-dispatch');
  assert.equal(shouldRetryActivityWithFreshStream(result, 1, 3), true);
  assert.equal(shouldRetryActivityWithFreshStream(result, 3, 3), false);
});

test('AI07 rejects tools completing during the native return action', async () => {
  const { options } = harness();
  const click = options.cdp.click;
  options.cdp.click = async (selector) => {
    options.client.isBusy = async () => false;
    return click(selector);
  };
  const result = await executeActivityScenario(options);
  assert.equal(result.executed, false);
  assert.equal(result.failurePhase, 'return-while-tool-active');
  assert.equal(result.actions.at(-1).executed, false);
  assert.equal(result.actions.at(-1).reachedBottom, true);
  assert.equal(result.actions.at(-1).outcome, 'active-window-ended');
  assert.match(result.reason, /coverage is incomplete/);
});

test('AI07 observes smooth return after a short tool finishes without awarding live coverage', async () => {
  const { options } = harness();
  const snapshot = options.cdp.snapshot;
  let returningSamples = 0;
  options.cdp.snapshot = async () => {
    const state = await snapshot();
    if (!state.jumpToLatest) {
      returningSamples++;
      state.transcript.scrollTop = returningSamples < 3 ? 600 + returningSamples * 50 : 900;
    }
    return state;
  };
  const messages = options.client.messages;
  options.client.messages = async () => {
    const entries = await messages();
    if (returningSamples > 0) {
      for (const entry of entries) {
        for (const part of entry.parts) if (part.type === 'tool') part.state.status = 'completed';
      }
    }
    return entries;
  };
  const result = await executeActivityScenario(options);
  assert.equal(result.executed, false);
  assert.equal(returningSamples, 3);
  const action = result.actions.at(-1);
  assert.equal(action.outcome, 'active-window-ended');
  assert.equal(action.reachedBottom, true);
  assert.ok(action.activeWindowEnded.snapshot.transcript.scrollTop < 900);
  assert.equal(action.after.snapshot.transcript.scrollTop, 900);
});

test('AI07 still reports a stuck return when the tool ends and the viewport never reaches bottom', async () => {
  const { options } = harness();
  options.cdp.click = async () => {
    options.client.isBusy = async () => false;
    return true;
  };
  const result = await executeActivityScenario(options);
  assert.equal(result.executed, false);
  assert.equal(result.actions.at(-1).outcome, 'bottom-not-reached');
  assert.equal(result.actions.at(-1).reachedBottom, false);
  assert.match(result.reason, /scenario deadline/);
});

test('shipped AI07 controller installs telemetry before prompting and records execution separately', async () => {
  const source = await readFile(new URL('./ai-fuzzy-live.mjs', import.meta.url), 'utf8');
  const controller = source.slice(source.indexOf('async function runLive(options)'));
  const observer = controller.indexOf('installObserver.toString()');
  const prompt = controller.indexOf('cdp.sendComposerPrompt(prompt)', observer);
  const execute = controller.indexOf('await executeActivityScenario(', prompt);
  assert.ok(observer > 0 && prompt > observer && execute > prompt);
  assert.match(controller, /preparation: \{ passed: best\?\.missing.length === 0 \}/);
  assert.match(controller, /scenarioVerification: 'NEEDS_AI_REVIEW'/);
  assert.match(
    controller,
    /await cdp\.evaluateObservation\(\s*observationOwner,\s*'Start frame observation',\s*`\(\(\) => \{ \(\$\{installObserver\.toString\(\)\}/
  );
  assert.match(
    controller,
    /activityObservation = await cdp\.evaluateObservation\(\s*observationOwner,\s*'Finish frame observation',\s*'globalThis\.varroAiStreamingObserver\.stop\(\)'/
  );
  assert.doesNotMatch(
    controller,
    /cdp\.evaluate\(['"`]globalThis\.varroAiStreamingObserver\.(?:start|stop)\(/
  );
});
