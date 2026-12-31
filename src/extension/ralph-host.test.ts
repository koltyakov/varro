/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/no-conditional-empty-object-spread, anti-slop/no-known-value-widening, anti-slop/no-module-mocking, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- These host tests deliberately model malformed protocol messages, partial extension services, and private run state. */
import { EventEmitter } from 'events';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { RalphConfig, RalphRun } from '../shared/ralph';
import type { RalphStatePayload } from '../shared/protocol';
import type { Persistence } from '../shared/persistence';
import { isSameWorkspacePath } from '../shared/workspace-path';

const mocks = vi.hoisted(() => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('./logger', () => ({ logger: mocks.logger }));

import { HostRalphStore, RalphHost } from './ralph-host';
import type { OpenCodeServer } from './server';

const RALPH_RUNS_KEY = 'varro.ralph.runs';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

// Host work settles within a few event-loop turns; poll often instead of at the 50 ms default.
// On the fake clock, `vi.waitFor` would advance timers synchronously, firing zero-delay server
// events before the host's pending microtasks run; step the clock asynchronously instead.
async function settle(assertion: () => void): Promise<void> {
  if (!vi.isFakeTimers()) return vi.waitFor(assertion, { interval: 5 });
  for (let step = 0; ; step += 1) {
    try {
      assertion();
      return;
    } catch (error) {
      if (step >= 200) throw error;
    }
    await vi.advanceTimersByTimeAsync(5);
  }
}
// Tests that assert what must still hold after an outcome run on a fake clock from their start,
// so late work the host schedules (stale updates, extra broadcasts, delayed prompts) is released
// by `passLateWorkWindow()` before the final checks instead of by a real sleep.
function useLateWorkClock() {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
}
const passLateWorkWindow = () => vi.advanceTimersByTimeAsync(50);

/**
 * Waits for a run to reach a terminal status and for its loop to be released, then checks that
 * the status still holds after the late-work window. Requires `useLateWorkClock()`.
 */
async function settleTerminalRun(
  host: RalphHost,
  managerSessionId: string,
  status: 'done' | 'failed'
) {
  await settle(() => expect(host.getStatePayload().runs[managerSessionId]?.status).toBe(status));
  await settle(() => expect(host.getStatePayload().activeIds).toEqual([]));
  await passLateWorkWindow();
  expect(host.getStatePayload().runs[managerSessionId]?.status).toBe(status);
}

function requestPath(path: string): string {
  return new URL(path, 'http://localhost').pathname;
}

function requestDirectory(path: string): string | null {
  return new URL(path, 'http://localhost').searchParams.get('directory');
}

function expectScopedRequest(
  server: FakeServer,
  method: string,
  path: string,
  workspaceDirectory = '/workspace'
): void {
  expect(
    server.request.mock.calls.some(
      ([requestMethod, requestUrl]) =>
        requestMethod === method &&
        requestPath(requestUrl as string) === path &&
        requestDirectory(requestUrl as string) === workspaceDirectory
    )
  ).toBe(true);
}

function createMemoryPersistence() {
  const storage = new Map<string, unknown>();
  const persistence: Persistence = {
    get: <T>(key: string) => storage.get(key) as T | undefined,
    set: (key, value) => {
      storage.set(key, JSON.parse(JSON.stringify(value)));
    },
    remove: (key) => {
      storage.delete(key);
    },
  };
  return { persistence, storage };
}

function createStaticPersistence(value: unknown): Persistence {
  return {
    get: <T>() => value as T | undefined,
    set: () => undefined,
    remove: () => undefined,
  };
}

function createConfig(overrides: Partial<RalphConfig> = {}): RalphConfig {
  return {
    managerSessionId: 'manager-1',
    workspaceDirectory: '/workspace',
    planDocPath: 'RALPH.md',
    iterations: 1,
    promptTemplate: 'Prompt',
    permissionMode: 'full',
    model: null,
    agent: null,
    createdAt: 100,
    ...overrides,
  };
}

class FakeServer extends EventEmitter {
  request = vi.fn(async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const url = new URL(path, 'http://localhost');
    const pathname = url.pathname;
    const directory = url.searchParams.get('directory') || undefined;
    if (method === 'POST' && pathname === '/session') {
      this.sessionCount += 1;
      return { id: `child-${this.sessionCount}` };
    }
    if (method === 'PATCH') return {};
    if (method === 'POST' && pathname.endsWith('/prompt_async')) {
      const sessionID = decodeURIComponent(pathname.split('/')[2] || '');
      const messageID = (body as { messageID?: unknown } | undefined)?.messageID;
      setTimeout(() => {
        this.emit('event', {
          directory,
          payload: {
            type: 'session.next.prompt.admitted',
            properties: {
              sessionID,
              ...(typeof messageID === 'string' ? { messageID } : {}),
            },
          },
        });
        this.emit('event', {
          directory,
          payload: {
            type: 'message.updated',
            properties: {
              info: {
                id: `assistant-${String(messageID)}`,
                sessionID,
                role: 'assistant',
                parentID: messageID,
                time: { created: 1, completed: 2 },
              },
            },
          },
        });
        this.emit('event', {
          directory,
          payload: { type: 'session.idle', properties: { sessionID } },
        });
      }, 0);
      return {};
    }
    if (method === 'POST' && pathname.endsWith('/abort')) return {};
    if (method === 'GET' && pathname === '/session/status') {
      return Object.fromEntries(
        Array.from({ length: this.sessionCount }, (_, index) => [
          `child-${index + 1}`,
          { type: 'busy' },
        ])
      );
    }
    if (method === 'GET' && pathname === '/session') return [];
    if (method === 'GET' && pathname.endsWith('/message')) {
      return [
        {
          info: { role: 'assistant' },
          parts: [{ type: 'text', text: 'All good.\nlint: PASS\ntest: PASS' }],
        },
      ];
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  });

  private sessionCount = 0;
}

function pausedRun(config: RalphConfig, overrides: Partial<RalphRun> = {}): RalphRun {
  return {
    config,
    status: 'paused',
    currentIteration: 0,
    iterations: [],
    updatedAt: 1,
    ...overrides,
  };
}

function syncLegacyRun(host: ReturnType<typeof createHost>['host'], config: RalphConfig) {
  host.handleMessage({
    type: 'ralph/sync',
    payload: { legacyRuns: { [config.managerSessionId]: pausedRun(config) } },
  });
}

function createHost(options?: {
  persistence?: Persistence;
  readFile?: (path: string, options?: unknown) => Promise<string | null>;
  getOpenWorkspaceRoot?: (path: string) => string | null;
  ensureServerStarted?: () => Promise<unknown>;
  settleSessionRules?: (sessionID: string) => Promise<boolean>;
}) {
  const server = new FakeServer();
  const { persistence } = options?.persistence
    ? { persistence: options.persistence }
    : createMemoryPersistence();
  const broadcasts: RalphStatePayload[] = [];
  const ensureServerStarted = vi.fn(options?.ensureServerStarted ?? (async () => {}));
  const host = new RalphHost({
    server: server as unknown as Pick<OpenCodeServer, 'request' | 'on' | 'off'>,
    contextProvider: {
      readFile: options?.readFile ?? (async () => '# Plan\n- [x] all done'),
      getOpenWorkspaceRoot: options?.getOpenWorkspaceRoot ?? ((path) => path),
    },
    persistence,
    ensureServerStarted,
    broadcastState: (payload) => broadcasts.push(payload),
    settleSessionRules: options?.settleSessionRules ?? (async () => false),
  });
  return { host, server, persistence, broadcasts, ensureServerStarted };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('HostRalphStore', () => {
  it('persists every mutation and reloads runs from persistence', async () => {
    const { persistence, storage } = createMemoryPersistence();
    const onChange = vi.fn();
    const store = new HostRalphStore(persistence, onChange);
    const config = createConfig();

    store.startRun(config);
    store.setStatus(config.managerSessionId, 'paused');
    await store.flush();

    expect(onChange).toHaveBeenCalledTimes(2);
    const persisted = storage.get(RALPH_RUNS_KEY) as Record<string, RalphRun>;
    expect(persisted[config.managerSessionId]?.status).toBe('paused');

    const reloaded = new HostRalphStore(persistence, vi.fn());
    expect(reloaded.getRun(config.managerSessionId)?.status).toBe('paused');
  });

  it('migrates removed edit-mode runs to default', async () => {
    const { persistence, storage } = createMemoryPersistence();
    const store = new HostRalphStore(persistence, vi.fn());
    const config = createConfig();
    store.startRun(config);
    await store.flush();
    const persisted = storage.get(RALPH_RUNS_KEY) as Record<string, RalphRun>;
    Object.assign(persisted[config.managerSessionId]!.config, { permissionMode: 'edits' });

    const reloaded = new HostRalphStore(persistence, vi.fn());

    expect(reloaded.getRun(config.managerSessionId)?.config.permissionMode).toBe('default');
  });

  it('round-trips every persisted iteration recovery phase', async () => {
    const { persistence } = createMemoryPersistence();
    const store = new HostRalphStore(persistence, vi.fn());
    const phases = ['primary', 'verification', 'repair'] as const;

    for (const [index, phase] of phases.entries()) {
      const config = createConfig({ managerSessionId: `manager-${phase}`, iterations: 3 });
      store.startRun(config);
      store.upsertIteration(config.managerSessionId, {
        index: index + 1,
        childSessionId: `child-${phase}`,
        status: 'running',
        phase,
        startedAt: 100 + index,
        endedAt: null,
        filesChanged: [],
        verification: {},
        ...(phase === 'repair' ? { repairSessionIds: ['repair-1'] } : {}),
      });
    }
    await store.flush();

    const reloaded = new HostRalphStore(persistence, vi.fn());
    expect(
      phases.map((phase) => reloaded.getRun(`manager-${phase}`)?.iterations[0]?.phase)
    ).toEqual(phases);
  });

  it('round-trips repair evidence and migrates skipped-only passes to unverified', async () => {
    const { persistence } = createMemoryPersistence();
    const store = new HostRalphStore(persistence, vi.fn());
    const config = createConfig({ iterations: 2 });
    store.startRun(config);
    store.upsertIteration(config.managerSessionId, {
      index: 1,
      childSessionId: 'child-1',
      status: 'failed',
      phase: 'verification',
      startedAt: 100,
      endedAt: 200,
      filesChanged: [],
      repairSessionIds: ['repair-1'],
      verification: { lint: 'fail' },
      verificationEvidence: {
        lint: {
          sessionId: 'repair-1',
          messageId: 'msg-1',
          partId: 'part-1',
          command: 'npm run lint',
          exitCode: 2,
          reportedVerdict: 'pass',
        },
      },
    });
    store.upsertIteration(config.managerSessionId, {
      index: 2,
      childSessionId: 'child-2',
      status: 'passed',
      startedAt: 300,
      endedAt: 400,
      filesChanged: [],
      verification: { lint: 'skipped' },
    });
    store.setStatus(config.managerSessionId, 'done', 'iteration_limit');
    await store.flush();
    const reloaded = new HostRalphStore(persistence, vi.fn());
    const run = reloaded.getRun(config.managerSessionId);
    expect(run?.iterations[0]?.verificationEvidence?.lint).toMatchObject({
      sessionId: 'repair-1',
      exitCode: 2,
      reportedVerdict: 'pass',
    });
    expect(run?.iterations[1]?.status).toBe('unverified');
    expect(run?.status).toBe('incomplete');
  });

  it('coalesces delayed persistence writes and flushes the latest snapshot', async () => {
    const writes: Array<Record<string, RalphRun>> = [];
    const releases: Array<() => void> = [];
    const persistence: Persistence = {
      get: () => undefined,
      set: (_key, value) =>
        new Promise<void>((resolve) => {
          writes.push(value as Record<string, RalphRun>);
          releases.push(resolve);
        }),
      remove: () => undefined,
    };
    const store = new HostRalphStore(persistence, vi.fn());
    const config = createConfig();

    store.startRun(config);
    store.setStatus(config.managerSessionId, 'paused');
    store.setStatus(config.managerSessionId, 'stopped');

    await settle(() => expect(writes).toHaveLength(1));
    expect(writes[0]?.[config.managerSessionId]?.status).toBe('running');
    releases.shift()?.();
    await settle(() => expect(writes).toHaveLength(2));
    expect(writes[1]?.[config.managerSessionId]?.status).toBe('stopped');
    releases.shift()?.();
    await store.flush();
  });

  it('continues persisting after a queued write rejects', async () => {
    let persisted: Record<string, RalphRun> | undefined;
    const persistence: Persistence = {
      get: () => undefined,
      set: vi
        .fn()
        .mockRejectedValueOnce(new Error('write failed'))
        .mockImplementation((_key, value) => {
          persisted = value as Record<string, RalphRun>;
        }),
      remove: () => undefined,
    };
    const store = new HostRalphStore(persistence, vi.fn());
    const config = createConfig();

    store.startRun(config);
    store.setStatus(config.managerSessionId, 'paused');

    await expect(store.flush()).resolves.toBeUndefined();
    expect(persistence.set).toHaveBeenCalledTimes(2);
    expect(persisted?.[config.managerSessionId]?.status).toBe('paused');
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to persist Ralph runs: write failed')
    );
  });

  it('ignores malformed persisted run containers', () => {
    const persistence = createStaticPersistence([]);

    const store = new HostRalphStore(persistence, vi.fn());

    expect(store.snapshot()).toEqual({});
    expect(store.getAllRuns()).toEqual([]);
  });

  it('filters malformed runs, mismatched IDs, and unsafe persisted keys', () => {
    const config = createConfig();
    const validRun = pausedRun(config);
    const stored = Object.create(null) as Record<string, unknown>;
    stored[config.managerSessionId] = validRun;
    stored.broken = { ...validRun, iterations: null };
    stored.mismatched = validRun;
    stored['constructor'] = {
      ...validRun,
      config: { ...config, managerSessionId: 'constructor' },
    };
    stored['__proto__'] = {
      ...validRun,
      config: { ...config, managerSessionId: '__proto__' },
    };
    stored['toString'] = {
      ...validRun,
      config: { ...config, managerSessionId: 'toString' },
    };
    const persistence = createStaticPersistence(stored);

    const store = new HostRalphStore(persistence, vi.fn());

    expect(store.snapshot()).toEqual({ [config.managerSessionId]: validRun });
    expect(Object.getPrototypeOf(store.snapshot())).toBe(Object.prototype);
    store.setStatus('toString', 'failed', 'iteration_error');
    expect(Object.prototype.hasOwnProperty.call(store.snapshot(), 'toString')).toBe(false);
  });

  it('normalizes empty persisted run and iteration notes as absent', () => {
    const config = createConfig();
    const persistence = createStaticPersistence({
      [config.managerSessionId]: {
        config,
        status: 'failed',
        stopReason: 'iteration_error',
        note: '',
        currentIteration: 1,
        iterations: [
          {
            index: 1,
            childSessionId: null,
            status: 'failed',
            startedAt: null,
            endedAt: 1,
            filesChanged: [],
            verification: {},
            note: '',
          },
        ],
        updatedAt: 1,
      },
    });

    const store = new HostRalphStore(persistence, vi.fn());
    const run = store.getRun(config.managerSessionId);

    expect(run?.status).toBe('failed');
    expect(run?.note).toBeUndefined();
    expect(run?.iterations[0]?.status).toBe('failed');
    expect(run?.iterations[0]?.note).toBeUndefined();
  });

  it('normalizes a legacy workspacePath into the persisted workspace identity', async () => {
    const { workspaceDirectory: _workspaceDirectory, ...legacyConfig } = createConfig();
    const { persistence, storage } = createMemoryPersistence();
    await persistence.set(RALPH_RUNS_KEY, {
      'manager-1': {
        config: { ...legacyConfig, workspacePath: '/workspace-a/' },
        status: 'paused',
        currentIteration: 0,
        iterations: [],
        updatedAt: 1,
      },
    });

    const store = new HostRalphStore(persistence, vi.fn());
    await store.flush();

    expect(store.getRun('manager-1')?.config.workspaceDirectory).toBe('/workspace-a');
    expect(
      (storage.get(RALPH_RUNS_KEY) as Record<string, RalphRun>)['manager-1']?.config
        .workspaceDirectory
    ).toBe('/workspace-a');
  });

  it('pauses a running legacy run whose workspace identity cannot be recovered', async () => {
    const { workspaceDirectory: _workspaceDirectory, ...legacyConfig } = createConfig();
    const { persistence, storage } = createMemoryPersistence();
    await persistence.set(RALPH_RUNS_KEY, {
      'manager-1': {
        config: legacyConfig,
        status: 'running',
        currentIteration: 0,
        iterations: [],
        updatedAt: 1,
      },
    });

    const store = new HostRalphStore(persistence, vi.fn());
    await store.flush();
    const run = store.getRun('manager-1');

    expect(run?.status).toBe('paused');
    expect(run?.config.workspaceDirectory).toBeNull();
    expect(run?.note).toContain('cannot be resumed safely');
    expect((storage.get(RALPH_RUNS_KEY) as Record<string, RalphRun>)['manager-1']).toEqual(run);
  });

  it('evicts the oldest terminal run at the run limit without evicting active runs', async () => {
    const { persistence } = createMemoryPersistence();
    const store = new HostRalphStore(persistence, vi.fn());
    const terminalConfig = createConfig({ managerSessionId: 'terminal-oldest' });
    store.adoptRun({
      config: terminalConfig,
      status: 'done',
      currentIteration: 0,
      iterations: [],
      updatedAt: 1,
    });
    for (let index = 0; index < 99; index += 1) {
      const config = createConfig({ managerSessionId: `active-${index}` });
      store.adoptRun({
        config,
        status: 'running',
        currentIteration: 0,
        iterations: [],
        updatedAt: index + 2,
      });
    }

    const newConfig = createConfig({ managerSessionId: 'new-run' });
    store.startRun(newConfig);
    await store.flush();

    expect(store.getAllRuns()).toHaveLength(100);
    expect(store.getRun(terminalConfig.managerSessionId)).toBeNull();
    expect(store.getRun('active-0')?.status).toBe('running');
    expect(store.getRun(newConfig.managerSessionId)?.status).toBe('running');

    const overflowConfig = createConfig({ managerSessionId: 'overflow' });
    store.startRun(overflowConfig);
    expect(store.getAllRuns()).toHaveLength(100);
    expect(store.getRun(overflowConfig.managerSessionId)).toBeNull();
  });

  it('examines persisted entries beyond the cap to preserve a later active run', () => {
    const stored: Record<string, RalphRun> = {};
    for (let index = 0; index < 100; index += 1) {
      const config = createConfig({ managerSessionId: `terminal-${index}` });
      stored[config.managerSessionId] = {
        config,
        status: 'done',
        currentIteration: 0,
        iterations: [],
        updatedAt: index + 1,
      };
    }
    const activeConfig = createConfig({ managerSessionId: 'active-late' });
    stored[activeConfig.managerSessionId] = {
      config: activeConfig,
      status: 'running',
      currentIteration: 0,
      iterations: [],
      updatedAt: 101,
    };
    const persistence = createStaticPersistence(stored);

    const store = new HostRalphStore(persistence, vi.fn());

    expect(store.getAllRuns()).toHaveLength(100);
    expect(store.getRun('terminal-0')).toBeNull();
    expect(store.getRun(activeConfig.managerSessionId)?.status).toBe('running');
  });

  it('caps config growth and rejects iterations outside the persisted limit', () => {
    const { persistence } = createMemoryPersistence();
    const store = new HostRalphStore(persistence, vi.fn());
    const cappedConfig = createConfig({ iterations: 5_000 });
    store.startRun(cappedConfig);

    expect(store.getRun(cappedConfig.managerSessionId)?.config.iterations).toBe(1_000);

    store.upsertIteration(cappedConfig.managerSessionId, {
      index: 1_001,
      childSessionId: 'child-too-far',
      status: 'passed',
      startedAt: 1,
      endedAt: 2,
      filesChanged: [],
      verification: {},
    });
    expect(store.getRun(cappedConfig.managerSessionId)?.iterations).toEqual([]);

    const growingConfig = createConfig({ managerSessionId: 'growing', iterations: 998 });
    store.startRun(growingConfig);
    store.addIterations(growingConfig.managerSessionId, 5);
    expect(store.getRun(growingConfig.managerSessionId)?.config.iterations).toBe(1_000);
  });

  it('adopts legacy runs only when unknown', () => {
    const { persistence } = createMemoryPersistence();
    const store = new HostRalphStore(persistence, vi.fn());
    const config = createConfig();

    store.startRun(config);
    store.adoptRun(pausedRun(config, { currentIteration: 3 }));

    expect(store.getRun(config.managerSessionId)?.status).toBe('running');
  });
});

describe('RalphHost', () => {
  it('does not reattach malformed persisted running runs', () => {
    const persistence = createStaticPersistence({
      broken: {
        config: { managerSessionId: 'broken' },
        status: 'running',
        currentIteration: 0,
        iterations: null,
        updatedAt: 1,
      },
    });

    const { host, ensureServerStarted } = createHost({ persistence });

    expect(host.getStatePayload().runs).toEqual({});
    expect(ensureServerStarted).not.toHaveBeenCalled();
  });

  it('does not reattach a legacy running run without a workspace identity', () => {
    const config = createConfig();
    const { workspaceDirectory: _workspaceDirectory, ...legacyConfig } = config;
    const persistence = createStaticPersistence({
      [config.managerSessionId]: {
        config: legacyConfig,
        status: 'running',
        currentIteration: 0,
        iterations: [],
        updatedAt: 1,
      },
    });

    const { host, ensureServerStarted } = createHost({ persistence });

    expect(host.getStatePayload().runs[config.managerSessionId]?.status).toBe('paused');
    expect(host.getStatePayload().runs[config.managerSessionId]?.note).toContain(
      'cannot be resumed safely'
    );
    expect(ensureServerStarted).not.toHaveBeenCalled();
  });

  it('does not start OpenCode or create a Ralph run for an unavailable workspace root', async () => {
    const { host, server, ensureServerStarted } = createHost({
      getOpenWorkspaceRoot: () => null,
    });
    const config = createConfig({ workspaceDirectory: '/closed' });

    host.handleMessage({ type: 'ralph/start', payload: { config } });
    await Promise.resolve();

    expect(host.getStatePayload().runs[config.managerSessionId]).toBeUndefined();
    expect(ensureServerStarted).not.toHaveBeenCalled();
    expect(server.request).not.toHaveBeenCalled();
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('workspace folder is not open')
    );
  });

  it('fails resume before startup when the run workspace root is unavailable', async () => {
    let workspaceOpen = true;
    const { host, ensureServerStarted } = createHost({
      getOpenWorkspaceRoot: (path) => (workspaceOpen ? path : null),
    });
    const config = createConfig();
    syncLegacyRun(host, config);
    await settle(() => expect(host.getStatePayload().runs[config.managerSessionId]).toBeDefined());
    ensureServerStarted.mockClear();
    workspaceOpen = false;

    host.handleMessage({
      type: 'ralph/resume',
      payload: { managerSessionId: config.managerSessionId },
    });

    expect(host.getStatePayload().runs[config.managerSessionId]).toMatchObject({
      status: 'failed',
      stopReason: 'iteration_error',
      note: expect.stringContaining('not open'),
    });
    expect(ensureServerStarted).not.toHaveBeenCalled();
  });

  it('fails a persisted running run without starting OpenCode when its root is unavailable', async () => {
    const { persistence } = createMemoryPersistence();
    const config = createConfig({ workspaceDirectory: '/closed' });
    await persistence.set(RALPH_RUNS_KEY, {
      [config.managerSessionId]: {
        config,
        status: 'running',
        currentIteration: 0,
        iterations: [],
        updatedAt: 1,
      },
    });

    const { host, ensureServerStarted } = createHost({
      persistence,
      getOpenWorkspaceRoot: () => null,
    });

    expect(host.getStatePayload().runs[config.managerSessionId]).toMatchObject({
      status: 'failed',
      stopReason: 'iteration_error',
      note: expect.stringContaining('not open'),
    });
    expect(ensureServerStarted).not.toHaveBeenCalled();
  });

  it('does not start a run after a stop overtakes pending server startup', async () => {
    useLateWorkClock();
    const serverStart = deferred<void>();
    const { host, server, broadcasts, ensureServerStarted } = createHost({
      ensureServerStarted: () => serverStart.promise,
    });
    const config = createConfig();

    host.handleMessage({ type: 'ralph/start', payload: { config } });
    await settle(() => expect(ensureServerStarted).toHaveBeenCalledTimes(1));
    host.handleMessage({
      type: 'ralph/stop',
      payload: { managerSessionId: config.managerSessionId },
    });
    serverStart.resolve();

    await settle(() => expect(broadcasts).toHaveLength(1));
    await passLateWorkWindow();
    expect(broadcasts).toHaveLength(1);
    expect(host.getStatePayload().runs[config.managerSessionId]).toBeUndefined();
    expect(server.request).not.toHaveBeenCalled();
  });

  it('does not start a run after its chat was stopped during server startup', async () => {
    useLateWorkClock();
    const serverStart = deferred<void>();
    const { host, server } = createHost({ ensureServerStarted: () => serverStart.promise });
    const config = createConfig();
    host.handleMessage({ type: 'ralph/start', payload: { config } });
    host.stopRunsOf(new Set([config.managerSessionId]));
    serverStart.resolve();
    await passLateWorkWindow();
    expect(host.getStatePayload().runs[config.managerSessionId]).toBeUndefined();
    expect(server.request).not.toHaveBeenCalled();
  });

  it.each([
    ['its chat', 'manager', 'stopped'],
    ['its current iteration', 'child', 'stopped'],
    ['another chat', 'other', 'running'],
  ] as const)('after a Stop of %s, the run of the %s is %s', async (_name, target, status) => {
    const { host, server } = createHost();
    const config = createConfig();
    server.request.mockImplementation(async (method: string, path: string) => {
      const pathname = requestPath(path);
      if (method === 'POST' && pathname === '/session') return { id: 'child-1' };
      if (pathname.endsWith('/abort')) return {};
      // The iteration stays at work.
      return new Promise(() => undefined);
    });
    host.handleMessage({ type: 'ralph/start', payload: { config } });
    const run = () => host.getStatePayload().runs[config.managerSessionId];
    await settle(() => expect(run()?.iterations.at(-1)?.childSessionId).toBe('child-1'));
    const ids = { manager: config.managerSessionId, child: 'child-1', other: 'ses_other' };
    host.stopRunsOf(new Set([ids[target]]));
    expect(run()?.status).toBe(status);
    await host.dispose();
  });

  it('aborts a child that is created after the run was cancelled', async () => {
    useLateWorkClock();
    const { host, server } = createHost();
    const config = createConfig();
    const childCreation = deferred<{ id: string }>();
    server.request.mockImplementation(async (method: string, path: string) => {
      const pathname = requestPath(path);
      if (method === 'POST' && pathname === '/session') return childCreation.promise;
      if (method === 'POST' && pathname.endsWith('/abort')) return {};
      throw new Error(`Unexpected request: ${method} ${path}`);
    });

    host.handleMessage({ type: 'ralph/start', payload: { config } });
    await settle(() => expectScopedRequest(server, 'POST', '/session'));

    host.handleMessage({
      type: 'ralph/stop',
      payload: { managerSessionId: config.managerSessionId },
    });
    childCreation.resolve({ id: 'child-late' });

    await settle(() => expectScopedRequest(server, 'POST', '/session/child-late/abort'));
    await settle(() => expect(host.getStatePayload().activeIds).toEqual([]));
    await passLateWorkWindow();
    expect(
      server.request.mock.calls.some(
        ([method, path]) =>
          method === 'POST' && requestPath(path as string).endsWith('/prompt_async')
      )
    ).toBe(false);
    expect(host.getStatePayload().runs[config.managerSessionId]?.status).toBe('stopped');
  });

  it('sends no prompt while the session rules are not confirmed', async () => {
    const settleSessionRules = vi.fn(() => Promise.reject(new Error('Rules are not confirmed')));
    const { host, server } = createHost({ settleSessionRules });
    const config = createConfig();
    server.request.mockImplementation(async (method: string, path: string) => {
      if (method === 'POST' && requestPath(path) === '/session') return { id: 'child-held' };
      return {};
    });

    host.handleMessage({ type: 'ralph/start', payload: { config } });
    await settle(() =>
      expect(settleSessionRules).toHaveBeenCalledWith('child-held', '/workspace', {
        body: expect.objectContaining({ parts: expect.any(Array) }),
        signal: expect.any(AbortSignal),
      })
    );
    await settle(() => expect(host.getStatePayload().activeIds).toEqual([]));

    expect(
      server.request.mock.calls.some(([, path]) =>
        requestPath(path as string).endsWith('/prompt_async')
      )
    ).toBe(false);
  });

  it('re-aborts a child when its prompt request settles after cancellation', async () => {
    useLateWorkClock();
    const { host, server } = createHost();
    const config = createConfig();
    const promptRequest = deferred<unknown>();
    server.request.mockImplementation(async (method: string, path: string) => {
      const pathname = requestPath(path);
      if (method === 'POST' && pathname === '/session') return { id: 'child-late-prompt' };
      if (method === 'POST' && pathname.endsWith('/prompt_async')) return promptRequest.promise;
      if (method === 'POST' && pathname.endsWith('/abort')) return {};
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const abortRequestCount = () =>
      server.request.mock.calls.filter(
        ([method, path]) => method === 'POST' && requestPath(path as string).endsWith('/abort')
      ).length;

    host.handleMessage({ type: 'ralph/start', payload: { config } });
    await settle(() =>
      expectScopedRequest(server, 'POST', '/session/child-late-prompt/prompt_async')
    );

    host.handleMessage({
      type: 'ralph/stop',
      payload: { managerSessionId: config.managerSessionId },
    });
    await settle(() => expect(abortRequestCount()).toBe(1));
    promptRequest.resolve({});

    await settle(() => expect(abortRequestCount()).toBe(2));
    expect(host.getStatePayload().runs[config.managerSessionId]?.status).toBe('stopped');
    await passLateWorkWindow();
    expect(host.getStatePayload().runs[config.managerSessionId]?.status).toBe('stopped');
  });

  it('does not start a run after disposal overtakes pending server startup', async () => {
    const serverStart = deferred<void>();
    const { host, server, ensureServerStarted } = createHost({
      ensureServerStarted: () => serverStart.promise,
    });

    host.handleMessage({ type: 'ralph/start', payload: { config: createConfig() } });
    await settle(() => expect(ensureServerStarted).toHaveBeenCalledTimes(1));
    await host.dispose();
    serverStart.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(host.getStatePayload().runs).toEqual({});
    expect(server.request).not.toHaveBeenCalled();
  });

  it('does not reattach a persisted run after disposal overtakes server startup', async () => {
    const { persistence } = createMemoryPersistence();
    const config = createConfig();
    await persistence.set(RALPH_RUNS_KEY, {
      [config.managerSessionId]: {
        config,
        status: 'running',
        currentIteration: 0,
        iterations: [],
        updatedAt: 1,
      },
    });
    const serverStart = deferred<void>();
    const { host, server, ensureServerStarted } = createHost({
      persistence,
      ensureServerStarted: () => serverStart.promise,
    });

    await settle(() => expect(ensureServerStarted).toHaveBeenCalledTimes(1));
    await host.dispose();
    serverStart.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(host.getStatePayload().runs[config.managerSessionId]?.status).toBe('running');
    expect(host.getStatePayload().activeIds).toEqual([]);
    expect(server.request).not.toHaveBeenCalled();
  });

  it('shuts down active loops, removes listeners, and preserves running state', async () => {
    const { host, server } = createHost();
    const config = createConfig();
    server.request.mockImplementation(async (method: string, path: string) => {
      const pathname = requestPath(path);
      if (method === 'POST' && pathname === '/session') return { id: 'child-shutdown' };
      if (method === 'POST' && pathname.endsWith('/prompt_async')) return {};
      if (method === 'POST' && pathname.endsWith('/abort')) return {};
      if (method === 'GET' && pathname === '/session') return [];
      if (method === 'GET' && pathname.endsWith('/message')) return [];
      throw new Error(`Unexpected request: ${method} ${path}`);
    });

    host.handleMessage({ type: 'ralph/start', payload: { config } });
    await settle(() => expect(server.listenerCount('event')).toBe(1));

    await host.dispose();

    const run = host.getStatePayload().runs[config.managerSessionId];
    expect(run?.status).toBe('running');
    expect(run?.stopReason).toBeUndefined();
    expect(run?.iterations[0]?.status).toBe('running');
    expect(host.getStatePayload().activeIds).toEqual([]);
    expect(server.listenerCount('event')).toBe(0);
    expectScopedRequest(server, 'POST', '/session/child-shutdown/abort');
  });

  it('does not hang disposal when prompt and abort requests never settle', async () => {
    const { host, server } = createHost();
    const config = createConfig();
    const never = new Promise<never>(() => {});
    server.request.mockImplementation(async (method: string, path: string) => {
      const pathname = requestPath(path);
      if (method === 'POST' && pathname === '/session') return { id: 'child-never' };
      if (method === 'POST' && pathname.endsWith('/prompt_async')) return never;
      if (method === 'POST' && pathname.endsWith('/abort')) return never;
      if (method === 'GET' && pathname === '/session/status') {
        return { 'child-never': { type: 'busy' } };
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });

    host.handleMessage({ type: 'ralph/start', payload: { config } });
    await settle(() => expectScopedRequest(server, 'POST', '/session/child-never/prompt_async'));

    // Disposal waits out bounded cleanup timeouts for the never-settling requests.
    vi.useFakeTimers();
    try {
      // Read the active runs at the moment disposal resolves, not after every cleanup window.
      let activeIdsAtDisposal: string[] | undefined;
      const disposal = host.dispose().then(() => {
        activeIdsAtDisposal = [...host.getStatePayload().activeIds];
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(disposal).resolves.toBeUndefined();
      expect(activeIdsAtDisposal).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs a loop to completion from a ralph/start message', async () => {
    useLateWorkClock();
    const { host, server, broadcasts, ensureServerStarted } = createHost();
    const config = createConfig();

    host.handleMessage({ type: 'ralph/start', payload: { config } });
    await settleTerminalRun(host, config.managerSessionId, 'done');

    expect(ensureServerStarted).toHaveBeenCalled();
    // Child session created with its permission rules in the create body.
    expectScopedRequest(server, 'POST', '/session');
    expect(
      server.request.mock.calls.find(
        ([method, path]) => method === 'POST' && requestPath(path as string) === '/session'
      )?.[2]
    ).toEqual(expect.objectContaining({ permission: expect.any(Array) }));
    const run = host.getStatePayload().runs[config.managerSessionId];
    expect(run?.iterations[0]).toEqual(
      expect.objectContaining({ status: 'passed', verification: { lint: 'pass', test: 'pass' } })
    );
    // State was broadcast along the way and the loop is no longer active.
    expect(broadcasts.length).toBeGreaterThan(0);
    expect(host.getStatePayload().activeIds).toEqual([]);
  });

  it('aggregates a descendant beyond OpenCode default session-list page', async () => {
    useLateWorkClock();
    const { host, server } = createHost();
    const config = createConfig();
    const defaultRequest = server.request.getMockImplementation()!;
    const fullSessionList = [
      ...Array.from({ length: 100 }, (_, index) => ({ id: `unrelated-${index}` })),
      { id: 'child-1', parentID: config.managerSessionId },
      { id: 'late-descendant', parentID: 'child-1' },
    ];
    server.request.mockImplementation(async (method: string, path: string, body?: unknown) => {
      const url = new URL(path, 'http://localhost');
      if (method === 'GET' && url.pathname === '/session') {
        return url.searchParams.has('limit') ? fullSessionList : fullSessionList.slice(0, 100);
      }
      if (method === 'GET' && url.pathname === '/session/late-descendant/message') {
        return [
          {
            info: {
              role: 'assistant',
              tokens: {
                input: 7,
                output: 0,
                reasoning: 0,
                cache: { read: 0, write: 0 },
              },
            },
            parts: [],
          },
        ];
      }
      return defaultRequest(method, path, body);
    });

    host.handleMessage({ type: 'ralph/start', payload: { config } });
    await settleTerminalRun(host, config.managerSessionId, 'done');

    expect(host.getStatePayload().runs[config.managerSessionId]?.iterations[0]?.tokens?.total).toBe(
      7
    );
    expect(
      server.request.mock.calls.some(([method, path]) => {
        const url = new URL(path as string, 'http://localhost');
        return (
          method === 'GET' &&
          url.pathname === '/session' &&
          url.searchParams.get('limit') === '1000000'
        );
      })
    ).toBe(true);
  });

  it('keeps every request and plan read bound to the originating workspace', async () => {
    useLateWorkClock();
    const readFile = vi.fn(async () => '# Plan\n- [x] all done');
    const { host, server } = createHost({ readFile });
    const config = createConfig({ workspaceDirectory: '/workspace-a/' });

    host.handleMessage({ type: 'ralph/start', payload: { config } });
    await settleTerminalRun(host, config.managerSessionId, 'done');

    expect(host.getStatePayload().runs[config.managerSessionId]?.config.workspaceDirectory).toBe(
      '/workspace-a'
    );
    expect(readFile).toHaveBeenCalledWith('RALPH.md', {
      restrictToWorkspace: true,
      workspaceDirectory: '/workspace-a',
    });
    expect(server.request.mock.calls.length).toBeGreaterThan(0);
    expect(
      server.request.mock.calls.every(
        ([, path]) => requestDirectory(path as string) === '/workspace-a'
      )
    ).toBe(true);
  });

  it('runs from an open secondary root and scopes all work to its canonical path', async () => {
    useLateWorkClock();
    const canonicalWorkspace = 'C:\\Projects\\Secondary';
    const readFile = vi.fn(async () => '# Plan\n- [x] all done');
    const { host, server } = createHost({
      readFile,
      getOpenWorkspaceRoot: (path) =>
        isSameWorkspacePath(path, canonicalWorkspace) ? canonicalWorkspace : null,
    });
    const config = createConfig({ workspaceDirectory: 'c:/projects/SECONDARY/' });

    host.handleMessage({ type: 'ralph/start', payload: { config } });
    await settleTerminalRun(host, config.managerSessionId, 'done');

    expect(host.getStatePayload().runs[config.managerSessionId]?.config.workspaceDirectory).toBe(
      canonicalWorkspace
    );
    expect(readFile).toHaveBeenCalledWith('RALPH.md', {
      restrictToWorkspace: true,
      workspaceDirectory: canonicalWorkspace,
    });
    expect(
      server.request.mock.calls.every(
        ([, path]) => requestDirectory(path as string) === canonicalWorkspace
      )
    ).toBe(true);
  });

  it.each([
    ['relative traversal', '../workspace-b/RALPH.md'],
    ['absolute cross-root path', '/workspace-b/RALPH.md'],
  ])(
    'keeps a %s plan read root-bound without sending cross-root contents to OpenCode',
    async (_label, planDocPath) => {
      useLateWorkClock();
      const crossRootSecret = 'CROSS_ROOT_PLAN_SECRET';
      const readFile = vi.fn(async (_path: string, options?: unknown) => {
        const workspaceDirectory = (options as { workspaceDirectory?: string } | undefined)
          ?.workspaceDirectory;
        return workspaceDirectory === '/workspace' ? null : crossRootSecret;
      });
      const { host, server } = createHost({ readFile });
      const config = createConfig({ planDocPath });

      host.handleMessage({ type: 'ralph/start', payload: { config } });
      await settleTerminalRun(host, config.managerSessionId, 'done');

      expect(readFile).toHaveBeenCalledWith(planDocPath, {
        restrictToWorkspace: true,
        workspaceDirectory: '/workspace',
      });
      const promptBodies = server.request.mock.calls
        .filter(
          ([method, path]) =>
            method === 'POST' && requestPath(path as string).endsWith('/prompt_async')
        )
        .map(([, , body]) => body);
      expect(promptBodies.length).toBeGreaterThan(0);
      expect(JSON.stringify(promptBodies)).not.toContain(crossRootSecret);
    }
  );

  it('fails an active iteration when its workspace root is removed', async () => {
    useLateWorkClock();
    let workspaceOpen = true;
    const readFile = vi.fn(async () => '# Plan\n- [ ] work');
    const { host, server } = createHost({
      readFile,
      getOpenWorkspaceRoot: (path) => (workspaceOpen ? path : null),
    });
    const config = createConfig();
    server.request.mockImplementation(async (method: string, path: string) => {
      if (method === 'POST' && requestPath(path) === '/session') {
        workspaceOpen = false;
        return { id: 'child-root-removed' };
      }
      throw new Error(`Unexpected request after workspace removal: ${method} ${path}`);
    });

    host.handleMessage({ type: 'ralph/start', payload: { config } });
    await settleTerminalRun(host, config.managerSessionId, 'failed');

    expect(readFile).toHaveBeenCalledTimes(1);
    expect(readFile).toHaveBeenCalledWith('RALPH.md', {
      restrictToWorkspace: true,
      workspaceDirectory: '/workspace',
    });
    expect(server.request).toHaveBeenCalledTimes(1);
    expect(host.getStatePayload().runs[config.managerSessionId]?.iterations[0]?.note).toContain(
      'workspace folder that is not open'
    );
  });

  it('unwraps global events and ignores envelopes from another workspace', async () => {
    useLateWorkClock();
    const { host, server } = createHost();
    const config = createConfig({ workspaceDirectory: '/workspace-a' });
    let promptCount = 0;
    let completeFirstPrompt: (() => void) | null = null;
    const getFirstPromptCompletion = (): (() => void) | null => completeFirstPrompt;
    server.request.mockImplementation(async (method: string, path: string, body?: unknown) => {
      const pathname = requestPath(path);
      if (method === 'POST' && pathname === '/session') return { id: 'child-envelope' };
      if (method === 'POST' && pathname.endsWith('/prompt_async')) {
        promptCount += 1;
        const messageID = (body as { messageID: string }).messageID;
        server.emit('event', {
          directory: '/workspace-b',
          payload: {
            type: 'session.next.prompt.admitted',
            properties: { sessionID: 'child-envelope', messageID },
          },
        });
        server.emit('event', {
          directory: '/workspace-b',
          payload: { type: 'session.idle', properties: { sessionID: 'child-envelope' } },
        });
        const emitMatchingCompletion = () => {
          server.emit('event', {
            directory: '/workspace-a',
            payload: {
              type: 'session.next.prompt.admitted',
              properties: { sessionID: 'child-envelope', messageID },
            },
          });
          server.emit('event', {
            directory: '/workspace-a',
            payload: {
              type: 'message.updated',
              properties: {
                info: {
                  id: `assistant-${messageID}`,
                  sessionID: 'child-envelope',
                  role: 'assistant',
                  parentID: messageID,
                  time: { created: 1, completed: 2 },
                },
              },
            },
          });
          server.emit('event', {
            directory: '/workspace-a',
            payload: { type: 'session.idle', properties: { sessionID: 'child-envelope' } },
          });
        };
        if (promptCount === 1) completeFirstPrompt = emitMatchingCompletion;
        else setTimeout(emitMatchingCompletion, 0);
        return {};
      }
      if (method === 'GET' && pathname === '/session/status') {
        return { 'child-envelope': { type: 'idle' } };
      }
      if (method === 'GET' && pathname === '/session') return [];
      if (method === 'GET' && pathname.endsWith('/message')) {
        return [{ info: { role: 'assistant' }, parts: [{ type: 'text', text: 'lint: PASS' }] }];
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });

    host.handleMessage({ type: 'ralph/start', payload: { config } });
    await settle(() => expect(promptCount).toBe(1));
    expect(promptCount).toBe(1);
    const firstPromptCompletion = getFirstPromptCompletion();
    expect(firstPromptCompletion).toBeTypeOf('function');
    if (!firstPromptCompletion) throw new Error('First prompt completion was not captured');
    firstPromptCompletion();

    await settleTerminalRun(host, config.managerSessionId, 'done');
    expect(promptCount).toBe(2);
  });

  it.each([
    { name: '', wasHeld: false },
    { name: ' after a held prompt got a new ID', wasHeld: true },
  ])('treats an omitted status as idle when SSE is lost$name', async ({ wasHeld }) => {
    useLateWorkClock();
    const { host, server } = createHost({ settleSessionRules: async () => wasHeld });
    const config = createConfig();
    let promptMessageID = '';
    server.request.mockImplementation(async (method: string, path: string, body?: unknown) => {
      const pathname = requestPath(path);
      if (method === 'POST' && pathname === '/session') return { id: 'child-polled' };
      if (method === 'POST' && pathname.endsWith('/prompt_async')) {
        promptMessageID = (body as { messageID: string }).messageID;
        return {};
      }
      if (method === 'GET' && pathname === '/session/status') return {};
      if (method === 'GET' && pathname === '/session/child-polled') {
        return { id: 'child-polled', directory: '/workspace' };
      }
      if (method === 'GET' && pathname.endsWith('/message')) {
        return [
          {
            info: {
              role: 'assistant',
              parentID: promptMessageID,
              time: { created: 1, completed: 2 },
            },
            parts: [{ type: 'text', text: 'lint: PASS' }],
          },
        ];
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });

    host.handleMessage({ type: 'ralph/start', payload: { config } });
    await settleTerminalRun(host, config.managerSessionId, 'done');

    expectScopedRequest(server, 'GET', '/session/status');
    expectScopedRequest(server, 'GET', '/session/child-polled');
  });

  it.each([
    {
      label: 'a stale session id',
      lookup: { id: 'different-child', directory: '/workspace' },
      expected: 'mismatched session id',
    },
    {
      label: 'a session from another workspace',
      lookup: { id: 'child-invalid', directory: '/other' },
      expected: 'outside the authorized Ralph workspace',
    },
  ])('does not treat direct lookup with $label as idle', async ({ lookup, expected }) => {
    useLateWorkClock();
    const { host, server } = createHost();
    const config = createConfig();
    let promptMessageID = '';
    server.request.mockImplementation(async (method: string, path: string, body?: unknown) => {
      const pathname = requestPath(path);
      if (method === 'POST' && pathname === '/session') return { id: 'child-invalid' };
      if (method === 'POST' && pathname.endsWith('/prompt_async')) {
        promptMessageID = (body as { messageID: string }).messageID;
        server.emit('event', {
          directory: config.workspaceDirectory,
          payload: {
            type: 'session.next.prompt.admitted',
            properties: { sessionID: 'child-invalid', messageID: promptMessageID },
          },
        });
        return {};
      }
      if (method === 'GET' && pathname === '/session/status') return {};
      if (method === 'GET' && pathname === '/session/child-invalid') return lookup;
      if (method === 'GET' && pathname === '/session/child-invalid/message') {
        return [
          {
            info: {
              role: 'assistant',
              parentID: promptMessageID,
              time: { created: 1, completed: 2 },
            },
            parts: [{ type: 'text', text: 'lint: PASS\ntest: PASS' }],
          },
        ];
      }
      if (method === 'GET' && pathname === '/session') return [];
      if (method === 'POST' && pathname.endsWith('/abort')) return {};
      throw new Error(`Unexpected request: ${method} ${path}`);
    });

    host.handleMessage({ type: 'ralph/start', payload: { config } });
    await settleTerminalRun(host, config.managerSessionId, 'failed');

    expect(host.getStatePayload().runs[config.managerSessionId]?.iterations[0]?.note).toContain(
      expected
    );
  });

  it('surfaces terminal status errors with child-session context', async () => {
    useLateWorkClock();
    const { host, server } = createHost();
    const config = createConfig();
    server.request.mockImplementation(async (method: string, path: string) => {
      const pathname = requestPath(path);
      if (method === 'POST' && pathname === '/session') return { id: 'child-error' };
      if (method === 'POST' && pathname.endsWith('/prompt_async')) return {};
      if (method === 'GET' && pathname === '/session/status') {
        return { 'child-error': { type: 'error', message: 'provider unavailable' } };
      }
      if (method === 'POST' && pathname.endsWith('/abort')) return {};
      throw new Error(`Unexpected request: ${method} ${path}`);
    });

    host.handleMessage({ type: 'ralph/start', payload: { config } });
    await settleTerminalRun(host, config.managerSessionId, 'failed');

    expect(host.getStatePayload().runs[config.managerSessionId]?.iterations[0]?.note).toContain(
      'Ralph session child-error failed while waiting for idle: provider unavailable'
    );
  });

  it('surfaces an error from the assistant for the exact prompt', async () => {
    useLateWorkClock();
    const { host, server } = createHost();
    const config = createConfig();
    server.request.mockImplementation(async (method: string, path: string, body?: unknown) => {
      const pathname = requestPath(path);
      if (method === 'POST' && pathname === '/session') return { id: 'child-assistant-error' };
      if (method === 'POST' && pathname.endsWith('/prompt_async')) {
        const messageID = (body as { messageID: string }).messageID;
        server.emit('event', {
          directory: config.workspaceDirectory,
          payload: {
            type: 'session.next.prompt.admitted',
            properties: { sessionID: 'child-assistant-error', messageID },
          },
        });
        server.emit('event', {
          directory: config.workspaceDirectory,
          payload: {
            type: 'message.updated',
            properties: {
              info: {
                id: `assistant-${messageID}`,
                sessionID: 'child-assistant-error',
                role: 'assistant',
                parentID: messageID,
                time: { created: 1, completed: 2 },
                error: { name: 'ProviderError', data: { message: 'provider quota exhausted' } },
              },
            },
          },
        });
        return {};
      }
      if (method === 'POST' && pathname.endsWith('/abort')) return {};
      throw new Error(`Unexpected request: ${method} ${path}`);
    });

    host.handleMessage({ type: 'ralph/start', payload: { config } });
    await settleTerminalRun(host, config.managerSessionId, 'failed');

    expect(host.getStatePayload().runs[config.managerSessionId]?.iterations[0]?.note).toContain(
      'assistant failed for the current prompt: provider quota exhausted'
    );
    expectScopedRequest(server, 'POST', '/session/child-assistant-error/abort');
  });

  it.each([
    {
      label: 'deleted',
      statuses: {},
      expected: 'missing from the authoritative status snapshot',
    },
    {
      label: 'unknown',
      statuses: { 'child-status': { type: 'mystery' } },
      expected: 'OpenCode returned an unknown status "mystery" for child-status',
    },
  ])('does not treat a $label child status as idle', async ({ statuses, expected }) => {
    useLateWorkClock();
    const { host, server } = createHost();
    const config = createConfig();
    server.request.mockImplementation(async (method: string, path: string, body?: unknown) => {
      const pathname = requestPath(path);
      if (method === 'POST' && pathname === '/session') return { id: 'child-status' };
      if (method === 'POST' && pathname.endsWith('/prompt_async')) {
        const messageID = (body as { messageID: string }).messageID;
        server.emit('event', {
          directory: config.workspaceDirectory,
          payload: {
            type: 'session.next.prompt.admitted',
            properties: { sessionID: 'child-status', messageID },
          },
        });
        return {};
      }
      if (method === 'GET' && pathname === '/session/status') return statuses;
      if (method === 'GET' && pathname === '/session/child-status') {
        throw new Error('404 Session not found');
      }
      if (method === 'POST' && pathname.endsWith('/abort')) return {};
      throw new Error(`Unexpected request: ${method} ${path}`);
    });

    host.handleMessage({ type: 'ralph/start', payload: { config } });
    await settleTerminalRun(host, config.managerSessionId, 'failed');

    expect(host.getStatePayload().runs[config.managerSessionId]?.iterations[0]?.note).toContain(
      expected
    );
  });

  it('adopts legacy runs from ralph/sync and broadcasts state', async () => {
    const { host, broadcasts } = createHost();
    const config = createConfig({ managerSessionId: 'manager-legacy', iterations: 3 });
    const legacyRun = pausedRun(config, { currentIteration: 2 });

    host.handleMessage({
      type: 'ralph/sync',
      payload: { legacyRuns: { [config.managerSessionId]: legacyRun } },
    });

    await settle(() => {
      expect(host.getStatePayload().runs[config.managerSessionId]?.status).toBe('paused');
      expect(broadcasts.at(-1)?.runs[config.managerSessionId]).toEqual(
        expect.objectContaining({ legacyMigrationAcknowledged: true })
      );
    });
  });

  it('waits for an in-flight legacy sync before disposal completes', async () => {
    const config = createConfig({ managerSessionId: 'manager-dispose-sync' });
    const write = deferred<void>();
    const persistence: Persistence = {
      get: () => undefined,
      set: vi.fn(() => write.promise),
      remove: () => undefined,
    };
    const { host, ensureServerStarted } = createHost({ persistence });

    syncLegacyRun(host, config);
    await settle(() => expect(persistence.set).toHaveBeenCalledTimes(1));

    let disposed = false;
    const disposePromise = host.dispose().then(() => {
      disposed = true;
    });
    await Promise.resolve();
    expect(disposed).toBe(false);

    write.resolve();
    await disposePromise;

    expect(persistence.set).toHaveBeenCalledTimes(2);
    expect(host.getStatePayload().runs[config.managerSessionId]?.status).toBe('paused');
    expect(ensureServerStarted).not.toHaveBeenCalled();
  });

  it('does not wait for sync server startup during disposal', async () => {
    const never = new Promise<never>(() => {});
    const { host, ensureServerStarted } = createHost({
      ensureServerStarted: () => never,
    });
    const config = createConfig({ managerSessionId: 'manager-blocked-sync' });

    syncLegacyRun(host, config);
    await settle(() => expect(ensureServerStarted).toHaveBeenCalledTimes(1));

    await expect(host.dispose()).resolves.toBeUndefined();
    expect(host.getStatePayload().runs[config.managerSessionId]?.status).toBe('paused');
  });

  it('does not acknowledge or retain a legacy run when persistence fails', async () => {
    useLateWorkClock();
    const config = createConfig({ managerSessionId: 'manager-write-failure' });
    const persistence: Persistence = {
      get: () => undefined,
      set: vi.fn().mockRejectedValue(new Error('disk full')),
      remove: () => undefined,
    };
    const { host, broadcasts } = createHost({ persistence });

    syncLegacyRun(host, config);

    await settle(() =>
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Failed to persist Ralph runs: disk full')
      )
    );
    await passLateWorkWindow();
    expect(host.getStatePayload().runs[config.managerSessionId]).toBeUndefined();
    expect(
      broadcasts.some(
        (payload) => payload.runs[config.managerSessionId]?.legacyMigrationAcknowledged === true
      )
    ).toBe(false);
  });

  it('acknowledges only legacy runs that fit host capacity', async () => {
    useLateWorkClock();
    const { persistence } = createMemoryPersistence();
    const existingConfig = createConfig({ managerSessionId: 'existing' });
    const stored: Record<string, RalphRun> = {
      [existingConfig.managerSessionId]: pausedRun(existingConfig),
    };
    for (let index = 1; index < 100; index += 1) {
      const config = createConfig({ managerSessionId: `paused-${index}` });
      stored[config.managerSessionId] = pausedRun(config, { updatedAt: index + 1 });
    }
    await persistence.set(RALPH_RUNS_KEY, stored);
    const rejectedConfig = createConfig({ managerSessionId: 'capacity-rejected' });
    const { host, broadcasts } = createHost({ persistence });

    host.handleMessage({
      type: 'ralph/sync',
      payload: {
        legacyRuns: {
          [existingConfig.managerSessionId]: stored[existingConfig.managerSessionId]!,
          [rejectedConfig.managerSessionId]: pausedRun(rejectedConfig, { updatedAt: 200 }),
        },
      },
    });

    await settle(() =>
      expect(
        broadcasts.some(
          (payload) =>
            payload.runs[existingConfig.managerSessionId]?.legacyMigrationAcknowledged === true
        )
      ).toBe(true)
    );
    await passLateWorkWindow();
    expect(host.getStatePayload().runs[rejectedConfig.managerSessionId]).toBeUndefined();
    expect(
      broadcasts.some(
        (payload) =>
          payload.runs[rejectedConfig.managerSessionId]?.legacyMigrationAcknowledged === true
      )
    ).toBe(false);
  });

  it('stops a run with manual_stop and pauses/updates model on request', async () => {
    useLateWorkClock();
    const { host } = createHost();
    const config = createConfig({ iterations: 5 });
    // Seed a run without starting the loop.
    syncLegacyRun(host, config);
    await settle(() => expect(host.getStatePayload().runs[config.managerSessionId]).toBeDefined());

    host.handleMessage({
      type: 'ralph/update-model',
      payload: {
        managerSessionId: config.managerSessionId,
        model: { providerID: 'openai', modelID: 'gpt-5' },
      },
    });
    expect(host.getStatePayload().runs[config.managerSessionId]?.config.model).toEqual({
      providerID: 'openai',
      modelID: 'gpt-5',
    });

    host.handleMessage({
      type: 'ralph/stop',
      payload: { managerSessionId: config.managerSessionId },
    });
    const run = host.getStatePayload().runs[config.managerSessionId];
    expect(run?.status).toBe('stopped');
    expect(run?.stopReason).toBe('manual_stop');
    await passLateWorkWindow();
    expect(host.getStatePayload().runs[config.managerSessionId]).toMatchObject({
      status: 'stopped',
      stopReason: 'manual_stop',
    });
  });

  it('reattaches persisted running loops on construction', async () => {
    useLateWorkClock();
    const { persistence } = createMemoryPersistence();
    const config = createConfig();
    await persistence.set(RALPH_RUNS_KEY, {
      [config.managerSessionId]: {
        config,
        status: 'running',
        currentIteration: 0,
        iterations: [],
        updatedAt: 1,
      },
    });

    const { host, ensureServerStarted } = createHost({ persistence });

    await settleTerminalRun(host, config.managerSessionId, 'done');
    expect(ensureServerStarted).toHaveBeenCalled();
  });

  it('settles a persisted running child instead of creating a replacement', async () => {
    useLateWorkClock();
    const { persistence } = createMemoryPersistence();
    const config = createConfig();
    await persistence.set(RALPH_RUNS_KEY, {
      [config.managerSessionId]: {
        config,
        status: 'running',
        currentIteration: 1,
        iterations: [
          {
            index: 1,
            childSessionId: 'child-persisted',
            status: 'running',
            startedAt: 100,
            endedAt: null,
            filesChanged: [],
            verification: {},
          },
        ],
        updatedAt: 1,
      },
    });

    const { host, server } = createHost({ persistence });
    server.request.mockImplementation(async (method: string, path: string, body?: unknown) => {
      const pathname = requestPath(path);
      if (method === 'GET' && pathname === '/session/status') {
        return { 'child-persisted': { type: 'idle' } };
      }
      if (method === 'POST' && pathname.endsWith('/prompt_async')) {
        const sessionID = decodeURIComponent(pathname.split('/')[2] || '');
        const messageID = (body as { messageID: string }).messageID;
        setTimeout(() => {
          server.emit('event', {
            directory: config.workspaceDirectory,
            payload: {
              type: 'session.next.prompt.admitted',
              properties: { sessionID, messageID },
            },
          });
          server.emit('event', {
            directory: config.workspaceDirectory,
            payload: {
              type: 'message.updated',
              properties: {
                info: {
                  id: `assistant-${messageID}`,
                  sessionID,
                  role: 'assistant',
                  parentID: messageID,
                  time: { created: 1, completed: 2 },
                },
              },
            },
          });
          server.emit('event', {
            directory: config.workspaceDirectory,
            payload: { type: 'session.idle', properties: { sessionID } },
          });
        }, 0);
        return {};
      }
      if (method === 'GET' && pathname === '/session') return [];
      if (method === 'GET' && pathname.endsWith('/message')) {
        return [{ info: { role: 'assistant' }, parts: [{ type: 'text', text: 'lint: PASS' }] }];
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    await settleTerminalRun(host, config.managerSessionId, 'done');

    expectScopedRequest(server, 'GET', '/session/status');
    expect(
      server.request.mock.calls.some(
        ([method, path]) => method === 'POST' && requestPath(path as string) === '/session'
      )
    ).toBe(false);
    expect(
      host.getStatePayload().runs[config.managerSessionId]?.iterations[0]?.childSessionId
    ).toBe('child-persisted');
  });
});
