// Two real windows on one server, and Windows projects in network folders. Longer fault scenarios
// stay manual: see docs/server-ownership.md#verification.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const binary = process.env.VARRO_OPENCODE_TEST_BINARY;
const runner = fileURLToPath(new URL('./server-recovery/run.mjs', import.meta.url));

for (const [name, platform] of [
  ['chat-outlives-its-window'],
  ['restart-respects-a-chat-in-another-window'],
  ['two-projects-share-a-server'],
  ['network-project-executable', 'win32'],
  ['network-project-script', 'win32'],
])
  test(
    `shared server: ${name}`,
    {
      skip:
        (!binary && 'Set VARRO_OPENCODE_TEST_BINARY to a native OpenCode V2 executable') ||
        (platform && platform !== process.platform && `Needs ${platform}`),
      timeout: 300_000,
    },
    async (t) => {
      const parent = path.resolve('artifacts/ai-test-data');
      await mkdir(parent, { recursive: true });
      const output = await mkdtemp(path.join(parent, 'shared-server-'));
      const stdout = await new Promise((resolve, reject) =>
        execFile(
          process.execPath,
          [runner, '--output', output, name],
          { windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
          (error, out, stderr) =>
            error && !/^FAIL /m.test(out)
              ? reject(new Error(stderr, { cause: error }))
              : resolve(out)
        )
      );
      const [, verdict, detail] = /^(PASS|FAIL|SKIP) (\{.*\})$/m.exec(stdout) ?? [];
      const outcome = JSON.parse(detail ?? '{}');
      // A failed run keeps its evidence.
      if (verdict === 'PASS' || verdict === 'SKIP')
        await rm(output, { recursive: true, force: true, maxRetries: 10 });
      if (verdict === 'SKIP') return t.skip(outcome.skipped);
      assert.equal(verdict, 'PASS', outcome.error ?? outcome.cleanup ?? stdout);
    }
  );
