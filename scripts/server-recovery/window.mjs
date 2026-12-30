// One Varro window: a separate process hosting the real server lifecycle and implicit-start code.
import { OpenCodeServer } from '../../src/extension/server';
import { SidebarProviderRuntime } from '../../src/extension/sidebar-provider-runtime';
import { isSameWorkspacePath } from '../../src/shared/workspace-path';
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
server.on('status', (status) => send({ type: 'status', status }));

// The webview keeps polling while it is open, and every request starts the server if needed.
const requests = { enabled: false };
async function poll() {
  while (requests.enabled) {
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
  restart: (options) => server.restart(options ?? {}),
  disconnect: () => server.disconnect(),
  poll: async (enabled) => {
    const start = enabled && !requests.enabled;
    requests.enabled = enabled;
    if (start) void poll();
  },
  // Windows reads every project's sessions and narrows them by path, as the session list does.
  sessions: async () =>
    (await server.request('GET', '/session'))
      .map(({ id, directory }) => ({ id, directory }))
      .filter(({ directory }) => isSameWorkspacePath(directory, process.cwd())),
  chat: async (text) => {
    const session = await server.request('POST', '/session', { title: 'Shared server fixture' });
    await server.request('POST', `/session/${session.id}/prompt_async`, {
      model: { providerID: 'fixture', modelID: 'fixture' },
      parts: [{ type: 'text', text }],
    });
    return { id: session.id, directory: session.directory };
  },
  reply: async ({ id, directory }) => {
    const [statuses, messages] = await Promise.all([
      server.request('GET', '/session/status', undefined, { directory }),
      server.request('GET', `/session/${id}/message`, undefined, { directory }),
    ]);
    const { info, parts } = messages.find((message) => message.info.role === 'assistant') ?? {};
    return {
      busy: ['busy', 'retry'].includes(statuses[id]?.type),
      error: info?.error?.name ?? null,
      finish: info?.finish ?? null,
      text: (parts ?? []).map((part) => (part.type === 'text' ? part.text : '')).join(''),
    };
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
async function answer({ id, operation, value }) {
  try {
    send({ type: 'result', id, result: (await operations[operation](value)) ?? null });
  } catch (error) {
    send({ type: 'result', id, error: String(error?.message ?? error) });
  }
}
process.on('message', (message) => void answer(message));
process.on('unhandledRejection', (error) =>
  send({ type: 'unhandled', message: String(error?.stack ?? error) })
);
send({ type: 'ready', pid: process.pid });
