import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import {
  EXERCISED,
  SCENARIOS,
  failedRuns,
  readState,
  requireScenarios,
  summarize,
} from './ai-explore.mjs';

const state = (index, values = {}, violations = []) =>
  JSON.stringify({
    index,
    metadata: {
      violations: violations.map((name) => ({ name })),
      snapshots: Object.entries({
        mounted: true,
        layout: { width: 480, overflow: 0 },
        promptIds: [],
        answeredIds: [],
        permissionInOpenChat: false,
        ...values,
      }).map(([name, value]) => ({ name, value })),
    },
  });

function scenario(lines, errors = []) {
  const totals = { states: 0, violations: new Map(), exercised: new Set() };
  for (const line of lines) readState(totals, line);
  const violations = [...totals.violations].map(([rule, at]) => ({ rule, state: at, trace: 't' }));
  return {
    name: 'blank',
    states: totals.states,
    violations,
    exercised: [...totals.exercised],
    errors,
  };
}

const everything = state(1, {
  layout: { width: 320, overflow: 0 },
  promptIds: ['a', 'b'],
  answeredIds: ['p'],
  permissionInOpenChat: true,
});

test('every rule in the specification says when it was exercised', async () => {
  const source = await readFile('e2e/explore/webview.ts', 'utf8');
  const rules = [...source.matchAll(/^export const (\w+) = always\(/gm)].map(([, name]) => name);
  assert.deepEqual(rules.toSorted(), Object.keys(EXERCISED).toSorted());
});

test('a rule that no state could break blocks the run instead of passing', () => {
  const quiet = summarize([scenario([state(0), state(1, { promptIds: ['a'] })])]);
  assert.equal(quiet.result, 'BLOCKED');
  assert.deepEqual(quiet.unexercised, [
    'noHorizontalOverflow',
    'promptSentOnce',
    'permissionAnsweredOnce',
    'pendingPermissionIsVisible',
  ]);
  // Another scenario can cover what this one missed.
  assert.equal(summarize([scenario([state(0)]), scenario([everything])]).result, 'PASS');
});

test('a violation fails the run, reports its first state and counts as exercised', () => {
  const broken = scenario([
    state(0),
    state(1, {}, ['noHorizontalOverflow']),
    state(2, {}, ['noHorizontalOverflow', 'noConsoleErrors']),
  ]);
  assert.deepEqual(
    broken.violations.map(({ rule, state: at }) => [rule, at]),
    [
      ['noHorizontalOverflow', 1],
      ['noConsoleErrors', 2],
    ]
  );
  const { result, unexercised, line } = summarize([broken]);
  assert.equal(result, 'FAIL');
  assert.ok(!unexercised.includes('noHorizontalOverflow'));
  assert.match(
    line,
    /^FAIL 3 states in 1 scenarios; broken: noHorizontalOverflow, noConsoleErrors/
  );
});

test('an action that the time limit interrupted is not a state', () => {
  // Bombadil ends the trace with this line when a run stops before the action's state is recorded.
  const interrupted =
    '{"action":{"Scroll":{"origin":{"x":158.0,"y":245.0},"delta":{"x":0.0,"y":10.0}}},"action_template_key":"9425dc150ef7ab26","error":{"kind":"time_limit"}}';
  assert.deepEqual(scenario([everything, interrupted]), scenario([everything]));
  const broken = [state(0), state(1, {}, ['noConsoleErrors'])];
  assert.deepEqual(scenario([...broken, interrupted]), scenario(broken));
});

test('runs that ended with an error block the result and keep their reason', () => {
  const log = `  0      9       0
Fuzzing finished after time limit with errors and no violations reported in 10 runs!

1 run errored:

  run 4: failed to convert generated action from \`webviewActions\`: value must not be negative

Show the trace of an errored run using:
`;
  assert.deepEqual(
    [...failedRuns(log)],
    [['4', 'failed to convert generated action from `webviewActions`: value must not be negative']]
  );
  assert.equal(failedRuns('Fuzzing finished with no violations in 9 runs!\n').size, 0);
  const { result, line } = summarize([scenario([everything], ['run 4 failed: page crashed'])]);
  assert.equal(result, 'BLOCKED');
  assert.match(line, /not completed: blank/);
});

test('the harness knows the default scenarios, and a typo is rejected', async () => {
  const harness = await readFile('e2e/harness/main.ts', 'utf8');
  requireScenarios(SCENARIOS, harness);
  assert.throws(() => requireScenarios(['blank', 'blnk'], harness), /Unknown.*: blnk$/);
});
