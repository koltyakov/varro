import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import {
  ProcessTree,
  isLinuxOrphanOwned,
  processMarker,
  processSnapshot,
} from './process-tree.mjs';

const helper = new URL('process-tree.mjs', import.meta.url).href;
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
      const row = (await processSnapshot()).find(({ pid }) => pid === child.pid);
      const orphan = { ...row, ppid: 1, start: 10_000 };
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

// A systemd user manager, or any other child subreaper above the runner, adopts orphans before PID 1.
// Node cannot call prctl(PR_SET_CHILD_SUBREAPER) itself.
const PRCTL = { x64: 157, arm64: 167 }[process.arch];
const SUBREAPER = `
  syscall(${String(PRCTL)}, 36, 1, 0, 0, 0) == 0 or die "prctl failed";
  exit(system(@ARGV) >> 8);
`;

test(
  'Linux cleanup finds only marked orphans adopted by a subreaper above the runner',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const perl = await promisify(execFile)('perl', ['-v']).catch(() => null);
    if (!perl || !PRCTL) return t.skip('perl on x64 or arm64 is needed to become a subreaper');
    const runner = `
      import assert from 'node:assert/strict';
      import { spawn } from 'node:child_process';
      import { once } from 'node:events';
      import { ProcessTree, processMarker, processSnapshot } from ${JSON.stringify(helper)};

      const marker = processMarker();
      const startedAt = Date.now();
      const sleeper = "setTimeout(() => {}, 15000)";
      const launch = async (env) => {
        const child = spawn(process.execPath, ['-e', \`
          const child = require('node:child_process').spawn(process.execPath, ['-e', \${JSON.stringify(sleeper)}], { detached: true, stdio: 'ignore' });
          console.log(child.pid);
          child.unref();
        \`], { detached: true, env, stdio: ['ignore', 'pipe', 'inherit'] });
        let output = '';
        child.stdout.on('data', (chunk) => { output += chunk; });
        await once(child, 'close');
        return { root: child.pid, orphan: Number(output) };
      };
      const find = async (pid) => (await processSnapshot()).find((row) => row.pid === pid && !row.zombie);
      const owned = await launch({ ...process.env, [marker]: '1' });
      const unrelated = await launch({ ...process.env, [processMarker()]: '1' });
      // Marked, but still the child of a live process outside the runner's ancestry.
      const holder = spawn(process.execPath, ['-e', \`
        const child = require('node:child_process').spawn(process.execPath, ['-e', \${JSON.stringify(sleeper)}], { env: { ...process.env, \${marker}: '1' }, stdio: 'ignore' });
        console.log(child.pid);
      \`], { stdio: ['ignore', 'pipe', 'inherit'] });
      const held = Number(String((await once(holder.stdout, 'data'))[0]));
      try {
        assert.equal((await find(owned.orphan)).ppid, process.ppid);
        assert.equal((await find(unrelated.orphan)).ppid, process.ppid);
        await new ProcessTree(owned.root, { marker, startedAt }).stop();
        assert.equal(await find(owned.orphan), undefined, 'the adopted orphan survived');
        assert.ok(await find(unrelated.orphan), 'an unrelated orphan was stopped');
        assert.ok(await find(held), 'a child of an unrelated live process was stopped');
      } finally {
        for (const pid of [owned.orphan, unrelated.orphan, held, holder.pid]) {
          try { process.kill(pid, 'SIGKILL'); } catch {}
        }
      }
    `;
    await promisify(execFile)(
      'perl',
      ['-e', SUBREAPER, process.execPath, '--input-type=module', '-e', runner],
      { timeout: 40_000 }
    );
  }
);

test('Linux orphan ownership requires the same process, exact marker and runner cgroup', async () => {
  const proc = await mkdtemp(path.join(os.tmpdir(), 'varro-proc-'));
  const marker = processMarker();
  const row = { ...server, ticks: '5000' };
  const cgroup = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/worker.service\n';
  const stat = (ticks) =>
    `102 (odd) name) S 1745 102 102 ${Array(15).fill('0').join(' ')} ${ticks} 0 0\n`;
  const write = async (files) => {
    for (const [file, content] of Object.entries(files)) {
      await writeFile(path.join(proc, file), content);
    }
  };
  const valid = {
    'self/cgroup': cgroup,
    '102/cgroup': cgroup,
    '102/stat': stat(5000),
    '102/environ': `HOME=/home/user\0${marker}=1\0`,
  };
  try {
    await mkdir(path.join(proc, 'self'));
    await mkdir(path.join(proc, '102'));
    await write(valid);
    assert.equal(isLinuxOrphanOwned(row, marker, proc), true);
    for (const [reason, change] of Object.entries({
      'PID was reused': { '102/stat': stat(5001) },
      // A user manager can import the marker and pass it to services it starts later.
      'a service manager started it': { '102/cgroup': '0::/user.slice/other.service\n' },
      'marker belongs to another run': { '102/environ': `${processMarker()}=1\0` },
      'marker is only part of a value': { '102/environ': `NOTE=x ${marker}=1 y\0` },
    })) {
      await write({ ...valid, ...change });
      assert.equal(isLinuxOrphanOwned(row, marker, proc), false, reason);
    }
    await write(valid);
    assert.equal(isLinuxOrphanOwned(server, marker, proc), false, 'identity is unknown');
    await rm(path.join(proc, '102'), { recursive: true });
    assert.equal(isLinuxOrphanOwned(row, marker, proc), false, 'process exited');
  } finally {
    await rm(proc, { recursive: true, force: true });
  }
});

test(
  'Linux rechecks process identity immediately before SIGKILL',
  { skip: process.platform !== 'linux' },
  async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
      detached: true,
    });
    await once(child, 'spawn');
    const closed = once(child, 'close');
    try {
      const row = (await processSnapshot()).find(({ pid }) => pid === child.pid);
      // The snapshots describe an earlier process that had this PID.
      const stale = { ...row, ticks: String(Number(row.ticks) - 1) };
      const snapshots = [[stale], [stale]];
      await new ProcessTree(child.pid, { snapshot: async () => snapshots.shift() ?? [] }).stop();
      const current = (await processSnapshot()).find(({ pid }) => pid === child.pid);
      assert.equal(current?.ticks, row.ticks);
      assert.equal(current.zombie, false);
    } finally {
      child.kill('SIGKILL');
      await closed;
    }
  }
);

test('keeps a process and finds its children when its displayed start time shifts', async () => {
  const { tree, state } = fixture();
  const exact = { ...server, ticks: '5000' };
  state.rows = [parent, exact];
  await tree.sample();
  state.rows = [
    { ...exact, ppid: 1, start: exact.start - 100 },
    { ...exact, pid: 103, ppid: exact.pid, start: exact.start - 50, ticks: '5001' },
  ];
  await tree.stop();
  assert.deepEqual(state.signals.toSorted(), [102, 103]);
});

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
