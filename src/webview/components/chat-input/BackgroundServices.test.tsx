import { flush as flushSolid, createSignal } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import type { BackgroundProcess } from '../../../shared/background-process';
import { client } from '../../lib/client';
import { resetActiveCommandTitles } from '../../lib/active-command-title';
import {
  backgroundProcessView,
  closeBackgroundProcessView,
} from '../../lib/background-process-view';
import {
  createBackgroundServiceList,
  getBackgroundServiceRows,
  setServicePlacements,
} from '../../lib/background-services';
import { BackgroundServices } from './BackgroundServices';
import { sessionStore } from '../../lib/stores/session-store';
import { resetDefaultAppState, setState } from '../../lib/state';
import { mockIntersections } from '../../intersection.test-support';

const service: BackgroundProcess = {
  id: 'server',
  status: 'running',
  service: true,
  command: 'python3 tools/serve.py 18765',
  cwd: '/repo',
  time: { started: 1 },
};
function ComposerServices(props: { sessionID: string; directory?: string; count: number }) {
  createBackgroundServiceList(() => ({
    sessionID: props.sessionID,
    directory: props.directory,
    count: props.count,
  }));
  return (
    <BackgroundServices
      sessionID={props.sessionID}
      directory={props.directory}
      services={getBackgroundServiceRows(props.sessionID)}
      count={props.count}
    />
  );
}
let container: HTMLDivElement;
let cleanup: (() => void) | undefined;
async function settle() {
  for (let index = 0; index < 8; index++) await Promise.resolve();
}
beforeEach(() => {
  resetDefaultAppState();
  flushSolid();
  container = document.createElement('div');
  document.body.append(container);
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  vi.spyOn(client.varro, 'shellTitle').mockResolvedValue({ title: null });
  vi.spyOn(client.session, 'backgroundProcesses').mockResolvedValue([service]);
  vi.spyOn(client.session, 'backgroundProcessOutput').mockResolvedValue({
    output: '',
    cursor: 0,
    size: 0,
    truncated: false,
  });
});
afterEach(() => {
  cleanup?.();
  flushSolid();
  cleanup = undefined;
  container.remove();
  flushSolid();
  closeBackgroundProcessView();
  setServicePlacements(null);
  resetActiveCommandTitles();
  flushSolid();
  vi.restoreAllMocks();
  flushSolid();
});

