/* oxlint-disable anti-slop/no-module-mocking -- The adapter's logger requires a VS Code extension host. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JobInfo, ShellInfo } from '@opencode/client';
import { asRecord } from '../../../shared/type-utils';
import { OpenCodeV2Adapter } from './adapter';
import { projectV2Event } from './events';

vi.mock('../../logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const shell: ShellInfo = {
  id: 'sh_test',
  status: 'running',
  command: 'npm test',
  cwd: '/repo',
  shell: '/bin/zsh',
  file: '/output',
  metadata: { sessionID: 'ses_one' },
  time: { started: 1 },
};

/** Answers no active model execution and the given shell snapshot. */
const withShells = (shells: ShellInfo[]) =>
  new OpenCodeV2Adapter(async (_method, path) => ({
    data: path === '/api/session/active' ? {} : shells,
  }));
const status = (adapter: OpenCodeV2Adapter) =>
  adapter.request('GET', '/session/status', undefined, { directory: '/repo' });
/** ses_one is waiting on `shell`. */
const WAITING_ON_SHELL = {
  ses_one: {
    type: 'busy',
    background: true,
    backgroundStartedAt: 1,
    backgroundCommand: 'npm test',
  },
};

let stateDirectory: string;
beforeEach(async () => {
  stateDirectory = await mkdtemp(join(tmpdir(), 'varro-background-test-'));
  vi.stubEnv('VARRO_TEST_STATE_ROOT', stateDirectory);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await rm(stateDirectory, { recursive: true, force: true });
});

