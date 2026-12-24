/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- These tests model malformed OpenCode payloads and use opaque fake timer handles. */
import { describe, expect, it, vi } from 'vitest';
import type { ServerStatus } from '../shared/protocol';
import {
  SCHEDULES_CHAT_INTERVAL_MS,
  SCHEDULES_PANEL_INTERVAL_MS,
  SCHEDULES_RUNNING_INTERVAL_MS,
  SchedulesService,
  parseSchedules,
  type SchedulesServer,
} from './schedules-service';

// Polls every 5 ms instead of 50 ms; the 1 s timeout is unchanged.
const waitFor = <T>(callback: () => T | Promise<T>) => vi.waitFor(callback, { interval: 5 });

function automation(overrides: Record<string, unknown> = {}) {
  return {
    id: 'aut_1',
    name: 'Morning summary',
    projectID: 'prj_1',
    sessionID: 'ses_creator',
    directory: '/repo',
    trigger: { type: 'cron', cron: '0 9 * * 1-5' },
    tz: 'UTC',
    action: { type: 'prompt', prompt: 'Summarize issues', to: { session: 'ses_target' } },
    status: 'active',
    nextDueAt: 1_000,
    runCount: 2,
    lastRunAt: 500,
    lastOutcome: 'fired',
    lastOutput: 'Done',
    time: { created: 1, updated: 2 },
    ...overrides,
  };
}