describe('BackgroundServices', () => {
  it('keeps the same command row mounted through send and steering status changes', async () => {
    sessionStore.setSessionStatusEntry('ses_one', { type: 'idle', backgroundServices: 1 });
    flushSolid();
    cleanup = render(
      () => (
        <ComposerServices
          sessionID="ses_one"
          count={sessionStore.getBackgroundServiceCount('ses_one')}
        />
      ),
      container
    );
    flushSolid();
    await settle();
    flushSolid();
    const row = container.querySelector('.chat-background-service');
    for (const type of ['busy', 'idle', 'busy'] as const) {
      sessionStore.setSessionStatusEntry('ses_one', { type });
      flushSolid();
      await settle();
      flushSolid();
      expect(container.querySelector('.chat-background-service')).toBe(row);
      expect(row?.textContent).toContain(service.command);
    }
    expect(client.session.backgroundProcesses).toHaveBeenCalledTimes(1);
    sessionStore.setSessionStatusEntry('ses_one', { type: 'idle', backgroundServices: 0 });
    flushSolid();
    expect(container.querySelector('.chat-background-service')).toBeNull();
  });
  it('describes a running service and keeps its command on hover', async () => {
    const intersections = mockIntersections();
    setState(storePath('activeSessionId', 'ses_one'));
    vi.mocked(client.varro.shellTitle).mockResolvedValue({ title: 'Serving the demo' });
    cleanup = render(
      () => <ComposerServices sessionID="ses_one" directory="/repo" count={1} />,
      container
    );
    const row = () => container.querySelector('.chat-background-service');
    await vi.waitFor(() => {
      flushSolid();
      expect(row()?.querySelector('.chat-queue-label')?.textContent).toBe('Serving the demo');
    });
    expect(row()?.getAttribute('title')).toBe(service.command);
    intersections.restore();
  });
  it('shows only running services in compact queue rows, and opens the selected process without reading logs', async () => {
    vi.mocked(client.session.backgroundProcesses).mockResolvedValue([
      service,
      { ...service, id: 'job', service: false },
      { ...service, id: 'ended', status: 'exited' },
    ]);
    cleanup = render(
      () => <ComposerServices sessionID="ses_one" directory="/repo" count={1} />,
      container
    );
    flushSolid();
    await settle();
    flushSolid();
    const row = container.querySelector<HTMLButtonElement>('.chat-background-service')!;
    expect(container.querySelectorAll('[role="listitem"]')).toHaveLength(1);
    expect(row.classList.contains('chat-queue-item')).toBe(true);
    expect(
      row
        .querySelector('.chat-queue-body > .chat-background-service-icon')
        ?.getAttribute('aria-hidden')
    ).toBe('true');
    expect(row.textContent).toContain(service.command);
    row.click();
    flushSolid();
    expect(backgroundProcessView()).toEqual({
      sessionID: 'ses_one',
      directory: '/repo',
      processID: 'server',
    });
    expect(client.session.backgroundProcessOutput).not.toHaveBeenCalled();
  });
  it('does not fetch processes when there are no services', async () => {
    cleanup = render(() => <ComposerServices sessionID="ses_one" count={0} />, container);
    flushSolid();
    await settle();
    flushSolid();
    expect(container.textContent).toBe('');
    expect(client.session.backgroundProcesses).not.toHaveBeenCalled();
  });
  it('cancels stale session reads and does not carry commands to another chat', async () => {
    const [sessionID, setSessionID] = createSignal('ses_one');
    let resolve!: (processes: BackgroundProcess[]) => void;
    vi.mocked(client.session.backgroundProcesses)
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          })
      )
      .mockResolvedValue([]);
    cleanup = render(() => <ComposerServices sessionID={sessionID()} count={1} />, container);
    flushSolid();
    const signal = vi.mocked(client.session.backgroundProcesses).mock.calls[0]?.[1]?.signal;
    setSessionID('ses_two');
    flushSolid();
    resolve([service]);
    flushSolid();
    await settle();
    flushSolid();
    expect(signal?.aborted).toBe(true);
    expect(container.textContent).not.toContain(service.command);
  });
  it('keeps the current rows while a changed service count reloads', async () => {
    const [count, setCount] = createSignal(1);
    cleanup = render(() => <ComposerServices sessionID="ses_one" count={count()} />, container);
    flushSolid();
    await settle();
    flushSolid();
    let resolve!: (processes: BackgroundProcess[]) => void;
    vi.mocked(client.session.backgroundProcesses).mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        })
    );
    setCount(2);
    flushSolid();
    await settle();
    flushSolid();
    expect(container.querySelectorAll('.chat-background-service')).toHaveLength(1);
    resolve([service, { ...service, id: 'watcher', command: 'npm run watch' }]);
    await settle();
    flushSolid();
    expect(container.querySelectorAll('.chat-background-service')).toHaveLength(2);
  });
  it('lists only services the transcript does not show near its end', async () => {
    const services = ['near', 'far', 'undecided'].map((id) => ({ ...service, id, command: id }));
    vi.mocked(client.session.backgroundProcesses).mockResolvedValue(services);
    setServicePlacements(
      new Map([
        ['near', true],
        ['far', false],
      ])
    );
    cleanup = render(() => <ComposerServices sessionID="ses_one" count={3} />, container);
    flushSolid();
    await settle();
    flushSolid();
    const labels = () =>
      [...container.querySelectorAll('.chat-queue-label')].map((label) => label.textContent);
    expect(labels()).toEqual(['far']);
    setServicePlacements(new Map(services.map(({ id }) => [id, true])));
    flushSolid();
    expect(container.textContent).toBe('');
    // Without a transcript nothing else shows them.
    setServicePlacements(null);
    flushSolid();
    expect(labels()).toEqual(['near', 'far', 'undecided']);
  });
  it('keeps details accessible if loading fails', async () => {
    vi.mocked(client.session.backgroundProcesses).mockRejectedValue(new Error('Offline'));
    cleanup = render(() => <ComposerServices sessionID="ses_one" count={1} />, container);
    flushSolid();
    await settle();
    flushSolid();
    expect(
      container.querySelector('.chat-queue-body > .chat-background-service-icon')
    ).not.toBeNull();
    container.querySelector<HTMLButtonElement>('button')!.click();
    flushSolid();
    expect(backgroundProcessView()?.sessionID).toBe('ses_one');
  });
});
