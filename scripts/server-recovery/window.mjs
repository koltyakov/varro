// One Varro window: a separate process hosting the real server lifecycle and implicit-start code.
import { errorHub } from '../../src/extension/error-hub';
import { OpenCodeServer } from '../../src/extension/server';
import { SidebarProviderRuntime } from '../../src/extension/sidebar-provider-runtime';
import { editor } from './vscode-stub.mjs';

const send = (message) => {
  if (process.connected) process.send({ at: Date.now(), ...message });
};
editor.notify = (level, message) => send({ type: 'notification', level, message });
editor.log = (line) => send({ type: 'log', line });

const port = process.env.VARRO_RECOVERY_PORT;
const server = new OpenCodeServer(
  port ? Number(port) : 'auto',
  true,
  process.env.VARRO_RECOVERY_COMMAND
);
const runtime = new SidebarProviderRuntime(
  server,
  { removeSessions() {} },
  { cleanupExpired: async () => [], isHidden: () => false, list: () => [] },
  60_000
);
void errorHub;
server.on('status', (status) => send({ type: 'status', status }));

// The webview keeps polling while it is open, and every request starts the server if needed.
let polling = false;
async function poll() {
  while (polling) {
    try {
      if (server.status.state !== 'running') await runtime.ensureServerStarted();
      await server.request('GET', '/session');
      send({ type: 'request', ok: true });
    } catch (error) {
      send({ type: 'request', ok: false, message: String(error?.message ?? error) });
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

const operations = {
  start: () => runtime.ensureServerStarted(),
  restart: () => server.restart(),
  disconnect: () => server.disconnect(),
  poll: async (enabled) => {
    if (enabled && !polling) {
      polling = true;
      void poll();
    } else polling = enabled;
  },
  setting: async ({ key, value }) => {
    editor.settings[key] = value;
  },
  info: async () => ({
    status: server.status,
    url: server.url,
    ownership: server.serverOwnership,
    pid: server.processManager.connectionIdentity?.pid ?? null,
  }),
  exit: async () => {
    await server.disconnect();
    setTimeout(() => process.exit(0), 50);
  },
};
process.on('message', async ({ id, operation, value }) => {
  try {
    send({ type: 'result', id, result: (await operations[operation](value)) ?? null });
  } catch (error) {
    send({ type: 'result', id, error: String(error?.message ?? error) });
  }
});
process.on('unhandledRejection', (error) =>
  send({ type: 'unhandled', message: String(error?.stack ?? error) })
);
send({ type: 'ready', pid: process.pid });