function setup(
  options: { apiVersion?: 1 | 2; state?: ServerStatus['state']; chatVisible?: boolean } = {}
) {
  const listeners = new Set<(status: ServerStatus) => void>();
  const server = {
    apiVersion: options.apiVersion ?? 2,
    status: { state: options.state ?? 'running', url: 'http://127.0.0.1:4096' } as ServerStatus,
    request: vi.fn<SchedulesServer['request']>(async () => ({ data: [automation()] })),
    on: vi.fn((_event: 'status', listener: (status: ServerStatus) => void) =>
      listeners.add(listener)
    ),
    off: vi.fn((_event: 'status', listener: (status: ServerStatus) => void) =>
      listeners.delete(listener)
    ),
  };
  const timers: Array<{ callback: () => void; delay: number; cleared: boolean }> = [];
  let chatVisible = options.chatVisible ?? true;
  const service = new SchedulesService(server, {
    isChatVisible: () => chatVisible,
    setTimer: (callback, delay) => {
      timers.push({ callback, delay, cleared: false });
      return timers.length as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (timer) => {
      const entry = timers[Number(timer) - 1];
      if (entry) entry.cleared = true;
    },
    now: () => 42,
  });
  const pending = () => timers.filter((timer) => !timer.cleared);
  return {
    server,
    service,
    pending,
    setChatVisible: (visible: boolean) => {
      chatVisible = visible;
    },
    emitStatus: (status: ServerStatus) => {
      server.status = status;
      for (const listener of listeners) listener(status);
    },
    fire: () => {
      const timer = pending().at(-1);
      if (!timer) throw new Error('No timer is pending');
      timer.cleared = true;
      timer.callback();
    },
  };
}

describe('SchedulesService', () => {
  it('never asks a V1 server and hides the command there', async () => {
    const { service, server, pending } = setup({ apiVersion: 1 });

    await service.refresh();

    expect(server.request).not.toHaveBeenCalled();
    expect(service.state).toMatchObject({
      availability: 'unavailable',
      unsupported: true,
      reason: 'Schedules need an OpenCode V2 server.',
    });
    expect(pending()).toHaveLength(0);
  });

  it('reads the global list unscoped and skips malformed rows', async () => {
    const { service, server } = setup();
    server.request.mockResolvedValueOnce({
      data: [automation(), { id: 'broken', status: 'active' }, automation({ id: 'aut_2' })],
    });

    await service.refresh();

    expect(server.request).toHaveBeenCalledWith(
      'GET',
      '/api/experimental/automation',
      undefined,
      expect.objectContaining({ unscoped: true })
    );
    expect(service.state.availability).toBe('available');
    expect(service.state.updatedAt).toBe(42);
    expect(service.state.schedules.map((item) => item.id)).toEqual(['aut_1', 'aut_2']);
    expect(service.state.schedules[0]).toMatchObject({
      action: { type: 'prompt', session: 'ses_target' },
      trigger: { type: 'cron', cron: '0 9 * * 1-5' },
      sessionID: 'ses_creator',
    });
  });

  it('polls faster while the tab is visible and faster still while a run is in progress', async () => {
    const { service, server, pending } = setup();

    await service.refresh();
    expect(pending().at(-1)?.delay).toBe(SCHEDULES_CHAT_INTERVAL_MS);

    service.setPanelVisible(true);
    await waitFor(() => expect(server.request).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(pending().at(-1)?.delay).toBe(SCHEDULES_PANEL_INTERVAL_MS));

    server.request.mockResolvedValueOnce({ data: [automation({ running: true })] });
    await service.refresh();
    expect(pending().at(-1)?.delay).toBe(SCHEDULES_RUNNING_INTERVAL_MS);

    service.setPanelVisible(false);
    expect(pending()).toHaveLength(1);
    expect(pending()[0]?.delay).toBe(SCHEDULES_CHAT_INTERVAL_MS);
  });

  it('skips the request while no view is visible but keeps a slow timer', async () => {
    const { service, server, fire, pending, setChatVisible } = setup();
    await service.refresh();
    setChatVisible(false);

    fire();

    expect(server.request).toHaveBeenCalledOnce();
    expect(pending()).toHaveLength(1);

    setChatVisible(true);
    fire();
    await waitFor(() => expect(server.request).toHaveBeenCalledTimes(2));
  });

  it('stops polling when the route is missing and probes again after a restart', async () => {
    const { service, server, pending, emitStatus } = setup();
    server.request.mockRejectedValueOnce(new Error('404 Not Found'));

    await service.refresh();

    expect(service.state).toMatchObject({ availability: 'unavailable', unsupported: true });
    expect(service.state.reason).toContain('2.3.1');
    expect(pending()).toHaveLength(0);

    emitStatus({ state: 'stopped' });
    expect(service.state).toMatchObject({ availability: 'unavailable', unsupported: true });

    emitStatus({ state: 'running', url: 'http://127.0.0.1:4096', apiVersion: 2 });
    await waitFor(() => expect(service.state.availability).toBe('available'));
    expect(service.state.unsupported).toBe(false);
  });

  it('reports automations turned off in config', async () => {
    const { service, server, pending } = setup();
    server.request.mockRejectedValueOnce(new Error('403 Automations are disabled'));

    await service.refresh();

    expect(service.state).toMatchObject({
      availability: 'unavailable',
      unsupported: true,
      reason: 'Automations are disabled',
    });
    // Config can turn them back on without a restart.
    expect(pending()).toHaveLength(1);
  });

  it('keeps earlier rows and shows the error when a refresh fails', async () => {
    const { service, server } = setup();
    await service.refresh();
    server.request.mockRejectedValueOnce(new Error('500 Internal error'));

    await service.refresh();

    expect(service.state.schedules).toHaveLength(1);
    expect(service.state.error).toBe('500 Internal error');
  });

  it('ignores a read that finishes after the server restarted', async () => {
    const { service, server, emitStatus } = setup();
    let resolveStale: ((value: unknown) => void) | undefined;
    server.request.mockImplementationOnce(() => new Promise((resolve) => (resolveStale = resolve)));
    const stale = service.refresh();
    await waitFor(() => expect(resolveStale).toBeDefined());

    server.request.mockResolvedValueOnce({ data: [automation({ id: 'aut_new' })] });
    emitStatus({ state: 'running', url: 'http://127.0.0.1:4096', apiVersion: 2 });
    await waitFor(() => expect(service.state.schedules[0]?.id).toBe('aut_new'));

    resolveStale?.({ data: [automation({ id: 'aut_old' })] });
    await stale;
    expect(service.state.schedules.map((item) => item.id)).toEqual(['aut_new']);
  });

  it.each(['run', 'pause', 'resume', 'delete'] as const)(
    'ignores a late %s result after replacing the server, even for the same schedule ID',
    async (action) => {
      const { service, server, emitStatus } = setup();
      const status = action === 'resume' || action === 'delete' ? 'paused' : 'active';
      server.request.mockResolvedValueOnce({ data: [automation({ status })] });
      await service.refresh();
      let finish!: () => void;
      server.request.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finish = () => {
              if (action === 'run') reject(new Error('404 Not Found'));
              else resolve({ data: automation({ name: 'Old server' }) });
            };
          })
      );
      const pending =
        action === 'delete' ? service.delete('aut_1') : service.control('aut_1', action);
      emitStatus({ state: 'stopped' });
      emitStatus({ state: 'running', url: 'http://127.0.0.1:4097', apiVersion: 2 });
      await service.refresh();
      const changed = vi.fn();
      service.onDidChange(changed);
      finish();
      await pending;
      expect(changed).not.toHaveBeenCalled();
      expect(server.request).toHaveBeenCalledTimes(3);
      expect(service.state.runNow).toBe(true);
      expect(service.state.schedules[0]?.name).toBe('Morning summary');
    }
  );

  it('keeps control responses valid when only event stream health changes', async () => {
    const { service, server, emitStatus } = setup();
    await service.refresh();
    server.request.mockRejectedValueOnce(new Error('404 Not Found'));
    const run = service.control('aut_1', 'run');
    emitStatus({ state: 'running', url: 'http://127.0.0.1:4096', eventStream: 'healthy' });
    await expect(run).rejects.toThrow('2.4.5');
    expect(service.state.runNow).toBe(false);
  });

  it('pauses a schedule, shows the returned status at once, and refreshes', async () => {
    const { service, server } = setup();
    await service.refresh();
    server.request.mockResolvedValueOnce({ data: automation({ status: 'paused' }) });
    let resolveRefresh: ((value: unknown) => void) | undefined;
    server.request.mockImplementationOnce(
      () => new Promise((resolve) => (resolveRefresh = resolve))
    );

    await service.control('aut_1', 'pause');

    expect(server.request).toHaveBeenNthCalledWith(
      2,
      'POST',
      '/api/experimental/automation/aut_1/pause',
      {},
      expect.objectContaining({ unscoped: true })
    );
    expect(service.state.schedules[0]?.status).toBe('paused');
    await waitFor(() => expect(server.request).toHaveBeenCalledTimes(3));
    resolveRefresh?.({ data: [automation({ status: 'paused' })] });
  });

  it('refuses controls that do not apply before asking the server', async () => {
    const { service, server } = setup();
    server.request.mockResolvedValueOnce({
      data: [
        automation({ trigger: { type: 'event', server: 'github', event: 'push' } }),
        automation({ id: 'aut_2', status: 'done' }),
      ],
    });
    await service.refresh();

    await expect(service.control('aut_1', 'run')).rejects.toThrow('Only active timer');
    await expect(service.control('aut_2', 'resume')).rejects.toThrow('is done');
    await expect(service.control('missing', 'pause')).rejects.toThrow('no longer exists');
    expect(server.request).toHaveBeenCalledOnce();
  });

  it('hides Run now on servers older than 2.4.5', async () => {
    const { service, server } = setup();
    await service.refresh();
    server.request.mockRejectedValueOnce(new Error('404 Not Found'));
    // Controlled time lets a later re-enable of Run Now show before the final check. The
    // service's own polling uses the injected timers, not these.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await expect(service.control('aut_1', 'run')).rejects.toThrow('2.4.5');

      expect(service.state.runNow).toBe(false);
      // Under fake timers each poll also advances the fake clock.
      await waitFor(() => expect(server.request).toHaveBeenCalledTimes(3));
      await waitFor(() => expect(service.state.loading).toBe(false));
      await vi.advanceTimersByTimeAsync(1_000);
    } finally {
      vi.useRealTimers();
    }
    expect(service.state.runNow).toBe(false);
  });

  it('explains a schedule deleted elsewhere', async () => {
    const { service, server } = setup();
    await service.refresh();
    server.request.mockRejectedValueOnce(new Error('404 Automation not found: aut_1'));

    await expect(service.control('aut_1', 'pause')).rejects.toThrow(
      'This schedule no longer exists.'
    );
    expect(service.state.runNow).toBe(true);
  });

  it('deletes a schedule, removes its row at once, and refreshes', async () => {
    const { service, server } = setup();
    server.request.mockResolvedValueOnce({
      data: [automation(), automation({ id: 'aut_2', status: 'done' })],
    });
    await service.refresh();
    server.request.mockResolvedValueOnce(null);
    let resolveRefresh: ((value: unknown) => void) | undefined;
    server.request.mockImplementationOnce(
      () => new Promise((resolve) => (resolveRefresh = resolve))
    );

    await service.delete('aut_2');

    expect(server.request).toHaveBeenNthCalledWith(
      2,
      'DELETE',
      '/api/experimental/automation/aut_2',
      undefined,
      expect.objectContaining({ unscoped: true })
    );
    expect(service.state.schedules.map((item) => item.id)).toEqual(['aut_1']);
    await waitFor(() => expect(server.request).toHaveBeenCalledTimes(3));
    resolveRefresh?.({ data: [automation()] });
  });

  it('treats a schedule deleted elsewhere as deleted and reports other failures', async () => {
    const { service, server } = setup();
    server.request.mockResolvedValue({ data: [automation({ status: 'paused' })] });
    await service.refresh();
    server.request.mockRejectedValueOnce(new Error('404 Automation not found: aut_1'));

    await service.delete('aut_1');
    expect(service.state.schedules).toHaveLength(0);

    await waitFor(() => expect(service.state.schedules).toHaveLength(1));
    server.request.mockRejectedValueOnce(new Error('403 Automations are disabled'));
    await expect(service.delete('aut_1')).rejects.toThrow('Automations are disabled');
  });

  it('refuses to delete an active schedule or one that is mid-run', async () => {
    const { service, server } = setup();
    server.request.mockResolvedValueOnce({
      data: [automation(), automation({ id: 'aut_2', status: 'paused', running: true })],
    });
    await service.refresh();

    await expect(service.delete('aut_1')).rejects.toThrow('Pause this schedule');
    await expect(service.delete('aut_2')).rejects.toThrow('Pause this schedule');
    await expect(service.delete('missing')).rejects.toThrow('no longer exists');
    expect(server.request).toHaveBeenCalledOnce();
    expect(service.state.schedules).toHaveLength(2);
  });

  it('never deletes on a V1 server', async () => {
    const { service, server } = setup({ apiVersion: 1 });

    await expect(service.delete('aut_1')).rejects.toThrow('OpenCode V2');
    expect(server.request).not.toHaveBeenCalled();
  });

  it('counts only active schedules inside the given folders', async () => {
    const { service, server } = setup();
    server.request.mockResolvedValueOnce({
      data: [
        automation({ id: 'a', directory: '/repo', running: true }),
        automation({ id: 'b', directory: '/repo/packages/app', status: 'paused' }),
        automation({ id: 'c', directory: '/repo', status: 'done' }),
        automation({ id: 'd', directory: '/other' }),
        automation({ id: 'e', directory: '/repository' }),
        automation({ id: 'f', directory: '/repo/packages/app' }),
        automation({ id: 'g', directory: '/paused', status: 'paused' }),
      ],
    });
    await service.refresh();

    expect(service.summaryFor(['/repo'])).toEqual({ count: 2, running: 1 });
    expect(service.summaryFor(['/paused'])).toBeNull();
    expect(service.summaryFor(['/elsewhere'])).toBeNull();
    expect(service.summaryFor([])).toBeNull();
  });

  it('stops listening and polling when disposed', async () => {
    const { service, server, pending } = setup();
    await service.refresh();

    service.dispose();

    expect(pending()).toHaveLength(0);
    expect(server.off).toHaveBeenCalledWith('status', expect.any(Function));
  });
});

describe('parseSchedules', () => {
  it('rejects a response that is not a list', () => {
    expect(parseSchedules({ data: [] })).toBeNull();
  });

  it('truncates very long output', () => {
    const [schedule] = parseSchedules([automation({ lastOutput: 'x'.repeat(70_000) })]) ?? [];
    expect(schedule?.lastOutput?.length).toBeLessThan(70_000);
    expect(schedule?.lastOutput?.endsWith('…')).toBe(true);
  });
});
