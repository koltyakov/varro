/* oxlint-disable anti-slop/no-module-mocking -- The adapter logger requires a VS Code extension host. */
import type { UnknownRecord } from '../../../shared/type-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JobInfo, SessionActive, ShellInfo } from '@opencode/client';
import { OpenCodeV2Adapter } from './adapter';

vi.mock('../../logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const shell: ShellInfo = {
  id: 'sh_one',
  status: 'running',
  command: 'npm test',
  cwd: '/repo',
  shell: '/bin/zsh',
  file: '/output',
  metadata: { sessionID: 'ses_root' },
  time: { started: 10 },
};
const shellJob: JobInfo = {
  kind: 'shell',
  id: 'job_shell',
  sessionID: 'ses_root',
  shellID: shell.id,
  command: shell.command,
  status: 'running',
  time: { started: 10 },
};
const subagentJob: JobInfo = {
  kind: 'subagent',
  id: 'job_child',
  sessionID: 'ses_root',
  childSessionID: 'ses_child',
  agent: 'explore',
  description: 'Inspect the project',
  status: 'running',
  time: { started: 20 },
};
const imageJob: JobInfo = {
  kind: 'image',
  id: 'job_image',
  sessionID: 'ses_grandchild',
  path: '/repo/image.png',
  model: 'fixture/image',
  status: 'running',
  time: { started: 30 },
};
const codeModeJob: JobInfo = {
  kind: 'codemode',
  id: 'job_codemode',
  sessionID: 'ses_root',
  status: 'running',
  time: { started: 40 },
};
const videoJob: JobInfo = {
  kind: 'video',
  id: 'job_video',
  sessionID: 'ses_root',
  path: '/repo/video.mp4',
  status: 'running',
  time: { started: 50 },
};

type FixtureSession = {
  id: string;
  parentID?: string;
  location: { directory: string };
};
type FixtureResponse = { data: unknown };
type FixtureState = {
  jobs: JobInfo[];
  shells: ShellInfo[];
  active: Record<string, SessionActive>;
  jobError?: Error;
  cancelError?: Error;
  sessions: Map<string, FixtureSession>;
};

function fixture(jobs: JobInfo[] = []) {
  const state: FixtureState = {
    jobs,
    shells: [shell],
    active: {},
    sessions: new Map([
      ['ses_root', { id: 'ses_root', location: { directory: '/repo' } }],
      ['ses_child', { id: 'ses_child', parentID: 'ses_root', location: { directory: '/repo' } }],
      [
        'ses_grandchild',
        { id: 'ses_grandchild', parentID: 'ses_child', location: { directory: '/nested' } },
      ],
      ['ses_other', { id: 'ses_other', location: { directory: '/other' } }],
    ]),
  };
  const wire = vi.fn(async (method: string, path: string): Promise<FixtureResponse> => {
    const url = new URL(path, 'http://localhost');
    if (path === '/api/session/active') return { data: state.active };
    if (url.pathname === '/api/experimental/job') {
      if (state.jobError) throw state.jobError;
      return { data: state.jobs };
    }
    if (/^\/api\/experimental\/job\/[^/]+\/cancel$/.test(url.pathname)) {
      if (state.cancelError) throw state.cancelError;
      const id = url.pathname.split('/')[4];
      state.jobs = state.jobs.filter((job) => job.id !== id);
      return { data: null };
    }
    if (/^\/api\/session\/[^/]+\/interrupt$/.test(url.pathname)) return { data: true };
    if (url.pathname === '/api/shell') return { data: state.shells };
    if (url.pathname.startsWith('/api/shell/')) {
      if (method === 'DELETE') state.jobs = state.jobs.filter((job) => job.kind !== 'shell');
      return { data: shell };
    }
    const id = decodeURIComponent(url.pathname.slice('/api/session/'.length));
    const session = state.sessions.get(id);
    if (session) return { data: session };
    throw new Error(`404 session not found: ${id}`);
  });
  const adapter = new OpenCodeV2Adapter(wire);
  adapter.setServerVersion('2.2.6');
  const status = () => adapter.request('GET', '/session/status', undefined, { directory: '/repo' });
  return { state, wire, adapter, status };
}

/** Holds the next native job snapshot until the test releases it. */
function holdJobSnapshot(wire: ReturnType<typeof fixture>['wire']) {
  const original = wire.getMockImplementation()!;
  let resolve!: (value: { data: JobInfo[] }) => void;
  wire.mockImplementation((method, path) =>
    path === '/api/experimental/job'
      ? new Promise((done) => {
          resolve = done;
        })
      : original(method, path)
  );
  return { original, release: (jobs: JobInfo[]) => resolve({ data: jobs }) };
}

