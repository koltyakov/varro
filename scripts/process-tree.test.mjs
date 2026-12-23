import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import net from 'node:net';
import { test } from 'node:test';
import { promisify } from 'node:util';

const helper = new URL('process-tree.mjs', import.meta.url).href;
const runScript = (code) =>
  promisify(execFile)(process.execPath, ['--input-type=module', '-e', code], { timeout: 10_000 });

test('a finished command exits with its own result despite a leaked socket', async () => {
  const sockets = [];
  const server = net.createServer((socket) => {
    // Windows resets the connection when the command exits.
    socket.on('error', () => {});
    sockets.push(socket);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const failure = await runScript(`
      import net from 'node:net';
      import { exitAfterWork } from ${JSON.stringify(helper)};
      net.connect(${String(server.address().port)}, '127.0.0.1');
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
    await new Promise((resolve) => server.close(resolve));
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
