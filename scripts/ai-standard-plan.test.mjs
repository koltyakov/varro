import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { parsePlan } from './ai-run.mjs';
import { buildStandardPlan } from './ai-standard-plan.mjs';

test('standard plans are valid and name existing files and npm scripts', async () => {
  const preflight = buildStandardPlan('preflight');
  parsePlan(preflight);
  const { scripts } = JSON.parse(await readFile('package.json', 'utf8'));
  for (const { command } of preflight.steps) {
    if (command[0] === 'npm') assert.ok(scripts[command[2]], command[2]);
    else await access(command[1]);
    for (const file of command.filter((part) => part.endsWith('.ts'))) await access(file);
  }
  const live = buildStandardPlan('live', { manifest: 'm.json', launch: 'l.json' });
  parsePlan(live);
  await access(live.steps[0].command[1]);
  assert.equal(live.steps[0].id, 'ai-17');
});

test('the live plan can be narrowed and passes on a model that the user asked for', () => {
  const { steps } = buildStandardPlan('live', {
    manifest: 'm.json',
    launch: 'l.json',
    only: ['AI-19', 'AI-07'],
    userRequestedModel: 'example/other-model',
  });
  assert.deepEqual(
    steps.map((step) => step.id),
    ['ai-07', 'ai-19']
  );
  assert.deepEqual(steps[0].command.slice(-2), ['--user-requested-model', 'example/other-model']);
  assert.throws(() => buildStandardPlan('live', {}), /--manifest/);
  assert.throws(
    () => buildStandardPlan('live', { manifest: 'm', launch: 'l', only: ['AI-01'] }),
    /Unknown live scenario/
  );
});