/** Marks the root session's shell as a service, or as blocking work, as the webview does. */
const markService = (adapter: OpenCodeV2Adapter, service: boolean) =>
  adapter.request(
    'PATCH',
    '/session/ses_root/background-process/sh_one',
    { service },
    { directory: '/repo' }
  );

let stateDirectory: string;
beforeEach(async () => {
  stateDirectory = await mkdtemp(join(tmpdir(), 'varro-native-jobs-'));
  vi.stubEnv('VARRO_TEST_STATE_ROOT', stateDirectory);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await rm(stateDirectory, { recursive: true, force: true });
});

describe('native v2 background jobs', () => {
  it.each([shellJob, subagentJob, { ...imageJob, sessionID: 'ses_root' }, codeModeJob, videoJob])(
    'restores a $kind job without a live shell',
    async (job) => {
      const { state, wire, adapter, status } = fixture([job]);
      state.shells = [];
      expect(await status()).toMatchObject({
        ses_root: { type: 'busy', background: true, backgroundStartedAt: job.time.started },
      });
      expect(adapter.eventContext('ses_root')?.backgroundCommand).toBe(
        job.kind === 'shell'
          ? job.command
          : job.kind === 'subagent'
            ? job.description
            : job.kind === 'image' || job.kind === 'video'
              ? job.path
              : 'Code Mode script'
      );
      expect(wire).toHaveBeenCalledWith(
        'GET',
        '/api/experimental/job',
        undefined,
        expect.objectContaining({ unscoped: true })
      );
    }
  );

  it('includes nested jobs across directories without assigning unrelated work to the root', async () => {
    const descendantShell: JobInfo = {
      ...shellJob,
      id: 'job_nested',
      shellID: 'sh_nested',
      sessionID: 'ses_grandchild',
    };
    const { state, wire, adapter, status } = fixture([
      descendantShell,
      subagentJob,
      imageJob,
      { ...imageJob, id: 'job_other', sessionID: 'ses_other' },
    ]);
    state.shells = [];
    expect(await status()).toEqual({
      ses_root: {
        type: 'busy',
        background: true,
        backgroundStartedAt: 10,
        backgroundCommand: 'npm test',
      },
      ses_child: {
        type: 'busy',
        background: true,
        backgroundStartedAt: 10,
        backgroundCommand: 'npm test',
      },
    });
    expect(adapter.eventContext('ses_grandchild')?.backgroundPending).toBe(false);
    expect(adapter.eventContext('ses_other')?.backgroundPending).toBe(false);
    expect(wire.mock.calls.filter(([, path]) => path === '/api/session/ses_root')).toHaveLength(1);
    expect(
      wire.mock.calls.filter(([, path]) => path === '/api/session/ses_grandchild')
    ).toHaveLength(1);
  });

  it('uses the native snapshot rather than treating every session-owned shell as a job', async () => {
    const { status } = fixture();
    expect(await status()).toEqual({});
  });

  it.each([shellJob, subagentJob, imageJob, codeModeJob, videoJob])(
    'keeps ancestors waiting for a descendant $kind job after the parent task settles',
    async (job) => {
      const { state, status } = fixture([{ ...job, sessionID: 'ses_grandchild' }]);
      state.shells = [];
      expect(await status()).toMatchObject({
        ses_root: { background: true, backgroundStartedAt: job.time.started },
        ses_child: { background: true, backgroundStartedAt: job.time.started },
      });
    }
  );

  it.each([
    { job: shellJob, kind: undefined, childSessionID: undefined },
    { job: subagentJob, kind: 'subagent', childSessionID: 'ses_child' },
    { job: codeModeJob, kind: 'task', childSessionID: undefined },
    { job: videoJob, kind: 'task', childSessionID: undefined },
  ])('labels waiting $job.kind work by kind', async ({ job, kind, childSessionID }) => {
    const { state, adapter, status } = fixture([job]);
    state.shells = [];
    const projected = await status();
    expect(projected).toHaveProperty(['ses_root', 'type'], 'busy');
    if (kind) expect(projected).toHaveProperty(['ses_root', 'backgroundKind'], kind);
    else expect(projected).not.toHaveProperty(['ses_root', 'backgroundKind']);
    if (childSessionID)
      expect(projected).toHaveProperty(['ses_root', 'backgroundSessionID'], childSessionID);
    else expect(projected).not.toHaveProperty(['ses_root', 'backgroundSessionID']);
    expect(adapter.eventContext('ses_root')).toMatchObject({
      backgroundKind: kind,
      backgroundSessionID: childSessionID,
    });
  });

  it('describes the work named by the status when shells and subagents mix', async () => {
    const { status } = fixture([subagentJob, shellJob]);
    expect(await status()).toMatchObject({
      ses_root: {
        backgroundCommand: subagentJob.description,
        backgroundKind: 'subagent',
        backgroundSessionID: 'ses_child',
      },
    });
  });

  it.each([
    { name: 'Code Mode', job: codeModeJob, title: 'Check the build' },
    { name: 'video', job: videoJob, title: 'Render the demo' },
  ])('uses the native $name title when available', async ({ job, title }) => {
    const { status } = fixture([{ ...job, title }]);
    expect(await status()).toMatchObject({
      ses_root: { background: true, backgroundCommand: title },
    });
  });

  it.each(['completed', 'error', 'cancelled'] as const)(
    'reconciles a %s video job and its notification handoff',
    async (outcome) => {
      vi.useFakeTimers();
      const { state, status } = fixture([{ ...videoJob, status: outcome }]);
      state.shells = [];
      if (outcome === 'cancelled') {
        expect(await status()).toEqual({});
        return;
      }
      expect(await status()).toMatchObject({ ses_root: { background: true } });
      state.jobs = [];
      expect(await status()).toMatchObject({ ses_root: { background: true } });
      vi.advanceTimersByTime(2_000);
      expect(await status()).toEqual({});
    }
  );

  it.each(['completed', 'error', 'cancelled'] as const)(
    'reconciles a %s Code Mode job and its notification handoff',
    async (outcome) => {
      vi.useFakeTimers();
      const { state, status } = fixture([{ ...codeModeJob, status: outcome }]);
      state.shells = [];
      if (outcome === 'cancelled') {
        expect(await status()).toEqual({});
        return;
      }
      expect(await status()).toMatchObject({ ses_root: { background: true } });
      vi.advanceTimersByTime(60_000);
      expect(await status()).toMatchObject({ ses_root: { background: true } });
      state.jobs = [];
      expect(await status()).toMatchObject({ ses_root: { background: true } });
      vi.advanceTimersByTime(2_000);
      expect(await status()).toEqual({});
    }
  );

  it.each(['completed', 'error'] as const)(
    'waits for an unconsumed %s job and preserves the completion handoff',
    async (outcome) => {
      vi.useFakeTimers();
      const { state, status } = fixture([{ ...imageJob, sessionID: 'ses_root', status: outcome }]);
      expect(await status()).toMatchObject({ ses_root: { background: true } });
      vi.advanceTimersByTime(60_000);
      expect(await status()).toMatchObject({ ses_root: { background: true } });
      state.jobs = [];
      expect(await status()).toMatchObject({ ses_root: { background: true } });
      vi.advanceTimersByTime(2_000);
      expect(await status()).toEqual({});
    }
  );

  it('does not wait for cancelled jobs or hide active model execution', async () => {
    const { state, status } = fixture([
      { ...imageJob, sessionID: 'ses_root', status: 'cancelled' },
    ]);
    expect(await status()).toEqual({});
    state.jobs = [shellJob, subagentJob];
    state.active = { ses_root: { type: 'running' } };
    expect(await status()).toEqual({ ses_root: { type: 'busy' } });
  });

  it('keeps non-shell work pending when a shell is marked as a service', async () => {
    const { state, adapter, status } = fixture([shellJob, subagentJob]);
    await markService(adapter, true);
    expect(await status()).toMatchObject({
      ses_root: {
        background: true,
        backgroundServices: 1,
        backgroundCommand: subagentJob.description,
      },
    });
    state.jobs = [shellJob];
    adapter.observe('session.step.started', { sessionID: 'ses_root' });
    expect(await status()).toEqual({ ses_root: { type: 'idle', backgroundServices: 1 } });
    await markService(adapter, false);
    expect(await status()).toMatchObject({
      ses_root: { background: true, backgroundCommand: shell.command },
    });
  });

  it('excludes persisted descendant services from parent waiting', async () => {
    const { state, adapter, status } = fixture([shellJob]);
    await markService(adapter, true);
    state.sessions.get('ses_root')!.parentID = 'ses_child';
    state.sessions.get('ses_child')!.parentID = undefined;
    state.sessions.get('ses_root')!.location.directory = '/nested';
    state.shells = [];
    adapter.reset();
    adapter.setServerVersion('2.2.6');
    expect(await status()).toEqual({});
    expect(adapter.eventContext('ses_child')?.backgroundPending).toBe(false);
  });

  it('does not wait for a persistent descendant job without a local shell', async () => {
    const { state, status } = fixture([{ ...shellJob, sessionID: 'ses_child', persistent: true }]);
    state.shells = [];
    expect(await status()).toEqual({});
  });

  it('restores an explicit wait choice over the native persistent marker', async () => {
    const { state, adapter, status } = fixture([{ ...shellJob, persistent: true }]);
    state.shells = [{ ...shell, metadata: { ...shell.metadata, persistent: true } }];
    expect(await status()).toEqual({ ses_root: { type: 'idle', backgroundServices: 1 } });
    await markService(adapter, false);
    adapter.reset();
    adapter.setServerVersion('2.6.1');
    expect(await status()).toMatchObject({ ses_root: { background: true } });
    expect(
      await adapter.request('GET', '/session/ses_root/background-process', undefined)
    ).toMatchObject([{ service: undefined }]);
  });

  it.each(['2.0.5', '2.2.5', undefined])(
    'keeps the shell fallback for server version %s',
    async (version) => {
      const { adapter, wire, status } = fixture([imageJob]);
      adapter.setServerVersion(version);
      expect(await status()).toMatchObject({
        ses_root: { background: true, backgroundCommand: 'npm test' },
      });
      expect(wire.mock.calls.some(([, path]) => path === '/api/experimental/job')).toBe(false);
    }
  );

  it('caches an unavailable route and retries native jobs after reconnect', async () => {
    const { state, adapter, wire, status } = fixture();
    state.jobError = new Error('404 route not found');
    await status();
    expect(await status()).toMatchObject({ ses_root: { background: true } });
    expect(wire.mock.calls.filter(([, path]) => path === '/api/experimental/job')).toHaveLength(1);
    state.jobError = undefined;
    adapter.observe('server.connected', {});
    adapter.observe('session.step.started', { sessionID: 'ses_root' });
    expect(await status()).toEqual({});
    expect(wire.mock.calls.filter(([, path]) => path === '/api/experimental/job')).toHaveLength(2);
  });

  it.each(['401 Unauthorized', '500 unavailable'])(
    'does not replace pending jobs with fallback state after %s',
    async (message) => {
      const { state, adapter, status } = fixture([subagentJob]);
      await status();
      state.jobError = new Error(message);
      await expect(status()).rejects.toThrow(message);
      expect(adapter.eventContext('ses_root')?.backgroundPending).toBe(true);
      state.jobError = undefined;
      expect(await status()).toMatchObject({ ses_root: { background: true } });
    }
  );

  it.each([
    {},
    [{ kind: 'image' }],
    [{ ...videoJob, path: undefined }],
    [{ ...shellJob, persistent: 'false' }],
  ])('rejects malformed native snapshots: %j', async (response) => {
    const { wire, status } = fixture();
    const original = wire.getMockImplementation()!;
    wire.mockImplementation((method, path) =>
      path === '/api/experimental/job'
        ? Promise.resolve({ data: response })
        : original(method, path)
    );
    await expect(status()).rejects.toThrow('Invalid OpenCode v2 background');
  });

  it('preserves waiting when ancestry cannot be loaded instead of guessing ownership', async () => {
    const { adapter, wire, status } = fixture([imageJob]);
    await status();
    const original = wire.getMockImplementation()!;
    wire.mockImplementation((method, path) => {
      if (path === '/api/session/ses_child') throw new Error('503 ancestry unavailable');
      return original(method, path);
    });
    // The known location is no longer valid, so it has to be read again.
    adapter.observe('session.moved', { sessionID: 'ses_child' });
    await expect(status()).rejects.toThrow('503 ancestry unavailable');
    expect(adapter.eventContext('ses_root')?.backgroundPending).toBe(true);
  });

  it('reads the ancestry of a job once until the session changes or the events were interrupted', async () => {
    const { state, adapter, wire, status } = fixture([imageJob]);
    state.shells = [];
    const reads = () =>
      wire.mock.calls.filter(([, path]) => path.startsWith('/api/session/ses_')).length;
    expect(await status()).toMatchObject({ ses_root: { background: true } });
    const first = reads();
    expect(first).toBeGreaterThan(0);
    await status();
    expect(reads()).toBe(first);

    state.sessions.get('ses_child')!.parentID = 'ses_other';
    adapter.observe('session.moved', { sessionID: 'ses_child' });
    await status();
    expect(wire.mock.calls.some(([, path]) => path === '/api/session/ses_other')).toBe(true);

    const before = reads();
    adapter.observe('server.connected', {});
    await status();
    expect(reads()).toBeGreaterThan(before);
  });

  it('keeps a shell launched after an empty native snapshot began loading', async () => {
    const { state, adapter, wire, status } = fixture();
    state.shells = [];
    const snapshot = holdJobSnapshot(wire);
    const pending = status();
    adapter.observe('shell.created', { info: shell }, undefined, '/repo');
    adapter.observe('session.execution.succeeded', { sessionID: 'ses_root' });
    snapshot.release([]);
    expect(await pending).toMatchObject({
      ses_root: { background: true, backgroundCommand: 'npm test' },
    });
  });

  it('does not resurrect a shell that exited while the job snapshot was loading', async () => {
    const { adapter, wire, status } = fixture([shellJob]);
    const snapshot = holdJobSnapshot(wire);
    adapter.observe('shell.created', { info: shell }, undefined, '/repo');
    const pending = status();
    adapter.observe('shell.exited', { id: shell.id });
    snapshot.release([shellJob]);
    expect(await pending).toEqual({});
  });

  it('does not restore waiting after interruption during native reconciliation', async () => {
    const { adapter, wire, status } = fixture([subagentJob]);
    const snapshot = holdJobSnapshot(wire);
    const pending = status();
    adapter.observe('session.execution.interrupted', { sessionID: 'ses_root' });
    snapshot.release([subagentJob]);
    expect(await pending).toEqual({});
  });

  it('does not replace a newer job snapshot with an older empty response', async () => {
    const { state, wire, status } = fixture();
    const snapshot = holdJobSnapshot(wire);
    const pending = status();
    wire.mockImplementation(snapshot.original);
    state.jobs = [subagentJob];
    expect(await status()).toMatchObject({ ses_root: { background: true } });
    snapshot.release([]);
    expect(await pending).toMatchObject({ ses_root: { background: true } });
  });

  it('discards in-flight job state after reset', async () => {
    const { adapter, wire, status } = fixture();
    const snapshot = holdJobSnapshot(wire);
    const pending = status();
    adapter.reset();
    snapshot.release([subagentJob]);
    await expect(pending).rejects.toThrow('background status was reset');
    expect(adapter.eventContext('ses_root')?.backgroundPending).toBe(false);
  });

  it('bounds cyclic ancestry and ignores sessions deleted after the job snapshot', async () => {
    const { state, wire, status } = fixture([
      imageJob,
      { ...subagentJob, sessionID: 'ses_deleted' },
    ]);
    state.sessions.get('ses_root')!.parentID = 'ses_grandchild';
    expect(await status()).toMatchObject({
      ses_root: { background: true },
      ses_child: { background: true },
    });
    expect(wire.mock.calls.filter(([, path]) => path === '/api/session/ses_root')).toHaveLength(1);
  });
});

