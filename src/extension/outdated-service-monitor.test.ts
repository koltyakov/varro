/* oxlint-disable anti-slop/no-module-mocking -- The monitor's logger requires a VS Code extension host. */
import { chmod, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Info, StopOptions } from '@opencode/client/service';

vi.mock('./logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  inspectSharedService,
  OutdatedServiceMonitor,
  type ConnectedServer,
  type OutdatedServiceMonitorDependencies,
} from './outdated-service-monitor';

const VARRO_SERVER: ConnectedServer = {
  url: 'http://127.0.0.1:61838',
  pid: 26746,
  attachOnly: false,
};
const STALE: Info = {
  id: '4cbfbc1b-cd08-47d3-9988-869ac439d0ee',
  version: '2.4.6',
  url: 'http://127.0.0.1:49374',
  pid: 30965,
  password: 'registry-secret',
};

let root: string;
let registryFile: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'varro-outdated-service-'));
  registryFile = join(root, 'opencode', 'service.json');
  await writeRegistry(STALE);
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});

async function writeRegistry(info: Info | Record<string, string | number>, mode = 0o600) {
  const { mkdir } = await import('node:fs/promises');
  await mkdir(join(root, 'opencode'), { recursive: true });
  await writeFile(registryFile, JSON.stringify(info), { mode });
  await chmod(registryFile, mode);
}

function serverFetch(options: { version?: string; pid?: number; active?: unknown } = {}) {
  return vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    const authorization = new Headers(init?.headers).get('authorization');
    if (authorization !== `Basic ${Buffer.from('opencode:registry-secret').toString('base64')}`)
      return new Response('unauthorized', { status: 401 });
    if (url.pathname === '/api/info')
      return Response.json({
        version: options.version ?? '2.4.6',
        pid: options.pid ?? STALE.pid,
      });
    if (url.pathname === '/api/session/active')
      return Response.json({ data: options.active ?? {} });
    return new Response('not found', { status: 404 });
  });
}

function inspect(overrides: Partial<Parameters<typeof inspectSharedService>[0]> = {}) {
  return inspectSharedService({
    readInstalledCliVersion: async () => 'opencode 2.5.1',
    connectedServer: () => VARRO_SERVER,
    registryFile,
    usesDefaultDatabase: true,
    fetch: serverFetch(),
    isProcessAlive: () => true,
    ...overrides,
  });
}

