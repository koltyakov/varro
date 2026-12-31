import { createSignal, flush } from 'solid-js';
import { render } from '@solidjs/web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../../types';
import type { SessionListFilter } from '../../lib/session-history';
import { SessionStatusBadges } from './HeaderBadges';
import { countStatusSessions, type StatusSession } from './status-sessions';

let container: HTMLDivElement;
let cleanup: (() => void) | undefined;

function entry(id: string, status: SessionListFilter, minutesAgo = 5): StatusSession {
  const session: Session = {
    id,
    projectID: 'project-1',
    directory: '/repo',
    title: `Title ${id}`,
    version: '1',
    time: { created: 1, updated: Date.now() - minutesAgo * 60_000 },
  };
  return { session, status, statuses: [status] };
}

function renderBadges(initial: StatusSession[]) {
  const [entries, setEntries] = createSignal(initial);
  const onOpenSession = vi.fn();
  const onOpenFilter = vi.fn();
  cleanup = render(
    () => (
      <SessionStatusBadges
        failedCount={countStatusSessions(entries(), 'failed')}
        attentionCount={countStatusSessions(entries(), 'attention')}
        planReadyCount={countStatusSessions(entries(), 'plan-ready')}
        completedCount={countStatusSessions(entries(), 'completed')}
        runningCount={countStatusSessions(entries(), 'running')}
        pendingCount={countStatusSessions(entries(), 'pending')}
        sessions={entries()}
        onOpenSession={onOpenSession}
        onOpenFailedSessions={onOpenFilter}
        onOpenAttentionSessions={onOpenFilter}
        onOpenPlanReadySessions={onOpenFilter}
        onOpenCompletedSessions={onOpenFilter}
        onOpenRunningSessions={onOpenFilter}
        onOpenPendingSessions={onOpenFilter}
      />
    ),
    container
  );
  flush();
  return { setEntries, onOpenSession, onOpenFilter };
}

const badge = (status: string) =>
  container.querySelector<HTMLButtonElement>(`.chat-header-${status}-badge`)!;
const menu = () => document.querySelector<HTMLElement>('.session-status-menu');
const rows = () => [...(menu()?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
const ages = () =>
  rows().map((row) => row.querySelector('.session-status-menu-age')?.textContent ?? '');
const focusedRow = () => document.activeElement?.getAttribute('data-session-id');

async function settle() {
  flush();
  await Promise.resolve();
  flush();
}

async function rightClick(target: HTMLElement) {
  const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  await settle();
  return event;
}

async function press(key: string) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  (document.activeElement ?? document.body).dispatchEvent(event);
  await settle();
  return event;
}

const ALL = () => [
  entry('question', 'attention'),
  entry('failed', 'failed'),
  entry('plan', 'plan-ready'),
  entry('done', 'completed'),
  entry('running', 'running'),
  entry('pending', 'pending'),
];

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  cleanup?.();
  flush();
  cleanup = undefined;
  container.remove();
});

