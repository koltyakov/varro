import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { ProcessTree, processMarker } from './process-tree.mjs';

const parent = { pid: 101, ppid: process.pid, group: 101, start: 100, command: 'runner' };
const server = { pid: 102, ppid: 101, group: 102, start: 200, command: 'sleeping-server' };

function fixture() {
  const state = { rows: [parent, server], signals: [] };
  const tree = new ProcessTree(parent.pid, {
    snapshot: async () => state.rows,
    signal: (pid) => {
      state.signals.push(pid);
      if (state.afterSignal) state.rows = state.afterSignal;
      if (state.error) throw state.error;
      state.rows = state.rows.filter((row) => row.pid !== pid);
    },
  });
  return { tree, state };
}

test('remembers a reparented server and discovers its new children after the runner exits', async () => {
  const { tree, state } = fixture();
  await tree.sample();
  state.rows = [
    { ...server, ppid: 1 },
    { ...server, pid: 103, ppid: server.pid },
    { ...server, pid: 104, ppid: 1 },
  ];
  await tree.stop();
  assert.deepEqual(state.signals.toSorted(), [102, 103]);
});

test(
  'Linux orphan discovery tolerates two rounded timestamps and still requires the run marker',
  {
    skip: process.platform !== 'linux',
  },
  async () => {
    const marker = processMarker();
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
      env: { ...process.env, [marker]: '1' },
    });
    await once(child, 'spawn');
    try {
      const orphan = { ...server, pid: child.pid, ppid: 1, start: 10_000 };
      const options = { startedAt: 11_999, snapshot: async () => [orphan] };
      const other = new ProcessTree(parent.pid, { ...options, marker: processMarker() });
      await other.sample(true);
      assert.deepEqual(await other.remaining(), []);
      const tree = new ProcessTree(parent.pid, { ...options, marker });
      await tree.sample(true);
      assert.deepEqual(await tree.remaining(), [orphan]);
    } finally {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
  }
);

test('never signals reused PIDs, changed groups or descendants of a replacement', async () => {
  const { tree, state } = fixture();
  await tree.sample();
  state.rows = [
    { ...parent, start: 300 },
    { ...server, group: 105 },
    { ...server, pid: 106, start: 400 },
  ];
  await tree.stop();
  assert.deepEqual(state.signals, []);
});

test('EPERM or ESRCH without a live survivor is harmless, including zombies', async () => {
  for (const code of ['EPERM', 'ESRCH']) {
    const { tree, state } = fixture();
    await tree.sample();
    state.error = Object.assign(new Error(`kill ${code}`), { code });
    state.afterSignal = [{ ...parent, zombie: true }];
    await tree.stop();
    assert.ok(state.signals.length);
  }
});

test('reports the PID, command and signal error only for a confirmed survivor', async () => {
  const { tree, state } = fixture();
  await tree.sample();
  state.rows = [{ ...server, ppid: 1 }];
  state.error = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
  await assert.rejects(tree.stop(), /102.*sleeping-server.*EPERM/);
});

const helper = new URL('process-tree.mjs', import.meta.url).href;
const runScript = (code) =>
  promisify(execFile)(process.execPath, ['--input-type=module', '-e', code], { timeout: 10_000 });

test('a finished command exits with its own result despite a leaked socket', async () => {
  const sockets = [];
  const listener = net.createServer((socket) => {
    // Windows resets the connection when the command exits.
    socket.on('error', () => {});
    sockets.push(socket);
  });
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  try {
    const failure = await runScript(`
      import net from 'node:net';
      import { exitAfterWork } from ${JSON.stringify(helper)};
      net.connect(${String(listener.address().port)}, '127.0.0.1');
      process.exitCode = 3;
      exitAfterWork(200);
    `).then(
      () => assert.fail('the exit code was lost'),
      (error) => error
    );
    assert.equal(failure.code, 3);
    assert.match(failure.stderr, /open handle/);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => listener.close(resolve));
  }
});

test('a clean exit is not delayed', async () => {
  const startedAt = Date.now();
  const { stderr } = await runScript(
    `import { exitAfterWork } from ${JSON.stringify(helper)}; exitAfterWork(60_000);`
  );
  assert.equal(stderr, '');
  assert.ok(Date.now() - startedAt < 9_000);
});
