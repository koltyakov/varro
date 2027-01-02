/* oxlint-disable anti-slop/no-module-mocking -- The logger opens a VS Code output channel when it loads. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerStatus } from '../shared/protocol';
import { parseServerEvent } from '../shared/protocol';
import { ExternalSessionWatcher } from './external-session-watcher';
import type { StoredSessionSequence } from './session-sequence-reader';

vi.mock('./logger', () => ({ logger: { warn: vi.fn() } }));

const START = 1_000_000;

type TestServer = { apiVersion: 1 | 2; isAttachOnly: boolean; status: ServerStatus };

function setup() {
  const server: TestServer = {
    apiVersion: 2,
    isAttachOnly: false,
    status: { state: 'running', url: 'http://localhost:4096' },
  };
  const stored = new Map<string, StoredSessionSequence>();
  const store = (id: string, seq: number, updated = START - 1) =>
    stored.set(id, { id, directory: '/repo', updated, seq });
  const changes: string[] = [];
  const view = { visible: true, busy: new Set<string>() };
  const read = vi.fn(async (_ids: readonly string[]) => [...stored.values()]);
  const dispose = vi.fn();
  const watcher = new ExternalSessionWatcher(
    server,
    {
      isChatVisible: () => view.visible,
      openSessionIDs: () => ['open'],
      isBusy: (id) => view.busy.has(id),
      onChange: ({ id, seq }) => changes.push(`${id}@${seq}`),
    },
    () => ({ read, dispose })
  );
  watchers.push(watcher);
  const announce = (sessionID: string, seq: number) =>
    watcher.handleServerEvent(
      parseServerEvent({ type: 'session.next.step.started', properties: { sessionID }, seq })!
    );
  return { server, store, changes, view, read, dispose, watcher, announce };
}

const watchers: ExternalSessionWatcher[] = [];
/** Long enough for one poll and its settling time. */
const poll = () => vi.advanceTimersByTimeAsync(1_300);

describe('ExternalSessionWatcher', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: START });
  });
  afterEach(() => {
    for (const watcher of watchers.splice(0)) watcher.dispose();
    vi.useRealTimers();
  });

  it('reports each change another process stores, once', async () => {
    const { store, changes, watcher, read } = setup();
    store('open', 4);
    store('idle', 9);
    watcher.update();
    await poll();
    expect(read).toHaveBeenLastCalledWith(['open']);
    expect(changes).toEqual([]);

    store('open', 6);
    await poll();
    await poll();
    expect(changes).toEqual(['open@6']);

    store('open', 11);
    await poll();
    expect(changes).toEqual(['open@6', 'open@11']);
  });

  it('reports a session created after watching began but not an older one seen late', async () => {
    const { store, changes, watcher } = setup();
    watcher.update();
    await poll();
    store('reopened', 7, START - 1);
    store('created', 0, START + 1);
    await poll();
    expect(changes).toEqual(['created@0']);
  });

  it('leaves changes that the event stream announces, even shortly after they are stored', async () => {
    const { store, changes, watcher, announce, read } = setup();
    store('open', 4);
    watcher.update();
    await poll();

    store('open', 5);
    // The next poll has read the new sequence and waits for the event stream to catch up.
    await vi.advanceTimersByTimeAsync(800);
    expect(read).toHaveBeenCalledTimes(3);
    announce('open', 5);
    await poll();
    expect(changes).toEqual([]);

    store('open', 6);
    await poll();
    expect(changes).toEqual(['open@6']);
  });

  it('waits until a session running on this server is idle', async () => {
    const { store, changes, view, watcher } = setup();
    store('open', 4);
    watcher.update();
    await poll();
    view.busy.add('open');
    store('open', 8);
    await poll();
    expect(changes).toEqual([]);

    view.busy.clear();
    await poll();
    expect(changes).toEqual(['open@8']);
  });

  it('reads nothing while every chat is hidden and catches up once one is shown', async () => {
    const { store, changes, view, watcher, read } = setup();
    store('open', 4);
    watcher.update();
    await poll();
    view.visible = false;
    read.mockClear();
    store('open', 5);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(read).not.toHaveBeenCalled();

    view.visible = true;
    await poll();
    expect(changes).toEqual(['open@5']);
  });

  it.each([
    ['OpenCode v1', { apiVersion: 1 as const }],
    ['an external server', { isAttachOnly: true }],
    ['a stopped server', { status: { state: 'stopped' as const } }],
    [
      'a degraded event stream',
      { status: { state: 'running' as const, url: '', eventStream: 'degraded' as const } },
    ],
  ])('does not read the database with %s', async (_name, state) => {
    const { server, watcher, read, dispose } = setup();
    watcher.update();
    await poll();
    expect(read).toHaveBeenCalled();

    Object.assign(server, state);
    watcher.update();
    expect(dispose).toHaveBeenCalledOnce();
    read.mockClear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(read).not.toHaveBeenCalled();
  });

  it('retries a failed read later with a new reader', async () => {
    const { store, changes, watcher, read, dispose } = setup();
    store('open', 4);
    watcher.update();
    await poll();
    read.mockRejectedValueOnce(new Error('database is locked'));
    store('open', 5);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(changes).toEqual([]);
    expect(dispose).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(15_000);
    expect(changes).toEqual(['open@5']);
  });
});
