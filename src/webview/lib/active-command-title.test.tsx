import { storePath } from '@solidjs/signals';
import { createSignal, flush } from 'solid-js';
import { render } from '@solidjs/web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createActiveCommandTitle, resetActiveCommandTitles } from './active-command-title';
import { mockIntersections } from '../intersection.test-support';
import { client } from './client';
import { resetDefaultAppState, setState } from './state';

type Source = Parameters<typeof createActiveCommandTitle>[0];

let container: HTMLDivElement;
let intersections: ReturnType<typeof mockIntersections>;
const cleanups: Array<() => void> = [];

function mount(source: Source) {
  const target = document.createElement('div');
  container.append(target);
  const Title = () => {
    // oxlint-disable-next-line no-unassigned-vars
    let row: HTMLSpanElement | undefined;
    const title = createActiveCommandTitle(source, () => row);
    return <span ref={row}>{title() ?? 'command'}</span>;
  };
  const dispose = render(() => <Title />, target);
  cleanups.push(dispose);
  flush();
  return { text: () => target.textContent, dispose };
}

async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  flush();
}

const running = (command = 'npm test') => ({
  command,
  sessionID: 'ses_one',
  startedAt: Date.now(),
});

describe('createActiveCommandTitle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetDefaultAppState();
    resetActiveCommandTitles();
    setState(storePath('activeSessionId', 'ses_one'));
    flush();
    intersections = mockIntersections();
    container = document.createElement('div');
    vi.spyOn(client.varro, 'shellTitle').mockResolvedValue({ title: 'Running tests' });
  });
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    flush();
    intersections.restore();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('asks after 3 seconds, and goes back to the command when it finishes', async () => {
    const [active, setActive] = createSignal<ReturnType<Source>>(running());
    const row = mount(active);
    await advance(2_900);
    expect(client.varro.shellTitle).not.toHaveBeenCalled();
    // Streaming output produces equal sources and must not restart the wait.
    setActive((current) => ({ ...current! }));
    flush();
    await advance(200);
    expect(client.varro.shellTitle).toHaveBeenCalledOnce();
    expect(row.text()).toBe('Running tests');
    setActive(null);
    flush();
    expect(row.text()).toBe('command');
  });

  it("sends the open chat's model, not the one last picked elsewhere", async () => {
    const opus = { providerID: 'claude-agent', modelID: 'opus' };
    setState(storePath('selectedModel', { providerID: 'openai', modelID: 'gpt-6-sol' }));
    setState(storePath('sessionSelectedModels', { ses_one: { ...opus, variant: 'high' } }));
    flush();
    mount(() => running());
    await advance(3_100);
    expect(client.varro.shellTitle).toHaveBeenLastCalledWith(
      { command: 'npm test', sessionID: 'ses_one', chatModel: opus },
      expect.anything()
    );
  });

  it("falls back to the composer's model, or to none", async () => {
    mount(() => running('npm test'));
    await advance(3_100);
    expect(vi.mocked(client.varro.shellTitle).mock.lastCall?.[0].chatModel).toBeNull();
    const sol = { providerID: 'openai', modelID: 'gpt-6-sol' };
    setState(storePath('selectedModel', sol));
    flush();
    mount(() => running('npm run dev'));
    await advance(3_100);
    expect(vi.mocked(client.varro.shellTitle).mock.lastCall?.[0].chatModel).toEqual(sol);
  });

  it('asks nothing for a command that finishes sooner', async () => {
    const [active, setActive] = createSignal<ReturnType<Source>>(running());
    mount(active);
    await advance(2_000);
    setActive(null);
    flush();
    await advance(10_000);
    expect(client.varro.shellTitle).not.toHaveBeenCalled();
  });

  it('waits until the row is on screen', async () => {
    intersections.setOnScreen(false);
    const row = mount(() => running());
    await advance(20_000);
    expect(client.varro.shellTitle).not.toHaveBeenCalled();
    intersections.setOnScreen(true);
    await advance(1);
    expect(client.varro.shellTitle).toHaveBeenCalledOnce();
    expect(row.text()).toBe('Running tests');
    expect(intersections.observed()).toBe(0);
  });

  it('asks nothing for a row that finishes before it is scrolled into view', async () => {
    intersections.setOnScreen(false);
    const [active, setActive] = createSignal<ReturnType<Source>>(running());
    mount(active);
    await advance(5_000);
    setActive(null);
    flush();
    intersections.setOnScreen(true);
    await advance(5_000);
    expect(client.varro.shellTitle).not.toHaveBeenCalled();
    expect(intersections.observed()).toBe(0);
  });

  it('waits while the view is hidden', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    mount(() => running());
    await advance(5_000);
    expect(client.varro.shellTitle).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await advance(1);
    expect(client.varro.shellTitle).toHaveBeenCalledOnce();
  });

  it('asks only for the open chat', async () => {
    mount(() => ({ command: 'npm test', sessionID: 'ses_other' }));
    await advance(5_000);
    expect(client.varro.shellTitle).not.toHaveBeenCalled();
    setState(storePath('activeSessionId', 'ses_other'));
    flush();
    await advance(1);
    expect(client.varro.shellTitle).toHaveBeenCalledOnce();
  });

  it('keeps one title when history shortens a long command and live events restore it', async () => {
    const full = `node -e "${'x '.repeat(400)}"`;
    const start = Date.now();
    const [command, setCommand] = createSignal(full.slice(0, 512));
    const row = mount(() => ({ command: command(), sessionID: 'ses_one', startedAt: start }));
    const answers: Array<(result: { title: string }) => void> = [];
    vi.mocked(client.varro.shellTitle).mockImplementation(
      () => new Promise((resolve) => answers.push(resolve))
    );
    await advance(3_100);
    // The text changes both while the request is in flight and after the title arrived.
    setCommand(full);
    flush();
    await advance(100);
    answers[0]!({ title: 'First title' });
    await advance(1);
    expect(row.text()).toBe('First title');
    for (const next of [full.slice(0, 512), full]) {
      setCommand(next);
      flush();
      await advance(100);
      expect(row.text()).toBe('First title');
    }
    expect(client.varro.shellTitle).toHaveBeenCalledOnce();
  });

  it('keeps the title of a service while many other commands run', async () => {
    const service = mount(() => ({ command: 'npm start', sessionID: 'ses_one' }));
    await advance(1);
    for (let index = 0; index < 60; index++) {
      mount(() => ({ command: `npm run job-${index}`, sessionID: 'ses_one' })).dispose();
      const job = mount(() => ({ command: `npm run job-${index}`, sessionID: 'ses_one' }));
      await advance(1);
      job.dispose();
    }
    expect(service.text()).toBe('Running tests');
  });

  it('describes background work right away and asks once for all its rows', async () => {
    const command = 'npm run build';
    const card = mount(() => ({ command, sessionID: 'ses_one' }));
    await advance(1);
    const waiting = mount(() => ({ command, sessionID: 'ses_one' }));
    await advance(1);
    expect(client.varro.shellTitle).toHaveBeenCalledOnce();
    expect([card.text(), waiting.text()]).toEqual(['Running tests', 'Running tests']);
  });

  it('counts only the time after a permission request', async () => {
    const start = Date.now();
    const [waitingForPermission, setWaiting] = createSignal(true);
    mount(() => ({ ...running(), startedAt: start, waitingForPermission: waitingForPermission() }));
    await advance(20_000);
    setWaiting(false);
    flush();
    await advance(2_900);
    expect(client.varro.shellTitle).not.toHaveBeenCalled();
    await advance(200);
    expect(client.varro.shellTitle).toHaveBeenCalledOnce();
  });

  it('asks nothing when turned off, and drops a title that is already shown', async () => {
    const row = mount(() => ({ command: 'npm test', sessionID: 'ses_one' }));
    await advance(1);
    expect(row.text()).toBe('Running tests');
    setState(storePath('shellTitlesEnabled', false));
    flush();
    expect(row.text()).toBe('command');
    mount(() => ({ command: 'npm run build', sessionID: 'ses_one' }));
    await advance(10_000);
    expect(client.varro.shellTitle).toHaveBeenCalledOnce();
  });

  it('keeps the command after a failure and does not ask again at once', async () => {
    vi.mocked(client.varro.shellTitle).mockRejectedValue(new Error('timeout'));
    const first = mount(() => ({ command: 'npm test', sessionID: 'ses_one' }));
    await advance(1);
    expect(first.text()).toBe('command');
    first.dispose();
    mount(() => ({ command: 'npm test', sessionID: 'ses_one' }));
    await advance(1);
    expect(client.varro.shellTitle).toHaveBeenCalledOnce();
  });
});