describe('inspectSharedService', () => {
  it('reports a registered service older than the installed CLI', async () => {
    const fetchMock = serverFetch();
    await expect(inspect({ fetch: fetchMock })).resolves.toMatchObject({
      state: 'outdated',
      installedVersion: '2.5.1',
      service: { key: STALE.id, version: '2.4.6', pid: 30965, url: STALE.url, registryFile },
    });
    // Credentials go only to the registered loopback URL.
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      new URL('/api/info', STALE.url),
      expect.anything()
    );
  });

  it('uses the version the server reports over the registration', async () => {
    await expect(inspect({ fetch: serverFetch({ version: '2.5.1' }) })).resolves.toMatchObject({
      state: 'current',
      service: { version: '2.5.1' },
    });
  });

  it('treats a missing registration, a dead process, or a reused PID as no service', async () => {
    await expect(inspect({ isProcessAlive: () => false })).resolves.toEqual({ state: 'none' });
    await expect(inspect({ fetch: serverFetch({ pid: 4242 }) })).resolves.toEqual({
      state: 'none',
    });
    await rm(registryFile);
    await expect(inspect()).resolves.toEqual({ state: 'none' });
  });

  it("does not report Varro's own connected server", async () => {
    const fetchMock = serverFetch();
    await expect(
      inspect({
        fetch: fetchMock,
        connectedServer: () => ({ url: STALE.url, pid: STALE.pid, attachOnly: false }),
      })
    ).resolves.toEqual({ state: 'none' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [{ usesDefaultDatabase: false }, 'Varro uses a custom OpenCode database'],
    [
      { connectedServer: () => ({ ...VARRO_SERVER, attachOnly: true }) },
      'Varro is attached to an external server',
    ],
    [{ readInstalledCliVersion: async () => null }, 'OpenCode CLI version is unknown'],
    [{ fetch: vi.fn(async () => Promise.reject(new Error('refused'))) }, 'did not respond'],
  ])('skips the check when it cannot be trusted: %#', async (overrides, reason) => {
    const result = await inspect(overrides);
    expect(result).toMatchObject({ state: 'unchecked' });
    expect(result.state === 'unchecked' && result.reason).toContain(reason);
  });

  it('never sends registry credentials to a non-loopback URL', async () => {
    await writeRegistry({ ...STALE, url: 'http://example.com:49374' });
    const fetchMock = serverFetch();
    await expect(inspect({ fetch: fetchMock })).resolves.toMatchObject({ state: 'unchecked' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')(
    'rejects shared, symlinked, or malformed registrations',
    async () => {
      const fetchMock = serverFetch();
      await writeRegistry(STALE, 0o644);
      await expect(inspect({ fetch: fetchMock })).resolves.toMatchObject({
        state: 'unchecked',
        reason: expect.stringContaining('not private'),
      });

      await writeRegistry({ ...STALE, pid: -1 });
      await expect(inspect({ fetch: fetchMock })).resolves.toMatchObject({
        state: 'unchecked',
        reason: expect.stringContaining('malformed'),
      });

      const target = join(root, 'elsewhere.json');
      await writeFile(target, JSON.stringify(STALE), { mode: 0o600 });
      await rm(registryFile);
      await symlink(target, registryFile);
      await expect(inspect({ fetch: fetchMock })).resolves.toMatchObject({
        state: 'unchecked',
        reason: expect.stringContaining('not a regular file'),
      });
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );
});

function monitorDeps(overrides: Partial<OutdatedServiceMonitorDependencies> = {}) {
  let alive = true;
  const mocks = {
    showWarning: vi.fn(
      async (_message: string, ..._items: string[]): Promise<string | undefined> => undefined
    ),
    showInformation: vi.fn(
      async (_message: string, ..._items: string[]): Promise<string | undefined> => undefined
    ),
    openDetails: vi.fn(async () => undefined),
    disableWarnings: vi.fn(async () => undefined),
    stopService: vi.fn(async (_options?: StopOptions) => {
      alive = false;
    }),
  };
  const deps: OutdatedServiceMonitorDependencies = {
    readInstalledCliVersion: async () => '2.5.1',
    connectedServer: () => VARRO_SERVER,
    registryFile,
    usesDefaultDatabase: true,
    fetch: serverFetch(),
    isProcessAlive: () => alive,
    onServerRunning: () => () => undefined,
    isServerRunning: () => false,
    warningsEnabled: () => true,
    showError: async () => undefined,
    watchRegistry: () => ({ dispose: () => undefined }),
    noticeDirectory: join(root, 'notices'),
    ...mocks,
    ...overrides,
  };
  return { deps, ...mocks };
}

describe('OutdatedServiceMonitor', () => {
  it('announces an outdated server once per process across windows', async () => {
    const first = monitorDeps();
    const second = monitorDeps();
    await new OutdatedServiceMonitor(first.deps).checkAndAnnounce();
    await new OutdatedServiceMonitor(second.deps).checkAndAnnounce();

    expect(first.showWarning).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('outdated OpenCode server 2.4.6 (PID 30965)'),
      'Stop Server',
      'Show Details',
      "Don't Show Again"
    );
    expect(second.showWarning).not.toHaveBeenCalled();
    expect(await readdir(join(root, 'notices'))).toEqual([`${STALE.id}.json`]);
  });

  it('stays quiet when warnings are off or for About refreshes, but still reports state', async () => {
    const disabled = monitorDeps({ warningsEnabled: () => false });
    const monitor = new OutdatedServiceMonitor(disabled.deps);
    await monitor.checkAndAnnounce();
    expect(disabled.showWarning).not.toHaveBeenCalled();
    expect(monitor.snapshot()).toMatchObject({ state: 'outdated' });

    const about = monitorDeps();
    await expect(new OutdatedServiceMonitor(about.deps).refresh()).resolves.toMatchObject({
      state: 'outdated',
    });
    expect(about.showWarning).not.toHaveBeenCalled();
  });

  it.each([
    ['Show Details', 'openDetails'],
    ["Don't Show Again", 'disableWarnings'],
  ] as const)('handles the %s action', async (choice, handler) => {
    const view = monitorDeps();
    view.showWarning.mockResolvedValue(choice);
    await new OutdatedServiceMonitor(view.deps).checkAndAnnounce();
    await vi.waitFor(() => expect(view[handler]).toHaveBeenCalledOnce());
    expect(view.stopService).not.toHaveBeenCalled();
  });

  it('stops an idle outdated server through the registration it was found in', async () => {
    const view = monitorDeps();
    const monitor = new OutdatedServiceMonitor(view.deps);
    await monitor.refresh();
    await expect(monitor.stopFromUser()).resolves.toMatchObject({ kind: 'stopped' });
    expect(view.stopService).toHaveBeenCalledExactlyOnceWith({ file: registryFile });
    expect(view.showInformation).toHaveBeenCalledWith(
      expect.stringContaining('Stopped OpenCode server 2.4.6 (PID 30965)')
    );
    expect(monitor.snapshot()).toEqual({ state: 'none' });
  });

  it('refuses to stop a server with active sessions and explains why', async () => {
    const view = monitorDeps({ fetch: serverFetch({ active: { ses_one: {}, ses_two: {} } }) });
    view.showWarning.mockResolvedValue('Open About');
    await expect(new OutdatedServiceMonitor(view.deps).stopFromUser()).resolves.toMatchObject({
      kind: 'busy',
      activeSessions: 2,
    });
    expect(view.stopService).not.toHaveBeenCalled();
    expect(view.showWarning).toHaveBeenCalledWith(
      expect.stringContaining('was not stopped because it still has 2 active sessions'),
      'Open About'
    );
    expect(view.openDetails).toHaveBeenCalledOnce();
  });

  it('refuses to stop when it cannot confirm the server is idle', async () => {
    const base = serverFetch();
    const view = monitorDeps({
      fetch: vi.fn(async (input: URL | RequestInfo, init?: RequestInit) =>
        new URL(String(input)).pathname === '/api/session/active'
          ? new Response('busy', { status: 503 })
          : base(input, init)
      ),
    });
    await expect(new OutdatedServiceMonitor(view.deps).stopFromUser()).resolves.toMatchObject({
      kind: 'busy',
      activeSessions: null,
    });
    expect(view.stopService).not.toHaveBeenCalled();
    expect(view.showWarning).toHaveBeenCalledWith(
      expect.stringContaining('could not confirm it is idle'),
      'Open About'
    );
  });

  it('does nothing when the detected server was replaced before the stop', async () => {
    const view = monitorDeps();
    const monitor = new OutdatedServiceMonitor(view.deps);
    await monitor.refresh();
    await writeRegistry({ ...STALE, id: 'replacement-service', pid: 40000 });
    view.deps.fetch = serverFetch({ pid: 40000 });
    await expect(monitor.stopFromUser()).resolves.toEqual({ kind: 'changed' });
    expect(view.stopService).not.toHaveBeenCalled();
  });

  it('checks in the background after the server starts running', async () => {
    vi.useFakeTimers();
    let listener: (() => void) | undefined;
    const view = monitorDeps({
      onServerRunning: (next) => {
        listener = next;
        return () => undefined;
      },
    });
    const monitor = new OutdatedServiceMonitor(view.deps);
    monitor.start();
    expect(monitor.snapshot()).toMatchObject({ state: 'unchecked' });
    listener?.();
    await vi.advanceTimersByTimeAsync(OutdatedServiceMonitor.STARTUP_DELAY_MS);
    await vi.waitFor(() => expect(view.showWarning).toHaveBeenCalledOnce());
    expect(monitor.snapshot()).toMatchObject({ state: 'outdated' });
    monitor.dispose();
  });
});
