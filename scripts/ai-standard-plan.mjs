import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const E2E_SPECS = {
  'e2e-reveal': ['sticky-cold-open', 'scroll-session-return'],
  'e2e-scroll': ['scroll-auto-scroll', 'scroll-streaming', 'scroll-viewport-coverage'],
  'e2e-layout': ['layout', 'settings', 'performance'],
};

// AI-17 needs an untouched fixture. AI-08, AI-18, and AI-19 accept edits recorded by AI-07.
// Limits allow for the prompt retries seen in practice: AI-18 alone has taken 16 minutes.
const LIVE_SCENARIOS = { 'AI-17': 10, 'AI-07': 20, 'AI-08': 20, 'AI-18': 25, 'AI-19': 15 };

export function buildStandardPlan(suite, options = {}) {
  if (suite === 'preflight') {
    const npm = (id, args, timeoutMinutes, needs) => ({
      id,
      command: ['npm', 'run', ...args],
      timeoutMinutes,
      needs,
    });
    return {
      budgetMinutes: 60,
      steps: [
        npm('build', ['build'], 5),
        npm(
          'unit',
          [
            'test',
            '--',
            'src/webview/components/MessageList',
            'src/webview/components/message-list/virtualization.test.ts',
            'src/webview/hooks/useOpenCode.sessionState.test.ts',
          ],
          10
        ),
        ...Object.entries(E2E_SPECS).map(([id, specs]) =>
          npm(id, ['test:e2e', '--', ...specs.map((spec) => `e2e/tests/${spec}.spec.ts`)], 15, [
            'build',
          ])
        ),
        npm('sandbox', ['test:vscode-sandbox', '--', 'healthy-first-run'], 10, ['build']),
        { id: 'explore', command: ['node', 'scripts/ai-explore.mjs', 'run'], timeoutMinutes: 15 },
      ],
    };
  }
  if (suite === 'live') {
    const { manifest, launch, model, userRequestedModel, only } = options;
    if (!manifest || !launch) throw new Error('The live plan needs --manifest and --launch');
    const scenarios = only ?? Object.keys(LIVE_SCENARIOS);
    for (const id of scenarios) {
      if (!Object.hasOwn(LIVE_SCENARIOS, id)) throw new Error(`Unknown live scenario: ${id}`);
    }
    const shared = ['--manifest', path.resolve(manifest), '--launch', path.resolve(launch)];
    if (model) shared.push('--model', model);
    if (userRequestedModel) shared.push('--user-requested-model', userRequestedModel);
    return {
      budgetMinutes: 90,
      steps: Object.entries(LIVE_SCENARIOS)
        .filter(([id]) => scenarios.includes(id))
        .map(([id, timeoutMinutes]) => ({
          id: id.toLowerCase(),
          command: ['node', 'scripts/ai-fuzzy-live.mjs', 'run', '--scenario', id, ...shared],
          timeoutMinutes,
        })),
    };
  }
  throw new Error(
    'Usage: ai-standard-plan.mjs preflight|live --out <plan.json> [--manifest <path> --launch <path>] [--scenarios AI-07,AI-19] [--model <model> | --user-requested-model <provider/model>]'
  );
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      manifest: { type: 'string' },
      launch: { type: 'string' },
      scenarios: { type: 'string' },
      model: { type: 'string' },
      'user-requested-model': { type: 'string' },
    },
  });
  try {
    const plan = buildStandardPlan(positionals[0], {
      ...values,
      only: values.scenarios?.split(','),
      userRequestedModel: values['user-requested-model'],
    });
    if (!values.out) throw new Error('Missing --out <plan.json>');
    await writeFile(values.out, `${JSON.stringify(plan, null, 2)}\n`);
    process.stdout.write(
      `Wrote ${String(plan.steps.length)} steps to ${values.out}: ${plan.steps.map((step) => step.id).join(', ')}\n`
    );
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
