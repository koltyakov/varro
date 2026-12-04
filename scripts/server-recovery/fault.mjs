// Runs before the real OpenCode binary on every `serve` and applies the injected startup fault.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const root = process.env.VARRO_RECOVERY_ROOT;
const args = process.argv.slice(2);
if (root && args[0] === 'serve') {
  const faultPath = path.join(root, 'fault.json');
  let fault = null;
  try {
    fault = JSON.parse(readFileSync(faultPath, 'utf8'));
  } catch {
    // No fault is injected.
  }
  if (fault?.count > 0)
    writeFileSync(faultPath, JSON.stringify({ ...fault, count: fault.count - 1 }));
  const active = fault && fault.count !== 0 ? fault : null;
  appendFileSync(
    path.join(root, 'launches.jsonl'),
    `${JSON.stringify({ at: Date.now(), pid: process.ppid, args, fault: active?.mode ?? null })}\n`
  );
  if (active?.mode === 'slow') await sleep(active.ms);
  if (active?.mode === 'crash') {
    if (active.ms) await sleep(active.ms);
    process.stderr.write(active.stderr ?? 'fatal: injected startup failure\n');
    process.exitCode = active.code ?? 70;
  }
}