describe('session status menu', () => {
  it.each([
    ['attention', 'question'],
    ['failed', 'failed'],
    ['plan', 'plan'],
    ['completed', 'done'],
    ['running', 'running'],
    ['pending', 'pending'],
  ])(
    'lists every session from the %s badge and starts at its status from the keyboard',
    async (name, focused) => {
      const { onOpenFilter } = renderBadges(ALL());
      badge(name).focus();
      const event = await rightClick(badge(name));

      expect(event.defaultPrevented).toBe(true);
      expect(onOpenFilter).not.toHaveBeenCalled();
      expect(rows().map((row) => row.dataset.sessionId)).toEqual([
        'question',
        'failed',
        'plan',
        'done',
        'running',
        'pending',
      ]);
      expect(focusedRow()).toBe(focused);
      expect(badge(name).getAttribute('aria-expanded')).toBe('true');
    }
  );

  it('selects no row when opened with the mouse, and arrow keys start at either end', async () => {
    renderBadges(ALL());
    await rightClick(badge('completed'));
    expect(document.activeElement).toBe(menu());
    await press('ArrowDown');
    expect(focusedRow()).toBe('question');
    await press('Escape');
    badge('completed').blur();
    await rightClick(badge('completed'));
    await press('ArrowUp');
    expect(focusedRow()).toBe('pending');
  });

  it('shows the status, title and age of a session', async () => {
    renderBadges([entry('done', 'completed')]);
    await rightClick(badge('completed'));
    const row = rows()[0]!;
    expect(row.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('Completed');
    expect(row.querySelector('.session-status-menu-title')?.textContent).toBe('Title done');
    expect(row.querySelector('.session-status-menu-age')?.textContent).toBe('5m');
  });

  it('opens the chosen session and closes', async () => {
    const { onOpenSession, onOpenFilter } = renderBadges(ALL());
    await rightClick(badge('completed'));
    rows()[4]!.click();
    await settle();
    expect(onOpenSession).toHaveBeenCalledOnce();
    expect(onOpenSession.mock.calls[0]?.[0].id).toBe('running');
    expect(onOpenSession.mock.calls[0]?.[1]).toBe(false);
    expect(onOpenFilter).not.toHaveBeenCalled();
    expect(menu()).toBeNull();
  });

  it('keeps the left click on a badge', async () => {
    const { onOpenFilter } = renderBadges(ALL());
    badge('completed').click();
    await settle();
    expect(onOpenFilter).toHaveBeenCalledOnce();
    expect(menu()).toBeNull();
  });

  it('moves with the keyboard and returns focus to the badge on Escape', async () => {
    renderBadges(ALL());
    badge('pending').focus();
    await rightClick(badge('pending'));
    await press('ArrowDown');
    expect(focusedRow()).toBe('question');
    await press('ArrowUp');
    expect(focusedRow()).toBe('pending');
    await press('Home');
    expect(focusedRow()).toBe('question');
    await press('End');
    expect(focusedRow()).toBe('pending');
    expect((await press('Escape')).defaultPrevented).toBe(true);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(badge('pending'));
  });

  it('closes on an outside click and moves to another badge', async () => {
    renderBadges(ALL());
    await rightClick(badge('completed'));
    await rightClick(badge('failed'));
    expect(document.querySelectorAll('.session-status-menu')).toHaveLength(1);
    expect(badge('failed').getAttribute('aria-expanded')).toBe('true');
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    await settle();
    expect(menu()).toBeNull();
  });

  it('holds the order and ages while open, and takes the new order when opened again', async () => {
    const { setEntries } = renderBadges([
      entry('done', 'completed', 10),
      entry('running', 'running', 20),
    ]);
    badge('running').focus();
    await rightClick(badge('running'));
    const before = rows();
    expect(ages()).toEqual(['10m', '20m']);
    expect(focusedRow()).toBe('running');

    setEntries([
      entry('new', 'attention', 0),
      entry('running', 'completed', 0),
      entry('done', 'completed', 10),
    ]);
    await settle();
    expect(rows().slice(0, 2)).toEqual(before);
    expect(rows().map((row) => row.dataset.sessionId)).toEqual(['done', 'running', 'new']);
    expect(ages()).toEqual(['10m', '20m', 'now']);
    expect(focusedRow()).toBe('running');
    expect(before[1]?.querySelector('.is-completed')).not.toBeNull();

    // The menu can move to another badge without closing first.
    await rightClick(badge('completed'));
    expect(rows().map((row) => row.dataset.sessionId)).toEqual(['new', 'running', 'done']);
    expect(ages()).toEqual(['now', 'now', '10m']);
  });

  it('keeps rows and focus while statuses change, and closes when none are left', async () => {
    const { setEntries } = renderBadges([entry('a', 'completed'), entry('b', 'running')]);
    badge('running').focus();
    await rightClick(badge('running'));
    const row = rows()[1];
    setEntries([entry('b', 'completed')]);
    await settle();
    expect(rows()).toEqual([row]);
    expect(focusedRow()).toBe('b');
    expect(row?.querySelector('.is-completed')).not.toBeNull();
    setEntries([]);
    await settle();
    expect(menu()).toBeNull();
  });
});