describe('native v2 background job cancellation', () => {
  const nestedVideo: JobInfo = { ...videoJob, id: 'job_nested_video', sessionID: 'ses_child' };
  const stopCalls = (wire: ReturnType<typeof fixture>['wire'], from: number) =>
    wire.mock.calls.slice(from).map(([method, path]) => [method, path]);
  const interrupt = ['POST', '/api/session/ses_root/interrupt?resume=false'];
  const listRunning = [
    'GET',
    '/api/experimental/job?sessionID=ses_root&descendants=true&status=running',
  ];
  const cancel = (id: string) => ['POST', `/api/experimental/job/${id}/cancel?quiet=true`];
  const stop = (adapter: OpenCodeV2Adapter) =>
    adapter.request('POST', '/session/ses_root/abort', { hold: true }, { directory: '/repo' });
  const stopProcess = (adapter: OpenCodeV2Adapter) =>
    adapter.request('DELETE', '/session/ses_root/background-process/sh_one', undefined, {
      directory: '/repo',
    });
  const shellPath = '/api/shell/sh_one?location%5Bdirectory%5D=%2Frepo';
  const shellJobsPath = '/api/experimental/job?sessionID=ses_root&kind=shell&status=running';

  it.each([false, true])(
    'stops only the selected shell job without interrupting its session (service: %s)',
    async (service) => {
      const { wire, adapter } = fixture([
        { ...shellJob, id: 'job_other', shellID: 'sh_other' },
        { ...shellJob, id: 'job_child_shell', sessionID: 'ses_child' },
        { ...shellJob, id: 'job_done', status: 'completed' },
        subagentJob,
        shellJob,
      ]);
      adapter.setServerVersion('2.4.0');
      await markService(adapter, service);
      const from = wire.mock.calls.length;
      await expect(stopProcess(adapter)).resolves.toBe(true);
      expect(stopCalls(wire, from)).toEqual([
        ['GET', shellPath],
        ['GET', shellJobsPath],
        ['POST', '/api/experimental/job/job_shell/cancel'],
      ]);
      expect(adapter.eventContext('ses_root')?.backgroundServices).toBe(0);
    }
  );

  it.each(['no job', 'missing list', 'missing cancel'])(
    'falls back to deleting the selected shell with %s',
    async (reason) => {
      const { state, wire, adapter } = fixture(reason === 'no job' ? [subagentJob] : [shellJob]);
      adapter.setServerVersion('2.5.1');
      if (reason === 'missing list') state.jobError = new Error('404 Not Found');
      if (reason === 'missing cancel') state.cancelError = new Error('404 Not Found');
      await expect(stopProcess(adapter)).resolves.toBe(true);
      expect(stopCalls(wire, 0)).toEqual([
        ['GET', shellPath],
        ['GET', shellJobsPath],
        ...(reason === 'missing cancel'
          ? [['POST', '/api/experimental/job/job_shell/cancel']]
          : []),
        ['DELETE', shellPath],
      ]);
    }
  );

  it.each(['jobError', 'cancelError'] as const)(
    'keeps the service tracked without deleting the shell on %s',
    async (failure) => {
      const { state, wire, adapter } = fixture([shellJob]);
      adapter.setServerVersion('2.4.0');
      await markService(adapter, true);
      state[failure] = new Error('500 Storage is read-only');
      await expect(stopProcess(adapter)).rejects.toThrow('500 Storage is read-only');
      expect(wire.mock.calls.some(([method]) => method === 'DELETE')).toBe(false);
      expect(adapter.eventContext('ses_root')?.backgroundServices).toBe(1);
    }
  );

  it('cancels running jobs, including descendants, instead of deleting their shells on 2.4', async () => {
    const { wire, adapter, status } = fixture([
      shellJob,
      codeModeJob,
      nestedVideo,
      { ...imageJob, id: 'job_done', sessionID: 'ses_root', status: 'completed' },
    ]);
    adapter.setServerVersion('2.4.0');
    expect(await status()).toMatchObject({ ses_root: { background: true } });
    const from = wire.mock.calls.length;
    await expect(stop(adapter)).resolves.toBe(true);
    expect(stopCalls(wire, from)).toEqual([
      interrupt,
      listRunning,
      cancel('job_shell'),
      cancel('job_codemode'),
      cancel('job_nested_video'),
      interrupt,
      listRunning,
    ]);
    expect(adapter.eventContext('ses_root')?.backgroundPending).toBe(false);
  });

  it('keeps a service shell job running when Stop cancels other work', async () => {
    const { wire, adapter, status } = fixture([shellJob, videoJob]);
    adapter.setServerVersion('2.4.0');
    await markService(adapter, true);
    expect(await status()).toMatchObject({ ses_root: { background: true, backgroundServices: 1 } });
    const from = wire.mock.calls.length;
    await stop(adapter);
    const calls = stopCalls(wire, from);
    expect(calls).toContainEqual(cancel('job_video'));
    expect(calls).not.toContainEqual(cancel('job_shell'));
    expect(calls.some(([method]) => method === 'DELETE')).toBe(false);
    expect(adapter.eventContext('ses_root')?.backgroundServices).toBe(1);
  });

  it('protects a shell first identified as persistent during chat Stop but allows a process stop', async () => {
    const { state, wire, adapter, status } = fixture([shellJob, videoJob]);
    adapter.setServerVersion('2.6.1');
    await status();
    state.jobs = [{ ...shellJob, persistent: true }, videoJob];
    const from = wire.mock.calls.length;
    await stop(adapter);
    expect(stopCalls(wire, from)).toEqual([
      interrupt,
      listRunning,
      cancel('job_video'),
      interrupt,
      listRunning,
    ]);
    const processStart = wire.mock.calls.length;
    await stopProcess(adapter);
    expect(stopCalls(wire, processStart)).toEqual([
      ['GET', shellPath],
      ['GET', shellJobsPath],
      ['POST', '/api/experimental/job/job_shell/cancel'],
    ]);
  });

  it.each(['2.2.6', '2.3.2'])(
    'keeps shell-only Stop on %s without probing the cancellation route',
    async (version) => {
      const { wire, adapter, status } = fixture([shellJob, videoJob]);
      adapter.setServerVersion(version);
      expect(await status()).toMatchObject({ ses_root: { background: true } });
      const from = wire.mock.calls.length;
      await stop(adapter);
      expect(stopCalls(wire, from)).toEqual([
        interrupt,
        ['DELETE', '/api/shell/sh_one?location%5Bdirectory%5D=%2Frepo'],
        interrupt,
      ]);
    }
  );

  it('falls back to deleting shells when the cancellation route is unavailable', async () => {
    const { state, wire, adapter, status } = fixture([shellJob]);
    adapter.setServerVersion('2.4.0');
    expect(await status()).toMatchObject({ ses_root: { background: true } });
    state.cancelError = new Error('404 Not Found');
    const from = wire.mock.calls.length;
    await stop(adapter);
    expect(stopCalls(wire, from)).toEqual([
      interrupt,
      listRunning,
      cancel('job_shell'),
      ['DELETE', '/api/shell/sh_one?location%5Bdirectory%5D=%2Frepo'],
      interrupt,
      listRunning,
    ]);
  });

  it('stops the agent and reports the command that could not be cancelled', async () => {
    const { state, wire, adapter, status } = fixture([videoJob, shellJob]);
    adapter.setServerVersion('2.4.0');
    expect(await status()).toMatchObject({ ses_root: { background: true } });
    state.cancelError = new Error('500 Storage is read-only');
    const from = wire.mock.calls.length;
    await expect(stop(adapter)).rejects.toThrow(
      /still running: .*npm test.*500 Storage is read-only/
    );
    const calls = stopCalls(wire, from);
    expect(calls[0]).toEqual(interrupt);
    expect(calls).toContainEqual(cancel('job_video'));
    expect(calls).toContainEqual(cancel('job_shell'));
    expect(adapter.eventContext('ses_root')?.backgroundPending).toBe(true);
  });

  it('stops the agent even when its background work cannot be listed', async () => {
    const { state, wire, adapter } = fixture([shellJob]);
    adapter.setServerVersion('2.4.0');
    state.jobError = new Error('503 unavailable');
    await expect(stop(adapter)).rejects.toThrow('503 unavailable');
    expect(stopCalls(wire, 0)[0]).toEqual(interrupt);
  });

  it('still cancels background work when the interrupt fails', async () => {
    const { wire, adapter } = fixture([shellJob]);
    adapter.setServerVersion('2.4.0');
    const original = wire.getMockImplementation()!;
    wire.mockImplementation((method, path) =>
      path.includes('/interrupt') ? Promise.reject(new Error('offline')) : original(method, path)
    );
    await expect(stop(adapter)).rejects.toThrow('offline');
    expect(stopCalls(wire, 0)).toContainEqual(cancel('job_shell'));
  });

  it('cancels the background work of a running agent too', async () => {
    const { state, wire, adapter, status } = fixture([videoJob]);
    adapter.setServerVersion('2.4.0');
    state.shells = [];
    state.active = { ses_root: { type: 'running' } };
    expect(await status()).toMatchObject({ ses_root: { type: 'busy' } });
    const from = wire.mock.calls.length;
    await stop(adapter);
    expect(stopCalls(wire, from)).toEqual([
      interrupt,
      listRunning,
      cancel('job_video'),
      interrupt,
      listRunning,
    ]);
  });

  it('cancels a command that the last step started while it was being stopped', async () => {
    const { state, wire, adapter } = fixture([videoJob]);
    adapter.setServerVersion('2.4.0');
    const original = wire.getMockImplementation()!;
    wire.mockImplementation(async (method, path) => {
      const response = await original(method, path);
      if (path.includes('job_video/cancel')) state.jobs = [shellJob];
      return response;
    });
    await stop(adapter);
    expect(stopCalls(wire, 0)).toContainEqual(cancel('job_shell'));
    expect(state.jobs).toEqual([]);
  });

  it('an interrupt by Varro leaves the commands of a running agent alone', async () => {
    const { state, wire, adapter, status } = fixture([videoJob]);
    adapter.setServerVersion('2.4.0');
    state.shells = [];
    state.active = { ses_root: { type: 'running' } };
    await status();
    const from = wire.mock.calls.length;
    await adapter.request('POST', '/session/ses_root/abort', {}, { directory: '/repo' });
    expect(stopCalls(wire, from)).toEqual([interrupt]);
  });

  describe('after a Stop', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());
    const observe = (
      adapter: OpenCodeV2Adapter,
      type: string,
      item?: { type: string; payload: UnknownRecord },
      inboxID = 'msg_new'
    ) =>
      adapter.observe(
        type,
        { sessionID: 'ses_root', inboxID, item },
        undefined,
        '/repo',
        Date.now() + 1
      );
    const interrupts = (wire: ReturnType<typeof fixture>['wire']) =>
      stopCalls(wire, 0).filter(([, path]) => path === interrupt[1]).length;

    it('interrupts an agent that a late subagent report wakes up', async () => {
      const { wire, adapter } = fixture([]);
      adapter.setServerVersion('2.4.0');
      await stop(adapter);
      expect(interrupts(wire)).toBe(1);
      observe(adapter, 'session.inbox.enqueued', { type: 'synthetic', payload: {} });
      observe(adapter, 'session.execution.started');
      await vi.advanceTimersByTimeAsync(300);
      expect(interrupts(wire)).toBe(2);
    });

    it('interrupts a prompt that Varro sent by itself before it knew about the Stop', async () => {
      const { wire, adapter } = fixture([]);
      adapter.setServerVersion('2.4.0');
      await stop(adapter);
      observe(adapter, 'session.inbox.enqueued', { type: 'user', payload: {} }, 'msg_0VrAuto');
      observe(adapter, 'session.execution.started');
      await vi.advanceTimersByTimeAsync(300);
      expect(interrupts(wire)).toBe(2);
    });

    it('leaves an agent alone that another app resumed', async () => {
      const { wire, adapter } = fixture([]);
      adapter.setServerVersion('2.4.0');
      let stopped = true;
      adapter.isStopped = () => stopped;
      await stop(adapter);
      observe(adapter, 'session.execution.started');
      stopped = false;
      await vi.advanceTimersByTimeAsync(300);
      expect(interrupts(wire)).toBe(1);
    });

    it('does not interrupt again when another app resumes during a cancellation', async () => {
      const { wire, adapter } = fixture([videoJob]);
      adapter.setServerVersion('2.4.0');
      let stopped = true;
      adapter.isStopped = () => stopped;
      const original = wire.getMockImplementation()!;
      wire.mockImplementation((method, path) => {
        if (path.includes('/cancel')) stopped = false;
        return original(method, path);
      });
      await stop(adapter);
      expect(interrupts(wire)).toBe(1);
    });

    it('finishes a Stop that never reached the shared file', async () => {
      const { wire, adapter } = fixture([videoJob]);
      adapter.setServerVersion('2.4.0');
      adapter.isStopped = () => false;
      await stop(adapter);
      expect(interrupts(wire)).toBe(2);
    });

    it.each([
      ['a slow steering resume succeeds', true, 1],
      ['a steering resume fails', false, 2],
    ])('the guard waits, and when %s it decides', async (_name, succeeds, count) => {
      const { wire, adapter } = fixture([]);
      adapter.setServerVersion('2.4.0');
      await stop(adapter);
      const original = wire.getMockImplementation()!;
      wire.mockImplementation(async (method, path) => {
        if (path.endsWith('/inbox')) return { data: [{ type: 'user', delivery: 'steer' }] };
        if (!path.endsWith('resume=true')) return original(method, path);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        if (!succeeds) throw new Error('offline');
        return { data: true };
      });
      const resumed = adapter
        .request('POST', '/session/ses_root/resume-steering', undefined)
        .catch(() => false);
      await vi.advanceTimersByTimeAsync(100);
      observe(adapter, 'session.execution.started');
      await vi.advanceTimersByTimeAsync(500);
      expect(interrupts(wire)).toBe(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await resumed).toBe(succeeds);
      expect(interrupts(wire)).toBe(count);
    });

    it.each(['user', 'compaction'])('leaves an agent alone that got a new %s', async (type) => {
      const { wire, adapter } = fixture([]);
      adapter.setServerVersion('2.4.0');
      await stop(adapter);
      observe(adapter, 'session.inbox.enqueued', { type, payload: {} });
      observe(adapter, 'session.execution.started');
      await vi.advanceTimersByTimeAsync(300);
      expect(interrupts(wire)).toBe(1);
    });

    it('does not touch a newer turn that another app starts during the Stop', async () => {
      const { wire, adapter } = fixture([videoJob]);
      adapter.setServerVersion('2.4.0');
      const original = wire.getMockImplementation()!;
      wire.mockImplementation((method, path) => {
        if (path.includes('/cancel'))
          observe(adapter, 'session.inbox.enqueued', { type: 'user', payload: {} });
        return original(method, path);
      });
      await stop(adapter);
      expect(interrupts(wire)).toBe(1);
    });
  });

  it('reports work that is still running after it was cancelled', async () => {
    const { wire, adapter } = fixture([shellJob]);
    adapter.setServerVersion('2.4.0');
    const original = wire.getMockImplementation()!;
    wire.mockImplementation((method, path) =>
      path.includes('/cancel') ? Promise.resolve({ data: true }) : original(method, path)
    );
    await expect(stop(adapter)).rejects.toThrow('still running: npm test');
  });
});