describe('v2 background completion', () => {
  it('does not let a model-idle update clear a child’s pending background command', () => {
    const adapter = new OpenCodeV2Adapter(async () => ({ data: {} }));
    const sessionID = 'ses_child';
    adapter.observe('shell.created', { info: { ...shell, metadata: { sessionID } } });
    adapter.observe('session.execution.succeeded', { sessionID });
    const update = {
      type: 'session.status.updated',
      data: { sessionID, status: { type: 'idle' } },
    };
    expect(projectV2Event(update, adapter.eventContext(sessionID))).toMatchObject([
      {
        type: 'session.status',
        properties: {
          sessionID,
          status: { type: 'busy', background: true, backgroundCommand: shell.command },
        },
      },
    ]);
    adapter.observe('shell.exited', { id: shell.id });
    adapter.observe('session.step.started', { sessionID });
    adapter.observe('session.execution.succeeded', { sessionID });
    expect(projectV2Event(update, adapter.eventContext(sessionID))).toMatchObject([
      { type: 'session.status', properties: { sessionID, status: { type: 'idle' } } },
    ]);
  });

  it('drops old process state on reconnect when the canonical shell snapshot is empty', async () => {
    const adapter = new OpenCodeV2Adapter(async () => ({ data: {} }));
    adapter.observe('shell.created', { info: shell }, undefined, '/repo');
    adapter.observe('session.execution.succeeded', { sessionID: 'ses_one' });
    expect(adapter.eventContext('ses_one')?.backgroundPending).toBe(true);

    adapter.reset();

    expect(adapter.eventContext('ses_one')?.backgroundPending).toBe(false);
    expect(adapter.eventContext('ses_one')?.backgroundCommand).toBeUndefined();
  });

  it('keeps awaited-job handoff alongside a service, and chat cancellation leaves the service alive', async () => {
    const service = { ...shell, id: 'sh_service', command: 'python3 tools/serve.py 18765' };
    let shells = [shell, service];
    const wire = vi.fn(async (_method: string, path: string) => ({
      data:
        path === '/api/session/active'
          ? {}
          : path.startsWith('/api/shell/sh_service')
            ? service
            : shells,
    }));
    const adapter = new OpenCodeV2Adapter(wire);
    adapter.observe('shell.created', { info: shell });
    await adapter.request('PATCH', '/session/ses_one/background-process/sh_service', {
      service: true,
    });
    adapter.observe('session.execution.succeeded', { sessionID: 'ses_one' });
    expect(adapter.eventContext('ses_one')).toMatchObject({
      backgroundPending: true,
      backgroundCommand: 'npm test',
      backgroundServices: 1,
    });
    shells = [service];
    adapter.observe('shell.exited', { id: shell.id });
    expect(await adapter.request('GET', '/session/status', undefined)).toMatchObject({
      ses_one: {
        type: 'busy',
        background: true,
        backgroundCommand: 'npm test',
        backgroundServices: 1,
      },
    });
    adapter.observe('session.step.started', { sessionID: 'ses_one' });
    adapter.observe('session.execution.succeeded', { sessionID: 'ses_one' });
    expect(await adapter.request('GET', '/session/status', undefined)).toEqual({
      ses_one: { type: 'idle', backgroundServices: 1 },
    });
    expect(
      projectV2Event(
        { type: 'session.execution.succeeded', data: { sessionID: 'ses_one' } },
        adapter.eventContext('ses_one')
      )
    ).toMatchObject([{ properties: { status: { type: 'idle', backgroundServices: 1 } } }]);
    adapter.observe('shell.created', { info: shell });
    wire.mockClear();
    adapter.observe('session.execution.succeeded', { sessionID: 'ses_one' });
    await adapter.request('POST', '/session/ses_one/abort', {});
    expect(wire.mock.calls.map(([method, path]) => [method, path])).toEqual([
      ['POST', '/api/session/ses_one/interrupt?resume=false'],
      ['DELETE', '/api/shell/sh_test'],
      ['POST', '/api/session/ses_one/interrupt?resume=false'],
    ]);
    expect(adapter.eventContext('ses_one')?.backgroundServices).toBe(1);
  });
  it('bounds command summaries and keeps multiline commands on one line', async () => {
    const command = `python3\n  tools/serve.py 18765 ${'x'.repeat(1000)}`;
    const adapter = withShells([{ ...shell, command }]);
    expect(await status(adapter)).toMatchObject({
      ses_one: { backgroundCommand: expect.stringContaining('python3 tools/serve.py 18765') },
    });
    expect(adapter.eventContext('ses_one')?.backgroundCommand?.length).toBeLessThanOrEqual(512);
    expect(adapter.eventContext('ses_one')?.backgroundCommand).not.toContain('\n');
  });
  it('waits for a background command and its resumed response after execution succeeds', () => {
    const adapter = new OpenCodeV2Adapter(async () => ({ data: [] }));
    adapter.observe('shell.created', { info: shell }, undefined, '/repo');
    adapter.observe('session.step.ended', { sessionID: 'ses_one', finish: 'stop' });
    const ended = projectV2Event(
      { type: 'session.step.ended', data: { sessionID: 'ses_one', finish: 'stop' } },
      adapter.eventContext('ses_one')
    );
    expect(ended.at(-1)).toMatchObject({
      type: 'session.status',
      properties: {
        status: {
          type: 'busy',
          background: true,
          backgroundStartedAt: 1,
          backgroundCommand: 'npm test',
        },
      },
    });
    adapter.observe('session.execution.succeeded', { sessionID: 'ses_one' });
    expect(
      projectV2Event(
        { type: 'session.execution.succeeded', data: { sessionID: 'ses_one' } },
        adapter.eventContext('ses_one')
      )
    ).toMatchObject([{ properties: { status: { type: 'busy', background: true } } }]);
    adapter.observe('shell.exited', { id: shell.id, status: 'exited', exit: 0 });
    expect(adapter.eventContext('ses_one')?.backgroundPending).toBe(true);
    expect(adapter.eventContext('ses_one')?.backgroundCommand).toBe('npm test');
    adapter.observe('session.execution.started', { sessionID: 'ses_one' });
    expect(adapter.eventContext('ses_one')?.backgroundPending).toBe(true);
    adapter.observe('session.step.started', { sessionID: 'ses_one' });
    expect(adapter.eventContext('ses_one')?.backgroundPending).toBe(false);
    adapter.observe('session.execution.succeeded', { sessionID: 'ses_one' });
    expect(
      projectV2Event(
        { type: 'session.execution.succeeded', data: { sessionID: 'ses_one' } },
        adapter.eventContext('ses_one')
      )
    ).toMatchObject([{ properties: { status: { type: 'idle' } } }]);
  });

  it('keeps waiting when one of several background commands exits', async () => {
    vi.useFakeTimers();
    const other = { ...shell, id: 'sh_second', command: 'npm run build' };
    const adapter = withShells([other]);
    adapter.observe('shell.created', { info: shell }, undefined, '/repo');
    adapter.observe('shell.created', { info: other }, undefined, '/repo');
    adapter.observe('session.execution.succeeded', { sessionID: 'ses_one' });
    adapter.observe('shell.exited', { id: shell.id, status: 'exited' });
    vi.advanceTimersByTime(60_000);
    expect(await status(adapter)).toEqual({
      ses_one: {
        type: 'busy',
        background: true,
        backgroundStartedAt: 1,
        backgroundCommand: 'npm run build',
      },
    });
  });

  it('restores background work when reopening a session with no active model execution', async () => {
    const wire = vi.fn(async (_method: string, path: string) => ({
      data: path === '/api/session/active' ? { ses_other: { type: 'running' } } : [shell],
    }));
    const adapter = new OpenCodeV2Adapter(wire);
    expect(await status(adapter)).toEqual({ ses_other: { type: 'busy' }, ...WAITING_ON_SHELL });
    expect(wire).toHaveBeenCalledWith(
      'GET',
      '/api/shell?location%5Bdirectory%5D=%2Frepo',
      undefined,
      expect.anything()
    );
  });

  it('does not let an old shell snapshot resurrect an exited command', async () => {
    let resolveShells!: (value: { data: ShellInfo[] }) => void;
    const adapter = new OpenCodeV2Adapter(async (_method, path) => {
      if (path === '/api/session/active') return { data: {} };
      return new Promise<{ data: ShellInfo[] }>((resolve) => {
        resolveShells = resolve;
      });
    });
    adapter.observe('shell.created', { info: shell }, undefined, '/repo');
    const pending = status(adapter);
    adapter.observe('shell.exited', { id: shell.id, status: 'exited' });
    resolveShells({ data: [shell] });
    expect(await pending).toEqual({});
  });

  it('recovers missed follow-up events after the bounded handoff window', async () => {
    vi.useFakeTimers();
    const adapter = withShells([]);
    adapter.observe('shell.created', { info: shell }, undefined, '/repo');
    adapter.observe('session.step.ended', { sessionID: 'ses_one', finish: 'stop' });
    adapter.observe('shell.exited', { id: shell.id, status: 'exited' });
    expect(await status(adapter)).toEqual({
      ses_one: { type: 'busy', background: true, backgroundCommand: 'npm test' },
    });
    vi.advanceTimersByTime(2_000);
    expect(await status(adapter)).toEqual({});
  });

  it.each(['failed', 'interrupted'])(
    'does not turn a %s execution back into Waiting',
    async (outcome) => {
      const adapter = withShells([shell]);
      adapter.observe('shell.created', { info: shell }, undefined, '/repo');
      adapter.observe(`session.execution.${outcome}`, { sessionID: 'ses_one' });
      expect(await status(adapter)).toEqual({});
    }
  );

  it('does not expire waiting while the command is still running', async () => {
    vi.useFakeTimers();
    const adapter = withShells([shell]);
    adapter.observe('shell.created', { info: shell }, undefined, '/repo');
    adapter.observe('session.step.ended', { sessionID: 'ses_one', finish: 'stop' });
    await status(adapter);
    vi.advanceTimersByTime(60_000);
    expect(await status(adapter)).toEqual(WAITING_ON_SHELL);
    expect(adapter.eventContext('ses_one')?.backgroundPending).toBe(true);
  });

  it('does not assign an unowned preview server to a session', async () => {
    const adapter = withShells([{ ...shell, metadata: {} }]);
    expect(await adapter.request('GET', '/session/status', undefined)).toEqual({});
  });

  it('preserves the shell-exit handoff when execution succeeds before the follow-up starts', () => {
    const adapter = new OpenCodeV2Adapter(async () => ({ data: [] }));
    adapter.observe('shell.created', { info: shell }, undefined, '/repo');
    adapter.observe('session.step.ended', { sessionID: 'ses_one', finish: 'stop' });
    adapter.observe('shell.exited', { id: shell.id, status: 'exited' });
    adapter.observe('session.execution.succeeded', { sessionID: 'ses_one' });
    expect(adapter.eventContext('ses_one')?.backgroundPending).toBe(true);
    adapter.observe('session.execution.started', { sessionID: 'ses_one' });
    adapter.observe('session.step.started', { sessionID: 'ses_one' });
    expect(adapter.eventContext('ses_one')?.backgroundPending).toBe(false);
    adapter.observe('session.execution.succeeded', { sessionID: 'ses_one' });
    expect(adapter.eventContext('ses_one')?.backgroundPending).toBe(false);
  });

  it('does not reconcile waiting work in another directory', async () => {
    vi.useFakeTimers();
    const adapter = withShells([]);
    adapter.observe('shell.created', { info: shell }, undefined, '/repo');
    adapter.observe('session.step.ended', { sessionID: 'ses_one', finish: 'stop' });
    adapter.observe('shell.exited', { id: shell.id, status: 'exited' });
    vi.advanceTimersByTime(60_000);
    await adapter.request('GET', '/session/status', undefined, { directory: '/other' });
    expect(adapter.eventContext('ses_one')?.backgroundPending).toBe(true);
  });

  it('does not let a snapshot expire a command launched while it was loading', async () => {
    let resolveShells!: (value: { data: ShellInfo[] }) => void;
    const adapter = new OpenCodeV2Adapter(async (_method, path) => {
      if (path === '/api/session/active') return { data: {} };
      return new Promise<{ data: ShellInfo[] }>((resolve) => {
        resolveShells = resolve;
      });
    });
    const pending = status(adapter);
    adapter.observe('shell.created', { info: shell }, undefined, '/repo');
    adapter.observe('session.step.ended', { sessionID: 'ses_one', finish: 'stop' });
    adapter.observe('session.execution.succeeded', { sessionID: 'ses_one' });
    resolveShells({ data: [] });
    expect(await pending).toEqual(WAITING_ON_SHELL);
  });

  describe('a turn woken by a completed subagent', () => {
    /** The session lives in /site while the editor window's folder is /window. */
    const SITE = '/site';
    const WINDOW = '/window';
    const sessionID = 'ses_site';
    const subagent: JobInfo = {
      kind: 'subagent',
      id: 'job_design',
      sessionID,
      childSessionID: 'ses_design',
      agent: 'general',
      description: 'Redesign the home page',
      status: 'running',
      time: { started: 5 },
    };
    const otherSubagent: JobInfo = {
      ...subagent,
      id: 'job_review',
      childSessionID: 'ses_review',
      description: 'Review the copy',
    };
    type Published = { sessionID: string; directory?: string; status: unknown };

    /** A native-jobs server and a publisher that, like the transport, re-reads status on demand. */
    function wokenTurnFixture(jobs: JobInfo[]) {
      const server = { jobs };
      const wire = vi.fn(async (_method: string, path: string) => {
        const url = new URL(path, 'http://localhost');
        if (path === '/api/session/active') return { data: {} };
        if (url.pathname === '/api/shell') return { data: [] };
        if (url.pathname === '/api/experimental/job') return { data: server.jobs };
        if (url.pathname.startsWith('/api/session/')) {
          const id = decodeURIComponent(url.pathname.slice('/api/session/'.length));
          return { data: { id, location: { directory: SITE } } };
        }
        throw new Error(`Unexpected request ${path}`);
      });
      const published: Published[] = [];
      let releaseRefresh!: () => void;
      const refreshGate = new Promise<void>((resolve) => {
        releaseRefresh = resolve;
      });
      const adapter: OpenCodeV2Adapter = new OpenCodeV2Adapter(
        wire,
        undefined,
        undefined,
        undefined,
        undefined,
        async (id, directory, known) => {
          if (known) {
            published.push({ sessionID: id, directory, status: known });
            return;
          }
          await refreshGate;
          const statuses = asRecord(
            await adapter.request('GET', '/session/status', undefined, { directory })
          );
          published.push({ sessionID: id, directory, status: statuses?.[id] ?? { type: 'idle' } });
        }
      );
      adapter.setServerVersion('2.2.6');
      const readStatus = (directory: string) =>
        adapter.request('GET', '/session/status', undefined, { directory });
      const observe = (type: string, data: { finish?: string } = {}) =>
        adapter.observe(type, { sessionID, ...data }, undefined, SITE);
      return { server, adapter, published, releaseRefresh, readStatus, observe };
    }

    /** The first turn starts the subagent; its result later wakes a second turn that ends. */
    async function wakeAfterDelivery(fixture: ReturnType<typeof wokenTurnFixture>) {
      const { readStatus, observe } = fixture;
      observe('session.execution.started');
      observe('session.step.started');
      observe('session.step.ended', { finish: 'stop' });
      observe('session.execution.succeeded');
      // A status read while the subagent runs caches the job snapshot.
      expect(await readStatus(SITE)).toMatchObject({
        [sessionID]: { type: 'busy', background: true, backgroundKind: 'subagent' },
      });
      fixture.server.jobs = fixture.server.jobs.filter((job) => job.id !== subagent.id);
      observe('session.execution.started');
      observe('session.step.started');
      observe('session.step.ended', { finish: 'stop' });
      observe('session.execution.succeeded');
    }

    it('reproduces the stale wait: the cached snapshot keeps the finished turn busy', async () => {
      const fixture = wokenTurnFixture([subagent]);
      await wakeAfterDelivery(fixture);
      // The projected end of the woken turn still says busy, waiting on the delivered job.
      expect(
        projectV2Event(
          { type: 'session.execution.succeeded', data: { sessionID } },
          fixture.adapter.eventContext(sessionID)
        )
      ).toMatchObject([
        {
          properties: {
            status: { type: 'busy', background: true, backgroundSessionID: 'ses_design' },
          },
        },
      ]);
      // Status reads for the window's folder never reconcile a session in another directory.
      await fixture.readStatus(WINDOW);
      expect(fixture.adapter.eventContext(sessionID)?.backgroundPending).toBe(true);
      expect(fixture.published).toEqual([]);
    });

    it('re-reads the session directory and publishes idle once the turn ends', async () => {
      const fixture = wokenTurnFixture([subagent]);
      await wakeAfterDelivery(fixture);
      fixture.releaseRefresh();
      await vi.waitFor(() =>
        expect(fixture.published).toEqual([
          { sessionID, directory: SITE, status: { type: 'idle' } },
        ])
      );
      expect(fixture.adapter.eventContext(sessionID)?.backgroundPending).toBe(false);
      expect(await fixture.readStatus(SITE)).toEqual({});
    });

    it('keeps waiting when the fresh snapshot still lists other work', async () => {
      const fixture = wokenTurnFixture([subagent, otherSubagent]);
      await wakeAfterDelivery(fixture);
      fixture.releaseRefresh();
      await vi.waitFor(() =>
        expect(fixture.published).toMatchObject([
          {
            sessionID,
            directory: SITE,
            status: {
              type: 'busy',
              background: true,
              backgroundCommand: otherSubagent.description,
              backgroundSessionID: 'ses_review',
            },
          },
        ])
      );
      expect(fixture.adapter.eventContext(sessionID)?.backgroundPending).toBe(true);
    });

    it('publishes idle to open views when a status read ends a wait', async () => {
      vi.useFakeTimers();
      const fixture = wokenTurnFixture([subagent]);
      expect(await fixture.readStatus(SITE)).toMatchObject({ [sessionID]: { background: true } });
      // The job is delivered but no turn events reach this window.
      fixture.server.jobs = [];
      expect(await fixture.readStatus(SITE)).toMatchObject({ [sessionID]: { background: true } });
      expect(fixture.published).toEqual([]);
      vi.advanceTimersByTime(2_000);
      expect(await fixture.readStatus(SITE)).toEqual({});
      expect(fixture.published).toEqual([{ sessionID, directory: SITE, status: { type: 'idle' } }]);
    });
  });

  it('stops only the waiting session shells when Stop is requested', async () => {
    const wire = vi.fn(async (_method: string, _path: string) => ({}));
    const adapter = new OpenCodeV2Adapter(wire);
    adapter.observe('shell.created', { info: shell }, undefined, '/repo');
    adapter.observe(
      'shell.created',
      { info: { ...shell, id: 'sh_other', metadata: { sessionID: 'ses_other' } } },
      undefined,
      '/repo'
    );
    adapter.observe('session.step.ended', { sessionID: 'ses_one', finish: 'stop' });
    await adapter.request('POST', '/session/ses_one/abort', {}, { directory: '/repo' });
    expect(wire.mock.calls.map(([method, path]) => [method, path])).toEqual([
      ['POST', '/api/session/ses_one/interrupt?resume=false'],
      ['DELETE', '/api/shell/sh_test?location%5Bdirectory%5D=%2Frepo'],
      ['POST', '/api/session/ses_one/interrupt?resume=false'],
    ]);
    expect(adapter.eventContext('ses_one')?.backgroundPending).toBe(false);
  });
});
