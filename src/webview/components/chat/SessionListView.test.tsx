import { flush as flushSolid, type ComponentProps } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { render } from '@solidjs/web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../../types';
import type { SessionDiffSummary, WebviewMessage } from '../../../shared/protocol';
import { client } from '../../lib/client';
import { getProviderIcon } from '../../lib/provider-icons';
import {
  applyPinnedSessionsSync,
  error,
  errorRetry,
  resetDefaultAppState,
  markSessionResponseCompleted,
  markSessionResponseInterrupted,
  markSessionSeen,
  setSessions,
  setError,
  setInputText,
  setSelectedModel,
  setShowSessionPicker,
  setState,
  showSessionPicker,
  state as appState,
} from '../../lib/state';
import { applySessionListAction, emptyRecycleBin, selectSession } from '../../hooks/useOpenCode';
import { clearNewChatDraftDirectory, getComposerWorkspacePath } from '../../lib/new-chat-draft';
import {
  getSessionDiffSummaryStateForTests,
  resetSessionDiffSummaryStateForTests,
  deriveSessionIndicators,
  arrangeSubagentSessions,
  getSessionStatusIndicatorKind,
  getSubagentSessionsForParent,
  isRunningSession,
  SessionListSectionHeader,
  SessionListView,
} from './SessionListView';
import { SessionActionFeedback } from './SessionActionFeedback';
import { SessionLocationIndicator } from './SessionLocationIndicator';
import {
  applySessionShareOverride,
  resetSessionShareOverridesForTests,
} from '../../lib/session-share-overrides';
import { fixture } from '../../test-fixtures';
import { hasNestedSubagents, setSubagentListView } from '../../lib/subagent-list-view';
import {
  clipboardCheckIcon,
  compressIcon,
  gitIcon,
  flashSolidIcon,
  forwardMessageIcon,
  hourglassIcon,
  pasteClipboardIcon,
  squareIcon,
  warningCircleIcon,
} from '../../lib/ui-icons';
import { toCssUrl } from '../UiIcon';
import * as locationActions from './session-location-actions';
import { resetSessionGoalStoreForTests } from '../../lib/stores/session-goal-store';
import {
  acknowledgeVisibleChat,
  resetSessionStatusSnapshotTracking,
  sessionStore,
} from '../../lib/stores/session-store';
import { setHostAttention } from '../../lib/view-attention';

type TestRuntimeValue =
  | string
  | number
  | boolean
  | bigint
  | symbol
  | null
  | undefined
  | TestRuntimeObject
  | readonly TestRuntimeValue[];
interface TestRuntimeObject {
  readonly [key: string]: TestRuntimeValue;
  readonly type?: string;
  readonly id?: string | number;
  readonly message?: string;
}

const renameSessionMock = vi.hoisted(() => vi.fn());
const reloadSessionsMock = vi.hoisted(() => vi.fn());
const loadMoreSessionsMock = vi.hoisted(() => vi.fn());

/* oxlint-disable anti-slop/no-module-mocking -- These tests exercise SessionListView's useOpenCode module integration. */
vi.mock('../../hooks/useOpenCode', () => ({
  applySessionListAction: vi.fn(),
  deleteSession: vi.fn(),
  deleteSessionPermanently: vi.fn(),
  emptyRecycleBin: vi.fn(),
  restoreSession: vi.fn(),
  renameSession: renameSessionMock,
  reloadSessions: reloadSessionsMock,
  loadMoreSessions: loadMoreSessionsMock,
  selectSession: vi.fn(),
}));

let container: HTMLDivElement;
let cleanup: (() => void) | undefined;
const originalIntersectionObserver = globalThis.IntersectionObserver;

function session(id: string, updated: number, overrides: Partial<Session> = {}): Session {
  return {
    id,
    projectID: 'project-1',
    directory: '/repo',
    title: id,
    version: '1',
    time: { created: updated - 1_000, updated },
    summary: { files: 0, additions: 0, deletions: 0 },
    ...overrides,
  };
}

function archivedSession(id: string, updated: number) {
  const item = session(id, updated);
  item.time.archived = updated;
  return item;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function openSessionActions(row: HTMLElement, x = 40, y = 50) {
  row.dispatchEvent(
    new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: y,
    })
  );
  flushSolid();
}

function applyState(setter: Parameters<typeof setState>[0]) {
  setState(setter);
  flushSolid();
}

function openRepoWorkspace() {
  applyState(
    storePath('editorContext', {
      workspacePath: '/repo',
      workspaceFolders: [{ name: 'Repo', path: '/repo' }],
      activeFile: null,
      selection: null,
      diagnostics: [],
    })
  );
}

function unmount() {
  cleanup?.();
  flushSolid();
  cleanup = undefined;
}

function seedSessions(sessions: Session[]) {
  setSessions(sessions);
  flushSolid();
}

function renderSessionList(props: ComponentProps<typeof SessionListView> = {}) {
  cleanup = render(() => <SessionListView {...props} />, container);
  flushSolid();
}

function click(target: HTMLElement) {
  target.click();
  flushSolid();
}

function clickMenuItem(label: string) {
  click(
    Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(
      (button) => button.textContent?.trim() === label
    )!
  );
}

function mockEmptyDiffSummary(overrides: Partial<SessionDiffSummary> = {}) {
  return vi.spyOn(client.varro.session, 'diffSummary').mockResolvedValue({
    files: 0,
    additions: 0,
    deletions: 0,
    tokens: 0,
    durationMs: 0,
    activeStartedAt: null,
    ...overrides,
  });
}

/** Installs a bridge sender; the default rejects payloads postMessage could not clone. */
function installBridgeSender(
  send = vi.fn((message: TestRuntimeValue) => {
    structuredClone(message);
  })
) {
  // SAFETY: The fixture provides the bridge callback used by postMessage.
  (window as { __sendToExtension?: (message: TestRuntimeValue) => void }).__sendToExtension = send;
  return send;
}

function restoreRealTimers() {
  // Unmounting a focused input queues jsdom's focus fixup on its rendering interval.
  // Finish that frame before discarding fake timers, or later frames can stall.
  vi.advanceTimersToNextFrame();
  vi.useRealTimers();
}

function createDragDataTransfer() {
  const values = new Map<string, string>();
  const types: string[] = [];
  // SAFETY: The fixture provides the DataTransfer fields exercised by these drag tests.
  return fixture<DataTransfer>({
    types,
    effectAllowed: 'uninitialized',
    dropEffect: 'none',
    setData(type: string, value: string) {
      values.set(type, value);
      if (!types.includes(type)) types.push(type);
    },
    getData(type: string) {
      return values.get(type) ?? '';
    },
    setDragImage: vi.fn(),
  });
}

function dispatchDragEvent(target: Element, type: string, dataTransfer: DataTransfer) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
  target.dispatchEvent(event);
  return event;
}

describe('deriveSessionIndicators', () => {
  it.each(['local', 'metadata'] as const)(
    'counts %s child compaction as active work on both child and parent',
    (source) => {
      const sessions = [
        session('root', 1),
        session('child', 2, {
          parentID: 'root',
          time: { created: 1, updated: 2, compacting: source === 'metadata' ? 3 : undefined },
        }),
      ];
      seedSessions(sessions);
      if (source === 'local') setState(storePath('compactingSessionIds', ['child']));
      flushSolid();
      applyState(
        storePath('sessionStatus', {
          root: { type: 'idle' },
          child: { type: 'idle' },
        })
      );
      applyState(storePath('completedSessionResponses', { root: 10, child: 10 }));
      applyState(storePath('lastSeenSessions', { root: 0, child: 0 }));

      const indicators = deriveSessionIndicators(sessions, new Set(['child']));
      expect([...indicators.runningIds].toSorted()).toEqual(['child', 'root']);
      expect([...indicators.compactingIds].toSorted()).toEqual(['child', 'root']);
      expect(indicators.pendingIds.size).toBe(0);
      expect(indicators.newlyCompletedIds.size).toBe(0);
      expect(isRunningSession('child')).toBe(true);
    }
  );

  it('keeps failures and attention ahead of the compacting indicator', () => {
    const input = {
      isFailed: false,
      hasPendingInput: false,
      isRunning: true,
      isPending: true,
      isCompacting: true,
      isPlanReady: true,
      isCompleted: true,
    };
    expect(getSessionStatusIndicatorKind(input)).toBe('compacting');
    expect(getSessionStatusIndicatorKind({ ...input, hasPendingInput: true })).toBe('attention');
    expect(getSessionStatusIndicatorKind({ ...input, isFailed: true })).toBe('failed');
  });

  it('keeps pending waits unfinished and prefers active work in the same tree', () => {
    const sessions = [session('root', 1), session('child', 2, { parentID: 'root' })];
    seedSessions(sessions);
    applyState(
      storePath('sessionStatus', {
        root: { type: 'idle' },
        child: { type: 'busy', background: true, backgroundStartedAt: 1 },
      })
    );
    const waiting = deriveSessionIndicators(sessions, new Set(['child']));
    expect([...waiting.pendingIds].toSorted()).toEqual(['child', 'root']);
    expect(waiting.runningIds.has('root')).toBe(true);
    expect(waiting.newlyCompletedIds.has('root')).toBe(false);

    applyState(storePath('sessionStatus', 'root', { type: 'busy' }));
    const active = deriveSessionIndicators(sessions, new Set(['child']));
    expect([...active.pendingIds]).toEqual(['child']);
  });
  it('handles cyclic and deeply nested session parent data without recursive overflow', () => {
    const cyclic = [
      session('cycle-a', 1, { parentID: 'cycle-b' }),
      session('cycle-b', 2, { parentID: 'cycle-a' }),
    ];
    seedSessions(cyclic);
    expect(() => deriveSessionIndicators(cyclic)).not.toThrow();

    const depth = 15_000;
    const nested = Array.from({ length: depth }, (_, index) =>
      session(`nested-${index}`, index + 1, {
        parentID: index === 0 ? undefined : `nested-${index - 1}`,
      })
    );
    seedSessions(nested);

    const indicators = deriveSessionIndicators(nested);
    expect(indicators.subagentCounts.get('nested-0')).toBe(depth - 1);
    expect(indicators.subagentCounts.has(`nested-${depth - 1}`)).toBe(false);
  });
});

beforeEach(() => {
  vi.spyOn(client.varro.sessionHistoryScope, 'options').mockResolvedValue({
    nested: true,
    worktree: true,
  });
  resetSessionShareOverridesForTests();
  flushSolid();
  resetSessionDiffSummaryStateForTests();
  flushSolid();
  resetDefaultAppState();
  // The message lookup is cached by array and version, and the reset rewinds the version.
  applyState(storePath('messages', []));
  resetSessionStatusSnapshotTracking();
  resetSessionGoalStoreForTests();
  renameSessionMock.mockReset();
  renameSessionMock.mockResolvedValue(true);
  reloadSessionsMock.mockReset();
  reloadSessionsMock.mockResolvedValue(undefined);
  loadMoreSessionsMock.mockReset();
  loadMoreSessionsMock.mockResolvedValue(undefined);
  // jsdom has no layout, and keyboard navigation scrolls after the test body can already be done.
  HTMLElement.prototype.scrollIntoView = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  unmount();
  Reflect.deleteProperty(window, '__initialWebviewState');
  window.localStorage.clear();
  container.remove();
  flushSolid();
  // SAFETY: The fixture provides the unknown fields read by this statement.
  delete (window as { __sendToExtension?: (message: TestRuntimeValue) => void }).__sendToExtension;
  vi.restoreAllMocks();
  flushSolid();
  if (originalIntersectionObserver) {
    globalThis.IntersectionObserver = originalIntersectionObserver;
  } else {
    // SAFETY: The fixture provides the Partial<typeof globalThis> fields read by this statement.
    delete (globalThis as Partial<typeof globalThis>).IntersectionObserver;
  }
  resetSessionDiffSummaryStateForTests();
  flushSolid();
  resetSessionShareOverridesForTests();
  flushSolid();
});

describe('SessionListSectionHeader icons', () => {
  it('uses sized adapter icons and preserves the expanded chevron state', () => {
    const onToggle = vi.fn();
    cleanup = render(
      () => (
        <SessionListSectionHeader
          title="Archive"
          count={2}
          expanded={true}
          onToggle={onToggle}
          onArchive={vi.fn()}
        />
      ),
      container
    );
    flushSolid();

    const archiveIcon = container.querySelector<HTMLElement>('.session-list-section-archive-icon');
    expect(archiveIcon?.classList).toContain('ui-icon');
    expect(archiveIcon?.style.getPropertyValue('--ui-icon-width')).toBe('14px');

    const chevron = container.querySelector<HTMLElement>('.session-list-section-chevron');
    expect(chevron?.classList).toContain('ui-icon');
    expect(chevron?.classList).toContain('expanded');
    expect(chevron?.style.getPropertyValue('--ui-icon-width')).toBe('12px');

    click(container.querySelector<HTMLButtonElement>('.session-list-section-chevron-button')!);
    expect(onToggle).toHaveBeenCalledOnce();
  });
});

describe('SessionListView keyboard recovery', () => {
  it.each(['local', 'metadata'] as const)(
    'shows the compress icon in the running filter during %s compaction',
    (source) => {
      vi.useFakeTimers();
      seedSessions([session('compacting', 10), session('idle', 9)]);
      applyState(
        storePath('sessionStatus', { compacting: { type: 'idle' }, idle: { type: 'idle' } })
      );
      try {
        cleanup = render(() => <SessionListView sessionFilter="running" />, container);
        flushSolid();
        expect(container.querySelector('.session-item')).toBeNull();

        if (source === 'local') setState(storePath('compactingSessionIds', ['compacting']));
        else setState(storePath('sessions', 0, 'time', 'compacting', 11));
        flushSolid();

        expect(container.querySelectorAll('.session-item')).toHaveLength(1);
        const indicator = container.querySelector<HTMLElement>(
          '.session-status-indicator.is-compacting'
        );
        expect(indicator?.getAttribute('title')).toBe('Compacting');
        expect(indicator?.getAttribute('aria-label')).toBe('Compacting');
        expect(
          indicator
            ?.querySelector<HTMLElement>('.ui-icon')
            ?.style.getPropertyValue('--ui-icon-mask')
        ).toBe(toCssUrl(compressIcon));
        expect(container.querySelector('.session-status-indicator.is-running')).toBeNull();

        applyState(storePath('sessionStatus', 'compacting', { type: 'busy' }));
        expect(container.querySelector('.session-status-indicator.is-compacting')).not.toBeNull();
        if (source === 'local') setState(storePath('compactingSessionIds', []));
        else setState(storePath('sessions', 0, 'time', 'compacting', storePath.DELETE));
        flushSolid();
        expect(container.querySelector('.session-status-indicator.is-compacting')).toBeNull();
        expect(container.querySelector('.session-status-indicator.is-running')).not.toBeNull();

        applyState(storePath('sessionStatus', 'compacting', { type: 'idle' }));
        vi.advanceTimersByTime(1200);
        flushSolid();
        expect(container.querySelector('.session-item')).toBeNull();
      } finally {
        unmount();
        restoreRealTimers();
        flushSolid();
      }
    }
  );

  it('replaces the spinner with a counter-free hourglass after one minute of background waiting', () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    flushSolid();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    seedSessions([session('waiting', Date.now())]);
    applyState(
      storePath('sessionStatus', {
        waiting: { type: 'busy', background: true, backgroundStartedAt: Date.now() },
      })
    );
    try {
      renderSessionList();
      vi.advanceTimersByTime(59_999);
      flushSolid();
      expect(container.querySelector('.session-status-indicator.is-running')).not.toBeNull();
      vi.advanceTimersByTime(1);
      flushSolid();
      const pending = container.querySelector<HTMLElement>('.session-status-indicator.is-pending');
      expect(pending?.getAttribute('aria-label')).toBe('Pending background task');
      expect(pending?.textContent).toBe('');
      expect(
        pending?.querySelector<HTMLElement>('.ui-icon')?.style.getPropertyValue('--ui-icon-mask')
      ).toBe(toCssUrl(hourglassIcon));
      expect(container.querySelector('.session-status-indicator.is-running')).toBeNull();
      applyState(storePath('sessionStatus', 'waiting', { type: 'busy', background: false }));
      expect(container.querySelector('.session-status-indicator.is-pending')).toBeNull();
      expect(container.querySelector('.session-status-indicator.is-running')).not.toBeNull();
    } finally {
      unmount();
      restoreRealTimers();
      flushSolid();
    }
  });
  it('marks a pending session with a possibly stuck process with an orange warning icon', () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    flushSolid();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    seedSessions([session('waiting', Date.now())]);
    applyState(
      storePath('sessionStatus', {
        waiting: {
          type: 'busy',
          background: true,
          backgroundStartedAt: 1,
          backgroundStuck: 'gofmt waits on stdin.',
        },
      })
    );
    try {
      renderSessionList();
      flushSolid();
      const pending = container.querySelector<HTMLElement>('.session-status-indicator.is-pending');
      expect(pending?.classList.contains('is-stuck')).toBe(true);
      expect(pending?.getAttribute('aria-label')).toBe(
        'Background process may be stuck: gofmt waits on stdin.'
      );
      expect(
        pending?.querySelector<HTMLElement>('.ui-icon')?.style.getPropertyValue('--ui-icon-mask')
      ).toBe(toCssUrl(warningCircleIcon));
      applyState(
        storePath('sessionStatus', 'waiting', {
          type: 'busy',
          background: true,
          backgroundStartedAt: 1,
          backgroundStuck: undefined,
        })
      );
      flushSolid();
      const cleared = container.querySelector<HTMLElement>('.session-status-indicator.is-pending');
      expect(cleared?.classList.contains('is-stuck')).toBe(false);
      expect(
        cleared?.querySelector<HTMLElement>('.ui-icon')?.style.getPropertyValue('--ui-icon-mask')
      ).toBe(toCssUrl(hourglassIcon));
    } finally {
      unmount();
      restoreRealTimers();
      flushSolid();
    }
  });
  it.each(['idle', 'busy'] as const)('mounts a visible %s session with its clocks', (type) => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    seedSessions([session('visible-session', Date.now())]);
    applyState(storePath('sessionStatus', { 'visible-session': { type } }));
    renderSessionList();

    expect(container.querySelector('.session-item')?.textContent).toContain('visible-session');
    expect(setIntervalSpy.mock.calls.some(([, delay]) => delay === 1_000)).toBe(type === 'busy');
  });

  it.each([false, true])('handles Escape with no sessions, embedded=%s', (embedded) => {
    seedSessions([]);
    setShowSessionPicker(true);
    flushSolid();
    cleanup = render(() => <SessionListView embedded={embedded} />, container);
    flushSolid();
    container
      .querySelector('.session-list-view')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      );
    flushSolid();
    expect(showSessionPicker()).toBe(embedded);
  });
});

describe('SessionListView model details', () => {
  it('shares the header worktree verification with the sessions list', async () => {
    const directory = '/worktrees/feature';
    applyState(storePath('editorContext', 'workspacePath', '/repo'));
    seedSessions([
      session('worktree', Date.now(), {
        directory,
        transfer: { originDirectory: '/repo', available: true },
      }),
    ]);
    const location = vi.spyOn(client.varro.session, 'location').mockResolvedValue({
      directory,
      isGitWorktree: true,
    });
    cleanup = render(
      () => (
        <>
          <SessionListView />
          <SessionLocationIndicator
            sessionId="worktree"
            directory={directory}
            isGitWorktree={appState.sessions[0]?.isGitWorktree}
            moved={true}
          />
        </>
      ),
      container
    );
    flushSolid();

    await vi.waitFor(() => {
      flushSolid();
      expect(container.querySelector('.chat-header-location')?.getAttribute('aria-label')).toBe(
        'Session Git worktree'
      );
    });
    expect(location).toHaveBeenCalledExactlyOnceWith('worktree', { directory });
    expect(appState.sessions[0]?.isGitWorktree).toBe(true);
    const label = container.querySelector('.session-item-folder')!;
    expect(label.textContent).toBe('feature');
    expect(
      label
        .querySelector<HTMLElement>('.session-item-folder-meta-icon')
        ?.style.getPropertyValue('--ui-icon-mask')
    ).toBe(toCssUrl(gitIcon));
    expect(container.querySelector('[aria-label="Git worktree"]')).not.toBeNull();
  });

  it.each([false, true])(
    'offers location actions from a moved row icon, worktree=%s',
    (worktree) => {
      const copy = vi.spyOn(locationActions, 'copySessionFolderPath').mockResolvedValue();
      seedSessions([
        session('moved', Date.now(), {
          directory: '/outside',
          isGitWorktree: worktree,
          transfer: { originDirectory: '/repo', available: true },
        }),
      ]);
      renderSessionList();
      container
        .querySelector('.session-item-folder-meta-icon')!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      flushSolid();
      const items = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')
      );
      expect(items.some((item) => item.textContent?.trim() === 'Merge changes')).toBe(worktree);
      items
        .find(
          (item) =>
            item.textContent?.trim() === (worktree ? 'Copy worktree path' : 'Copy folder path')
        )!
        .click();
      flushSolid();
      expect(copy).toHaveBeenCalledExactlyOnceWith('/outside');
    }
  );

  it.each([false, true])(
    'uses the Git icon and path for a verified worktree, moved=%s',
    (moved) => {
      applyState(storePath('editorContext', 'workspacePath', '/repo'));
      seedSessions([
        session('worktree', Date.now(), {
          directory: '/worktrees/feature',
          isGitWorktree: true,
          transfer: moved ? { originDirectory: '/repo', available: true } : undefined,
        }),
      ]);
      renderSessionList();
      const label = container.querySelector('.session-item-folder')!;
      expect(label.textContent).toBe('feature');
      expect(label.textContent).not.toContain('Worktree:');
      expect(label.textContent).not.toContain('Moved to');
      expect(label.getAttribute('title')).toBe('/worktrees/feature');
      const icon = label.querySelector<HTMLElement>('.session-item-folder-meta-icon')!;
      expect(icon.getAttribute('aria-label')).toBe('Git worktree');
      expect(icon.style.getPropertyValue('--ui-icon-mask')).toBe(toCssUrl(gitIcon));
    }
  );

  it('hides a moved link from its origin list without deleting or switching the active conversation', async () => {
    const moved = session('moved', Date.now(), {
      directory: '/outside',
      transfer: { originDirectory: '/repo', available: false },
    });
    applyState(storePath('editorContext', 'workspacePath', '/repo'));
    seedSessions([moved, session('local', Date.now() - 1)]);
    applyState(storePath('activeSessionId', 'moved'));
    applyState(storePath('sessionsHasMore', true));
    const hide = vi.spyOn(client.varro.session, 'hideTransfer').mockResolvedValue(true);
    const reload = deferred<void>();
    reloadSessionsMock.mockReturnValueOnce(reload.promise);
    const count = vi.fn();
    cleanup = render(() => <SessionListView onPrimarySessionsCountChange={count} />, container);
    flushSolid();
    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
    const action = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')
    ).find((button) => button.textContent === 'Hide from this list');
    expect(action).toBeDefined();
    click(action!);
    await vi.waitFor(() => expect(container.querySelectorAll('.session-item')).toHaveLength(1));
    flushSolid();
    expect(container.querySelector('.session-item')?.textContent).toContain('local');
    expect(hide).toHaveBeenCalledExactlyOnceWith('moved', { directory: '/repo' });
    expect(appState.activeSessionId).toBe('moved');
    expect(appState.sessions.find((item) => item.id === 'moved')).toBeDefined();
    expect(count).toHaveBeenLastCalledWith(1);
    expect(document.querySelector('.session-item-actions-menu')).toBeNull();
    expect(reloadSessionsMock).toHaveBeenCalledOnce();
    expect(appState.sessions.find((item) => item.id === 'moved')?.transfer?.hiddenOrigins).toEqual([
      '/repo',
    ]);
    reload.resolve();
    flushSolid();
  });

  it('keeps the moved link visible and reports a failed hide', async () => {
    seedSessions([
      session('moved', Date.now(), {
        directory: '/outside',
        transfer: { originDirectory: '/repo', available: false },
      }),
    ]);
    vi.spyOn(client.varro.session, 'hideTransfer').mockRejectedValue(
      new Error('Storage unavailable')
    );
    renderSessionList();
    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
    Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
      .find((button) => button.textContent === 'Hide from this list')!
      .click();
    flushSolid();
    await vi.waitFor(() => expect(error()).toBe('Storage unavailable'));
    flushSolid();
    expect(container.querySelectorAll('.session-item')).toHaveLength(1);
    expect(reloadSessionsMock).not.toHaveBeenCalled();
  });

  it('hides only the dismissed origin when switching a multi-root list', () => {
    applyState(
      storePath('editorContext', {
        workspacePath: '/repo',
        workspaceFolders: [
          { name: 'Repo', path: '/repo' },
          { name: 'Outside', path: '/outside' },
        ],
        activeFile: null,
        selection: null,
        diagnostics: [],
      })
    );
    seedSessions([
      session('moved', Date.now(), {
        directory: '/outside',
        transfer: { originDirectory: '/repo', available: true, hiddenOrigins: ['/repo'] },
      }),
    ]);
    renderSessionList();
    expect(container.querySelectorAll('.session-item')).toHaveLength(1);
    const selector = container.querySelector('.session-list-workspace-selector')!;
    click(selector.querySelector<HTMLButtonElement>('.workspace-picker-button')!);
    selector.querySelector<HTMLButtonElement>('[data-workspace-path="/repo"]')!.click();
    flushSolid();
    expect(container.querySelectorAll('.session-item')).toHaveLength(0);
  });

  it('consumes Escape in the folder picker before the session list handles it', () => {
    applyState(
      storePath('editorContext', 'workspaceFolders', [
        { name: 'Repo', path: '/repo' },
        { name: 'Other', path: '/other' },
      ])
    );
    seedSessions([session('active', 500)]);
    setShowSessionPicker(true);
    flushSolid();
    renderSessionList();
    const trigger = container.querySelector<HTMLButtonElement>(
      '.session-list-workspace-selector .workspace-picker-button'
    )!;
    click(trigger);
    const folder = container.querySelector<HTMLButtonElement>('[data-workspace-path="/other"]')!;
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    folder.dispatchEvent(escape);
    flushSolid();
    expect(escape.defaultPrevented).toBe(true);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
    expect(showSessionPicker()).toBe(true);
  });

  it('does not restore hidden links through native search results', async () => {
    const moved = session('moved', Date.now(), {
      directory: '/outside',
      transfer: { originDirectory: '/repo', available: false, hidden: true },
    });
    seedSessions([moved]);
    vi.spyOn(client.session, 'list').mockResolvedValue({ items: [moved], hasMore: false });
    renderSessionList();
    const search = container.querySelector<HTMLInputElement>('.session-list-search-input')!;
    search.value = 'moved';
    search.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();
    await vi.waitFor(() => expect(client.session.list).toHaveBeenCalled());
    flushSolid();
    expect(container.querySelectorAll('.session-item')).toHaveLength(0);
  });

  it.each([false, true])(
    'does not offer hiding for a destination-folder session, transfer=%s',
    (transfer) => {
      applyState(storePath('editorContext', 'workspacePath', '/repo'));
      seedSessions([
        session('local', Date.now(), {
          transfer: transfer ? { originDirectory: '/other', available: true } : undefined,
        }),
      ]);
      renderSessionList();
      openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
      expect(document.querySelector('.session-item-actions-menu')?.textContent).not.toContain(
        'Hide from this list'
      );
    }
  );

  it('keeps a transferred conversation in the origin folder with a workspace-style destination label', async () => {
    applyState(
      storePath('editorContext', {
        workspacePath: '/repo',
        workspaceFolders: [
          { name: 'Repo', path: '/repo' },
          { name: 'Other', path: '/other' },
        ],
        activeFile: null,
        selection: null,
        diagnostics: [],
      })
    );
    applyState(
      storePath('sessions', [
        session('Transferred conversation', Date.now(), {
          directory: '/outside',
          transfer: { originDirectory: '/repo', available: false },
        }),
        session('Other conversation', Date.now() - 1, { directory: '/other' }),
      ])
    );
    renderSessionList();
    const selector = container.querySelector('.session-list-workspace-selector');
    selector?.querySelector<HTMLButtonElement>('.workspace-picker-button')?.click();
    flushSolid();
    selector?.querySelector<HTMLButtonElement>('[data-workspace-path="/repo"]')?.click();
    flushSolid();
    await vi.waitFor(() => expect(container.querySelectorAll('.session-item')).toHaveLength(1));
    flushSolid();
    const row = container.querySelector('.session-item');
    expect(row?.textContent).toContain('Transferred conversation');
    expect(row?.querySelector('.session-item-folder')?.textContent).toBe('Moved to outside');
    expect(row?.querySelector('.session-item-folder')?.getAttribute('title')).toBe('/outside');
    vi.mocked(selectSession).mockClear();
    row?.querySelector<HTMLButtonElement>('.session-item-main')?.click();
    flushSolid();
    expect(selectSession).toHaveBeenCalledWith(
      'Transferred conversation',
      expect.objectContaining({ directory: '/outside' })
    );
  });
  it.each([
    { nested: false, worktree: false, labels: [] },
    { nested: true, worktree: false, labels: ['Folder', 'Nested'] },
    { nested: false, worktree: true, labels: ['Folder', 'Worktree'] },
    { nested: true, worktree: true, labels: ['Folder', 'Nested', 'Worktree'] },
  ])('shows only populated scopes: $labels', async ({ nested, worktree, labels }) => {
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'directory',
      git: true,
    });
    vi.mocked(client.varro.sessionHistoryScope.options).mockResolvedValue({ nested, worktree });
    openRepoWorkspace();
    renderSessionList();
    await vi.waitFor(() =>
      expect(client.varro.sessionHistoryScope.options).toHaveBeenCalledWith('/repo', {
        older: false,
        signal: expect.any(AbortSignal),
      })
    );
    flushSolid();
    const trigger = container.querySelector<HTMLButtonElement>('.session-history-scope-trigger');
    if (labels.length === 0) {
      expect(trigger).toBeNull();
      return;
    }
    click(trigger!);
    expect(
      Array.from(container.querySelectorAll('.session-history-scope-option'), (el) =>
        el.textContent?.trim()
      )
    ).toEqual(labels);
    click(trigger!);
    click(trigger!);
    expect(client.varro.sessionHistoryScope.options).toHaveBeenCalledOnce();
    expect(reloadSessionsMock).not.toHaveBeenCalled();
  });

  describe('when the saved history mode cannot be read', () => {
    const retryButton = () =>
      container.querySelector<HTMLButtonElement>('.session-history-scope-retry');
    const trigger = () =>
      container.querySelector('[aria-haspopup="menu"][aria-label^="Session history"]');

    async function renderFailedScope() {
      const get = vi
        .spyOn(client.varro.sessionHistoryScope, 'get')
        .mockRejectedValueOnce(new Error('OpenCode request timed out'));
      const set = vi.spyOn(client.varro.sessionHistoryScope, 'set');
      openRepoWorkspace();
      renderSessionList();
      await vi.waitFor(() => expect(retryButton()).not.toBeNull());
      return { get, set };
    }

    it('offers a retry instead of a loaded mode, then restores the saved mode', async () => {
      const { get, set } = await renderFailedScope();
      expect(error()).toBe('OpenCode request timed out');
      expect(trigger()).toBeNull();
      expect(client.varro.sessionHistoryScope.options).not.toHaveBeenCalled();
      const pending = deferred<{ scope: 'project'; git: boolean; projectID: string }>();
      get.mockReturnValueOnce(pending.promise);

      click(retryButton()!);
      expect(error()).toBeNull();
      expect(retryButton()!.getAttribute('aria-disabled')).toBe('true');
      expect(retryButton()!.textContent).toBe('Retrying…');
      click(retryButton()!);
      expect(get).toHaveBeenCalledTimes(2);
      expect(get).toHaveBeenLastCalledWith('/repo');

      pending.resolve({ scope: 'project', git: true, projectID: 'project-1' });
      await vi.waitFor(() =>
        expect(trigger()?.getAttribute('aria-label')).toBe('Session history: Worktree')
      );
      expect(retryButton()).toBeNull();
      expect(error()).toBeNull();
      expect(reloadSessionsMock).toHaveBeenCalledOnce();
      expect(set).not.toHaveBeenCalled();
    });

    it('stays retryable after another failure and after the error is dismissed', async () => {
      const { get } = await renderFailedScope();
      setError(null);
      flushSolid();
      expect(retryButton()).not.toBeNull();
      get.mockRejectedValueOnce(new Error('Still unavailable'));
      click(retryButton()!);
      await vi.waitFor(() => expect(error()).toBe('Still unavailable'));
      flushSolid();
      expect(retryButton()!.getAttribute('aria-disabled')).toBe('false');
      expect(trigger()).toBeNull();
    });

    it('offers the same retry from the error banner, and withdraws it with the list', async () => {
      const { get } = await renderFailedScope();
      get.mockRejectedValueOnce(new Error('Still unavailable'));
      errorRetry()!();
      await vi.waitFor(() => expect(error()).toBe('Still unavailable'));
      expect(get).toHaveBeenCalledTimes(2);
      expect(errorRetry()).not.toBeNull();
      unmount();
      await vi.waitFor(() => expect(error()).toBeNull());
      expect(errorRetry()).toBeNull();
    });

    it('offers Retry for the selected folder when several are open', async () => {
      const get = vi
        .spyOn(client.varro.sessionHistoryScope, 'get')
        .mockRejectedValueOnce(new Error('OpenCode request timed out'));
      const set = vi.spyOn(client.varro.sessionHistoryScope, 'set');
      openRepoWorkspace();
      applyState(
        storePath('editorContext', 'workspaceFolders', [
          { name: 'Repo', path: '/repo' },
          { name: 'Other', path: '/other' },
        ])
      );
      renderSessionList();
      const selectFolder = (path: string) => {
        const selector = container.querySelector('.session-list-workspace-selector')!;
        click(selector.querySelector<HTMLButtonElement>('.workspace-picker-button')!);
        click(selector.querySelector<HTMLButtonElement>(`[data-workspace-path="${path}"]`)!);
      };
      expect(get).not.toHaveBeenCalled();
      expect(retryButton()).toBeNull();

      selectFolder('/other');
      await vi.waitFor(() => expect(retryButton()).not.toBeNull());
      expect(trigger()).toBeNull();
      setError(null);
      flushSolid();
      expect(retryButton()).not.toBeNull();

      get.mockResolvedValueOnce({ scope: 'project', git: true });
      click(retryButton()!);
      await vi.waitFor(() =>
        expect(trigger()?.getAttribute('aria-label')).toBe('Session history: Worktree')
      );
      expect(get.mock.calls).toEqual([['/other'], ['/other']]);
      expect(retryButton()).toBeNull();
      expect(set).not.toHaveBeenCalled();
    });

    it('restores the saved mode when the host reports that history is readable again', async () => {
      const { get, set } = await renderFailedScope();
      get.mockResolvedValueOnce({ scope: 'project', git: true });
      window.dispatchEvent(
        new MessageEvent('message', { data: { type: 'session/catalog-invalidated' } })
      );
      await vi.waitFor(() =>
        expect(trigger()?.getAttribute('aria-label')).toBe('Session history: Worktree')
      );
      expect(retryButton()).toBeNull();
      expect(error()).toBeNull();
      expect(set).not.toHaveBeenCalled();
    });

    it('keeps focus on Retry until the picker returns, then moves it there', async () => {
      const { get } = await renderFailedScope();
      const options = deferred<{ nested: boolean; worktree: boolean }>();
      vi.mocked(client.varro.sessionHistoryScope.options).mockReturnValueOnce(options.promise);
      get.mockRejectedValueOnce(new Error('Still unavailable'));
      retryButton()!.focus();
      click(retryButton()!);
      expect(document.activeElement).toBe(retryButton());
      await vi.waitFor(() => expect(error()).toBe('Still unavailable'));
      expect(document.activeElement).toBe(retryButton());

      get.mockResolvedValueOnce({ scope: 'project', git: true });
      click(retryButton()!);
      await vi.waitFor(() => expect(retryButton()).toBeNull());
      options.resolve({ nested: false, worktree: true });
      await vi.waitFor(() => expect(trigger()).not.toBeNull());
      expect(document.activeElement).toBe(trigger());
    });

    it.each(['before the mode loads', 'before the picker returns'])(
      'leaves focus alone when it moved elsewhere %s',
      async (moment) => {
        const { get } = await renderFailedScope();
        const mode = deferred<{ scope: 'project'; git: boolean }>();
        const options = deferred<{ nested: boolean; worktree: boolean }>();
        get.mockReturnValueOnce(mode.promise);
        vi.mocked(client.varro.sessionHistoryScope.options).mockReturnValueOnce(options.promise);
        const search = container.querySelector<HTMLInputElement>('.session-list-search-input')!;
        retryButton()!.focus();
        click(retryButton()!);
        if (moment === 'before the mode loads') search.focus();
        mode.resolve({ scope: 'project', git: true });
        await vi.waitFor(() => expect(retryButton()).toBeNull());
        search.focus();
        options.resolve({ nested: false, worktree: true });
        await vi.waitFor(() => expect(trigger()).not.toBeNull());
        expect(document.activeElement).toBe(search);
      }
    );

    it('does not take focus for a retry that never had it', async () => {
      const { get } = await renderFailedScope();
      get.mockResolvedValueOnce({ scope: 'project', git: true });
      expect(document.activeElement).toBe(document.body);
      errorRetry()!();
      await vi.waitFor(() => expect(trigger()).not.toBeNull());
      expect(document.activeElement).toBe(document.body);
    });

    it('leaves an unrelated error in place when a retry succeeds', async () => {
      const { get } = await renderFailedScope();
      setError('Something else failed');
      flushSolid();
      get.mockResolvedValueOnce({ scope: 'directory', git: true });
      click(retryButton()!);
      await vi.waitFor(() =>
        expect(trigger()?.getAttribute('aria-label')).toBe('Session history: Folder')
      );
      expect(error()).toBe('Something else failed');
      expect(reloadSessionsMock).not.toHaveBeenCalled();
    });

    it('ignores a late retry after the folder changes', async () => {
      const { get } = await renderFailedScope();
      const late = deferred<{ scope: 'project'; git: boolean }>();
      get.mockReturnValueOnce(late.promise);
      click(retryButton()!);
      get.mockResolvedValue({ scope: 'directory', git: true });
      applyState(storePath('editorContext', 'workspacePath', '/other'));
      applyState(
        storePath('editorContext', 'workspaceFolders', [{ name: 'Other', path: '/other' }])
      );
      flushSolid();
      await vi.waitFor(() => expect(get).toHaveBeenLastCalledWith('/other'));
      late.resolve({ scope: 'project', git: true });
      await vi.waitFor(() =>
        expect(trigger()?.getAttribute('aria-label')).toBe('Session history: Folder')
      );
      expect(retryButton()).toBeNull();
      expect(reloadSessionsMock).not.toHaveBeenCalled();
    });
  });

  it('offers an older history check without presenting unknown scopes as populated', async () => {
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'directory',
      git: true,
    });
    const pending = deferred<{ nested: boolean; worktree: boolean }>();
    const options = vi
      .mocked(client.varro.sessionHistoryScope.options)
      .mockResolvedValueOnce({ nested: null, worktree: false })
      .mockReturnValueOnce(pending.promise);
    openRepoWorkspace();
    renderSessionList();
    await vi.waitFor(() =>
      expect(container.querySelector('.session-history-scope-trigger')).not.toBeNull()
    );
    click(container.querySelector<HTMLButtonElement>('.session-history-scope-trigger')!);
    const menu = container.querySelector('.session-history-scope-menu')!;
    expect(menu.textContent).not.toContain('Nested');
    expect(menu.textContent).not.toContain('Worktree');
    const check = menu.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
    expect(check.textContent).toBe('Check older sessions');
    click(check);
    expect(check.disabled).toBe(true);
    expect(options).toHaveBeenLastCalledWith('/repo', {
      older: true,
      signal: expect.any(AbortSignal),
    });
    pending.resolve({ nested: true, worktree: false });
    await vi.waitFor(() => expect(menu.textContent).toContain('Nested'));
    expect(menu.textContent).not.toContain('Check older');
    expect(reloadSessionsMock).not.toHaveBeenCalled();
  });

  it('reveals a newly populated worktree without reloading sessions or changing scope', async () => {
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'directory',
      git: true,
    });
    const options = vi
      .mocked(client.varro.sessionHistoryScope.options)
      .mockResolvedValueOnce({ nested: false, worktree: false })
      .mockResolvedValue({ nested: false, worktree: true });
    openRepoWorkspace();
    renderSessionList();
    await vi.waitFor(() => expect(options).toHaveBeenCalledOnce());
    flushSolid();
    expect(container.querySelector('.session-history-scope-trigger')).toBeNull();
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'session/history-options-invalidated' },
      })
    );
    await vi.waitFor(() => expect(options).toHaveBeenCalledTimes(2));
    flushSolid();
    click(container.querySelector<HTMLButtonElement>('.session-history-scope-trigger')!);
    expect(container.querySelector('.session-history-scope-menu')?.textContent).toContain(
      'Worktree'
    );
    expect(reloadSessionsMock).not.toHaveBeenCalled();
  });

  it('refreshes open worktree groups and counts after external sessions are created', async () => {
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'project',
      git: true,
      projectID: 'project-1',
    });
    openRepoWorkspace();
    const feature = session('feature-1', Date.now(), { directory: '/worktrees/feature' });
    seedSessions([feature]);
    renderSessionList();
    await vi.waitFor(() => expect(reloadSessionsMock).toHaveBeenCalledOnce());
    reloadSessionsMock.mockImplementationOnce(async () =>
      seedSessions([
        feature,
        session('feature-2', Date.now(), { directory: '/worktrees/feature' }),
        session('other', Date.now(), { directory: '/worktrees/other' }),
      ])
    );
    window.dispatchEvent(
      new MessageEvent('message', { data: { type: 'session/history-options-invalidated' } })
    );
    flushSolid();
    expect(reloadSessionsMock).toHaveBeenCalledTimes(2);
    expect(reloadSessionsMock).toHaveBeenLastCalledWith({ fresh: true });
    expect(
      Array.from(
        container.querySelectorAll('.session-worktree-group-count'),
        (el) => el.textContent
      ).toSorted()
    ).toEqual(['(1)', '(2)']);
  });

  it('refreshes after a move and ignores an older inventory response', async () => {
    const pending = deferred<{ nested: boolean; worktree: boolean }>();
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'directory',
      git: true,
    });
    const options = vi
      .mocked(client.varro.sessionHistoryScope.options)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ nested: false, worktree: true });
    openRepoWorkspace();
    renderSessionList();
    await vi.waitFor(() => expect(options).toHaveBeenCalledOnce());
    window.dispatchEvent(
      new MessageEvent('message', {
        data: {
          type: 'session/transferred',
          payload: { sessionId: 'moved', directory: '/branch', available: true },
        },
      })
    );
    await vi.waitFor(() => expect(options).toHaveBeenCalledTimes(2));
    expect(options.mock.calls[0]?.[1]?.signal.aborted).toBe(true);
    pending.resolve({ nested: false, worktree: false });
    await pending.promise;
    flushSolid();
    click(container.querySelector<HTMLButtonElement>('.session-history-scope-trigger')!);
    expect(container.querySelector('.session-history-scope-menu')?.textContent).toContain(
      'Worktree'
    );
    expect(reloadSessionsMock).not.toHaveBeenCalled();
  });

  it.each(['descendants', 'project'] as const)(
    'sends a standalone * for the selected %s root and restores the list on clear',
    async (scope) => {
      vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({ scope, git: true });
      const match = session('older', Date.now() - 86_400_000, {
        directory: scope === 'project' ? '/branch' : '/repo/sub',
      });
      const list = vi
        .spyOn(client.session, 'list')
        .mockResolvedValue({ items: [match], hasMore: false });
      openRepoWorkspace();
      applyState(storePath('sessions', [session('local', Date.now(), { directory: '/repo' })]));
      renderSessionList();
      await vi.waitFor(() =>
        expect(container.querySelector('.session-history-scope-trigger')).not.toBeNull()
      );
      if (scope === 'project') {
        click(container.querySelector<HTMLButtonElement>('.session-worktree-group-toggle')!);
      }
      const search = container.querySelector<HTMLInputElement>('.session-list-search-input')!;
      search.value = '  *  ';
      search.dispatchEvent(new InputEvent('input', { bubbles: true }));
      flushSolid();
      await vi.waitFor(() =>
        expect(container.querySelector('.session-item-title-text')?.textContent).toBe('older')
      );
      expect(list).toHaveBeenCalledExactlyOnceWith({
        directory: '/repo',
        search: '*',
        limit: 30,
        roots: true,
        signal: expect.any(AbortSignal),
      });
      click(container.querySelector<HTMLButtonElement>('.session-list-search-clear')!);
      expect(container.querySelector('.session-item-title-text')?.textContent).toBe('local');
    }
  );

  it('continues a sparse * search, appends unique matches and cancels Load more on clear', async () => {
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'descendants',
      git: true,
    });
    const match = session('from-subfolder', Date.now(), { directory: '/repo/sub' });
    const late = session('late', Date.now(), { directory: '/repo/sub' });
    const pending = deferred<{ items: Session[]; hasMore: boolean }>();
    const list = vi
      .spyOn(client.session, 'list')
      .mockResolvedValueOnce({ items: [], hasMore: false, continuation: 4 })
      .mockResolvedValueOnce({ items: [match], hasMore: true, continuation: 5 })
      .mockResolvedValueOnce({
        items: [match, session('another', Date.now(), { directory: '/repo/sub' })],
        hasMore: true,
        continuation: 6,
      })
      .mockReturnValueOnce(pending.promise);
    openRepoWorkspace();
    applyState(storePath('sessions', [session('local', Date.now(), { directory: '/repo' })]));
    renderSessionList();
    await vi.waitFor(() =>
      expect(container.querySelector('.session-history-scope-trigger')).not.toBeNull()
    );
    const input = container.querySelector<HTMLInputElement>('.session-list-search-input')!;
    input.value = '*';
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();
    const button = () => container.querySelector<HTMLButtonElement>('.session-search-continue')!;
    await vi.waitFor(() => expect(button()?.textContent).toBe('Search older sessions'));
    expect(container.textContent).toContain('checked so far');
    click(button());
    await vi.waitFor(() => expect(button()?.textContent).toBe('Load more'));
    expect(container.textContent).toContain('from-subfolder');
    click(button());
    await vi.waitFor(() =>
      expect(container.querySelectorAll('.session-item-title-text')).toHaveLength(2)
    );
    click(button());
    expect(list.mock.calls.map(([options]) => options?.continuation)).toEqual([undefined, 4, 5, 6]);
    expect(button().disabled).toBe(true);
    click(container.querySelector<HTMLButtonElement>('.session-list-search-clear')!);
    expect(list.mock.calls[3]?.[0]?.signal?.aborted).toBe(true);
    pending.resolve({ items: [late], hasMore: false });
    await pending.promise;
    flushSolid();
    expect(button()).toBeNull();
    expect(container.querySelector('.session-item-title-text')?.textContent).toBe('local');
  });

  it('restores a saved scope without waiting for discovery and lets users leave an empty scope', async () => {
    const options = deferred<{ nested: boolean; worktree: boolean }>();
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'project',
      git: true,
    });
    vi.spyOn(client.varro.sessionHistoryScope, 'set').mockResolvedValue({
      scope: 'directory',
      git: true,
    });
    vi.mocked(client.varro.sessionHistoryScope.options).mockReturnValue(options.promise);
    openRepoWorkspace();
    renderSessionList();
    await vi.waitFor(() => expect(reloadSessionsMock).toHaveBeenCalledOnce());
    options.resolve({ nested: false, worktree: false });
    await options.promise;
    flushSolid();
    click(container.querySelector<HTMLButtonElement>('.session-history-scope-trigger')!);
    const items = container.querySelectorAll<HTMLButtonElement>('.session-history-scope-option');
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent?.trim()).toBe('Folder');
    click(items[0]!);
    expect(container.querySelector('.session-history-scope-picker')).toBeNull();
  });

  it('persists project scope from the search-row picker and hides it while searching', async () => {
    const getScope = vi
      .spyOn(client.varro.sessionHistoryScope, 'get')
      .mockResolvedValue({ scope: 'project', git: true });
    const setScope = vi
      .spyOn(client.varro.sessionHistoryScope, 'set')
      .mockResolvedValue({ scope: 'descendants', git: true });
    openRepoWorkspace();

    cleanup = render(() => <SessionListView onPrimarySessionsCountChange={vi.fn()} />, container);
    flushSolid();
    await vi.waitFor(() =>
      expect(container.querySelector('.session-history-scope-trigger')).not.toBeNull()
    );
    flushSolid();

    const trigger = container.querySelector<HTMLButtonElement>('.session-history-scope-trigger')!;
    expect(getScope).toHaveBeenCalledWith('/repo');
    expect(trigger.textContent?.trim()).toBe('Worktree');
    reloadSessionsMock.mockClear();
    click(trigger);
    const below = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.session-history-scope-option')
    ).find((option) => option.textContent?.includes('Nested'))!;
    click(below);
    await Promise.resolve();
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(setScope).toHaveBeenCalledWith('/repo', 'descendants');
    expect(reloadSessionsMock).toHaveBeenCalledOnce();

    const search = container.querySelector<HTMLInputElement>('.session-list-search-input')!;
    search.value = 'active';
    search.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();
    expect(container.querySelector('.session-history-scope-picker')).toBeNull();

    click(container.querySelector<HTMLButtonElement>('.session-list-search-clear')!);
    expect(container.querySelector('.session-history-scope-trigger')?.textContent).toContain(
      'Nested'
    );
    expect(getScope).toHaveBeenCalledOnce();
    expect(client.varro.sessionHistoryScope.options).toHaveBeenCalledOnce();
    expect(reloadSessionsMock).toHaveBeenCalledOnce();
  });

  it('updates the scope picker immediately while persistence remains pending', async () => {
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'directory',
      git: true,
    });
    let resolveSet!: (result: { scope: 'descendants'; git: true }) => void;
    const setRequest = new Promise<{ scope: 'descendants'; git: true }>((resolve) => {
      resolveSet = resolve;
    });
    vi.spyOn(client.varro.sessionHistoryScope, 'set').mockReturnValue(setRequest);
    openRepoWorkspace();

    renderSessionList();
    await vi.waitFor(() => {
      expect(container.querySelector('.session-history-scope-trigger')?.textContent).toContain(
        'Folder'
      );
    });
    flushSolid();
    const trigger = container.querySelector<HTMLButtonElement>('.session-history-scope-trigger')!;
    click(trigger);
    const nested = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.session-history-scope-option')
    ).find((option) => option.textContent?.includes('Nested'))!;
    click(nested);

    expect(trigger.textContent).toContain('Nested');
    expect(container.querySelector('.session-history-scope-menu')).toBeNull();
    expect(reloadSessionsMock).not.toHaveBeenCalled();

    resolveSet({ scope: 'descendants', git: true });
    flushSolid();
    await vi.waitFor(() => expect(reloadSessionsMock).toHaveBeenCalledOnce());
    flushSolid();
  });

  it('ignores a scope save that completes after the directory changes', async () => {
    const save = deferred<{ scope: 'directory'; git: true }>();
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockImplementation(async (directory) => ({
      scope: directory === '/repo-b' ? 'project' : 'directory',
      git: true,
    }));
    const setScope = vi
      .spyOn(client.varro.sessionHistoryScope, 'set')
      .mockReturnValue(save.promise);
    applyState(
      storePath('editorContext', {
        workspacePath: '/repo-a',
        workspaceFolders: [{ name: 'Repo A', path: '/repo-a' }],
        activeFile: null,
        selection: null,
        diagnostics: [],
      })
    );
    applyState(
      storePath('sessions', [session('nested-session', 1, { directory: '/repo-b/nested' })])
    );

    renderSessionList();
    await vi.waitFor(() => {
      expect(container.querySelector('.session-history-scope-trigger')?.textContent).toContain(
        'Folder'
      );
    });
    flushSolid();
    click(container.querySelector<HTMLButtonElement>('.session-history-scope-trigger')!);
    Array.from(container.querySelectorAll<HTMLButtonElement>('.session-history-scope-option'))
      .find((option) => option.textContent?.includes('Nested'))!
      .click();
    flushSolid();
    expect(setScope).toHaveBeenCalledWith('/repo-a', 'descendants');

    applyState(
      storePath('editorContext', {
        workspacePath: '/repo-b',
        workspaceFolders: [{ name: 'Repo B', path: '/repo-b' }],
        activeFile: null,
        selection: null,
        diagnostics: [],
      })
    );
    await vi.waitFor(() => {
      expect(container.querySelector('.session-history-scope-trigger')?.textContent?.trim()).toBe(
        'Worktree'
      );
      expect(container.querySelector('.session-worktree-group-name')?.getAttribute('title')).toBe(
        '/repo-b/nested'
      );
    });
    flushSolid();
    expect(reloadSessionsMock).toHaveBeenCalledOnce();

    save.resolve({ scope: 'directory', git: true });
    flushSolid();
    await Promise.resolve();
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container.querySelector('.session-history-scope-trigger')?.textContent?.trim()).toBe(
      'Worktree'
    );
    expect(container.querySelector('.session-worktree-group-name')?.getAttribute('title')).toBe(
      '/repo-b/nested'
    );
    expect(reloadSessionsMock).toHaveBeenCalledOnce();
  });

  it('ignores a scope save error after unmount', async () => {
    const save = deferred<{ scope: 'descendants'; git: true }>();
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'directory',
      git: true,
    });
    vi.spyOn(client.varro.sessionHistoryScope, 'set').mockReturnValue(save.promise);
    openRepoWorkspace();

    renderSessionList();
    await vi.waitFor(() => {
      expect(container.querySelector('.session-history-scope-trigger')?.textContent).toContain(
        'Folder'
      );
    });
    flushSolid();
    click(container.querySelector<HTMLButtonElement>('.session-history-scope-trigger')!);
    Array.from(container.querySelectorAll<HTMLButtonElement>('.session-history-scope-option'))
      .find((option) => option.textContent?.includes('Nested'))!
      .click();
    flushSolid();

    unmount();
    save.reject(new Error('stale save failure'));
    flushSolid();
    await Promise.resolve();
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(error()).toBeNull();
    expect(reloadSessionsMock).not.toHaveBeenCalled();
  });

  it('starts all groups collapsed on the first switch to Worktree', async () => {
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'directory',
      git: true,
    });
    const setScope = vi
      .spyOn(client.varro.sessionHistoryScope, 'set')
      .mockResolvedValue({ scope: 'project', git: true });
    openRepoWorkspace();
    const now = Date.now();
    seedSessions([
      session('main-session', now - 3_000, { directory: '/repo' }),
      session('worktree-feature', now - 1_000, {
        directory: '/worktrees/feature',
        isGitWorktree: true,
      }),
      session('worktree-other', now - 2_000, {
        directory: '/worktrees/other',
        isGitWorktree: true,
      }),
    ]);

    renderSessionList();
    await vi.waitFor(() =>
      expect(container.querySelector('.session-history-scope-trigger')?.textContent).toContain(
        'Folder'
      )
    );
    flushSolid();
    click(container.querySelector<HTMLButtonElement>('.session-history-scope-trigger')!);
    const worktreeOption = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.session-history-scope-option')
    ).find((option) => option.textContent?.trim() === 'Worktree')!;
    click(worktreeOption);
    await vi.waitFor(() => expect(setScope).toHaveBeenCalledWith('/repo', 'project'));
    await vi.waitFor(() =>
      expect(
        container.querySelector('.session-history-scope-trigger')?.getAttribute('aria-label')
      ).toBe('Session history: Worktree')
    );
    await vi.waitFor(() =>
      expect(
        Array.from(container.querySelectorAll('.session-worktree-group-name')).map(
          (element) => element.textContent
        )
      ).toEqual(['repo', 'feature', 'other'])
    );
    flushSolid();
    const groups = container.querySelectorAll<HTMLButtonElement>('.session-worktree-group-toggle');
    expect(Array.from(groups, (button) => button.getAttribute('aria-expanded'))).toEqual([
      'false',
      'false',
      'false',
    ]);
    expect(container.querySelectorAll('.session-item-title-text')).toHaveLength(0);

    click(groups[0]!);
    expect(groups[0]!.getAttribute('aria-expanded')).toBe('true');
    expect(
      Array.from(container.querySelectorAll('.session-item-title-text')).map(
        (element) => element.textContent
      )
    ).toEqual(['main-session']);
    expect(container.querySelector('.session-item-folder')).toBeNull();

    const featureHeader = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.session-worktree-group-toggle')
    ).find((button) => button.textContent?.includes('feature'))!;
    click(featureHeader);
    expect(
      Array.from(container.querySelectorAll('.session-item-title-text')).map(
        (element) => element.textContent
      )
    ).toEqual(['main-session', 'worktree-feature']);
    expect(featureHeader.textContent).toContain('feature (1)');
    click(featureHeader);
    expect(container.querySelectorAll('.session-item-title-text')).toHaveLength(1);
  });

  it('shows the group status on a collapsed worktree header', async () => {
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'project',
      git: true,
    });
    openRepoWorkspace();
    const now = Date.now();
    seedSessions([
      session('idle-session', now - 3_000, { directory: '/repo' }),
      session('running-session', now - 1_000, {
        directory: '/worktrees/feature',
        isGitWorktree: true,
      }),
    ]);
    applyState(storePath('sessionStatus', { 'running-session': { type: 'busy' } }));
    renderSessionList();
    await vi.waitFor(() =>
      expect(container.querySelectorAll('.session-worktree-group-header')).toHaveLength(2)
    );
    flushSolid();
    const headers = () =>
      Array.from(container.querySelectorAll('.session-worktree-group-header'), (header) => ({
        name: header.querySelector('.session-worktree-group-name')?.textContent,
        indicator: header.querySelector('.session-worktree-group-indicator'),
      }));
    expect(headers().map((header) => header.name)).toEqual(['repo', 'feature']);
    expect(headers()[0]!.indicator).toBeNull();
    expect(headers()[1]!.indicator?.className).toContain('is-running');
    expect(headers()[1]!.indicator?.getAttribute('aria-label')).toBe('Running');
  });

  describe('capped worktree groups', () => {
    const inFeature = { directory: '/worktrees/feature', isGitWorktree: true };
    const rowIds = () =>
      Array.from(container.querySelectorAll('.session-item'), (row) =>
        row.getAttribute('data-session-id')
      );
    const more = () => container.querySelector<HTMLButtonElement>('.session-worktree-group-more');
    const toggle = () =>
      container.querySelector<HTMLButtonElement>('.session-worktree-group-toggle')!;
    const press = (key: string, init: KeyboardEventInit = {}) => {
      const list = container.querySelector<HTMLElement>('.session-list-view')!;
      list.focus();
      list.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
      );
      flushSolid();
    };
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    beforeEach(() => {
      HTMLElement.prototype.scrollIntoView = vi.fn();
    });
    afterEach(() => {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
      applyState(storePath('permissions', []));
    });
    const renderGroups = async (sessions: Session[]) => {
      vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
        scope: 'project',
        git: true,
      });
      openRepoWorkspace();
      seedSessions(sessions);
      renderSessionList();
      await vi.waitFor(() => expect(toggle()).not.toBeNull());
      flushSolid();
    };
    const featureSessions = (count: number, now = Date.now()) =>
      Array.from({ length: count }, (_, index) =>
        session(`feature-${index}`, now - index * 60_000, inFeature)
      );
    const requestPermission = (sessionID: string) => {
      applyState(
        storePath('permissions', [
          {
            id: `permission-${sessionID}`,
            type: 'bash',
            messageID: 'message-1',
            sessionID,
            title: 'Run tests',
            metadata: {},
            time: { created: 1 },
          },
        ])
      );
      flushSolid();
    };

    it('shows five sessions and resets the revealed rest when the group collapses', async () => {
      await renderGroups(featureSessions(20));
      click(toggle());
      expect(rowIds()).toHaveLength(5);
      expect(more()!.textContent).toBe('Show 15 more');

      click(more()!);
      expect(rowIds()).toHaveLength(20);
      expect(more()).toBeNull();

      click(toggle());
      click(toggle());
      expect(rowIds()).toHaveLength(5);
    });

    it('reports hidden sessions that need input without moving rows or focus', async () => {
      await renderGroups(featureSessions(8));
      click(toggle());
      press('ArrowDown');
      press('ArrowDown');
      const focused = () =>
        container.querySelector('.session-item.keyboard-focus')?.getAttribute('data-session-id');
      const before = rowIds();
      expect(focused()).toBe('feature-1');

      requestPermission('feature-7');

      expect(rowIds()).toEqual(before);
      expect(focused()).toBe('feature-1');
      expect(more()!.textContent).toBe('Show 3 more · 1 needs input');
    });

    it('keeps keyboard focus on the same session when rows move', async () => {
      const now = Date.now();
      const sessions = featureSessions(3, now - 3_600_000);
      await renderGroups(sessions);
      click(toggle());
      press('ArrowDown');
      press('ArrowDown');

      seedSessions([...sessions, session('newest', now, inFeature)]);

      expect(rowIds()).toEqual(['newest', 'feature-0', 'feature-1', 'feature-2']);
      expect(
        container.querySelector('.session-item.keyboard-focus')?.getAttribute('data-session-id')
      ).toBe('feature-1');
    });

    it('shows every session of an expanded group while selecting', async () => {
      await renderGroups(featureSessions(8));
      click(toggle());
      press('a', { ctrlKey: true });
      press('a', { ctrlKey: true });

      expect(rowIds()).toHaveLength(8);
      expect(container.querySelector('.session-selection-all')?.textContent).toBe('8 selected');
    });

    const groupIndicators = () =>
      Array.from(container.querySelectorAll('.session-worktree-group-indicator'), (indicator) =>
        indicator.getAttribute('aria-label')
      );

    const backgroundWait = (now: number) => ({
      type: 'busy' as const,
      background: true,
      backgroundStartedAt: now - 120_000,
    });

    it('shows each distinct session status once on the group header', async () => {
      const now = Date.now();
      await renderGroups(featureSessions(5, now));
      applyState(
        storePath('sessionStatus', {
          'feature-0': { type: 'busy' },
          'feature-1': backgroundWait(now),
          'feature-3': { type: 'busy' },
          'feature-4': backgroundWait(now),
        })
      );
      flushSolid();
      expect(groupIndicators()).toEqual(['Pending background task', 'Running']);
      const spinner = container.querySelector('.session-worktree-group-indicator.is-running');

      applyState(storePath('failedSessionIds', ['feature-2']));
      applyState(storePath('failedSessionUpdatedAt', { 'feature-2': now + 1_000 }));
      flushSolid();
      expect(groupIndicators()).toEqual(['Pending background task', 'Running', 'Failed']);

      requestPermission('feature-1');
      expect(groupIndicators()).toEqual([
        'Pending background task',
        'Running',
        'Attention needed',
        'Failed',
      ]);
      // Recreating the spinner would restart its animation.
      expect(container.querySelector('.session-worktree-group-indicator.is-running')).toBe(spinner);

      // The failed row hides its request, but the group still reports it.
      requestPermission('feature-2');
      expect(groupIndicators().slice(-2)).toEqual(['Attention needed', 'Failed']);
    });

    it('shows stuck background work and ToDo marks on the group header', async () => {
      const now = Date.now();
      await renderGroups(featureSessions(3, now));
      applyState(storePath('todoSessionIds', ['feature-0', 'feature-2']));
      applyState(
        storePath('sessionStatus', {
          'feature-0': backgroundWait(now),
          'feature-1': { ...backgroundWait(now), backgroundStuck: 'gofmt waits on stdin.' },
        })
      );
      flushSolid();
      expect(groupIndicators()).toEqual([
        'Pending background task',
        'Background process may be stuck',
        'ToDo',
      ]);
      expect(
        Array.from(
          container.querySelectorAll<HTMLElement>('.session-worktree-group-indicator .ui-icon'),
          (icon) => icon.style.getPropertyValue('--ui-icon-mask')
        )
      ).toEqual([toCssUrl(hourglassIcon), toCssUrl(warningCircleIcon), toCssUrl(squareIcon)]);

      // A row with a live status shows no ToDo mark, so neither does its group.
      applyState(storePath('todoSessionIds', ['feature-0']));
      flushSolid();
      expect(groupIndicators()).not.toContain('ToDo');
    });

    it('loads older sessions only on request', async () => {
      const observed = new Map<Element, IntersectionObserverCallback>();
      class TestIntersectionObserver {
        constructor(private readonly callback: IntersectionObserverCallback) {}
        observe(target: Element) {
          observed.set(target, this.callback);
        }
        unobserve(target: Element) {
          observed.delete(target);
        }
        disconnect() {
          for (const [target, callback] of observed)
            if (callback === this.callback) observed.delete(target);
        }
      }
      globalThis.IntersectionObserver =
        fixture<typeof IntersectionObserver>(TestIntersectionObserver);
      applyState(storePath('sessionsHasMore', true));
      await renderGroups(featureSessions(60, Date.now() - 30 * 86_400_000));
      const continuation = container.querySelector('.session-list-continuation')!;
      loadMoreSessionsMock.mockClear();

      observed.get(continuation)!(
        [fixture<IntersectionObserverEntry>({ target: continuation, isIntersecting: true })],
        fixture<IntersectionObserver>({})
      );
      flushSolid();
      expect(loadMoreSessionsMock).not.toHaveBeenCalled();
      expect(continuation.querySelector('.session-list-skeleton-row')).toBeNull();

      const button = continuation.querySelector<HTMLButtonElement>('.session-search-continue')!;
      expect(button.textContent?.trim()).toBe('Load more sessions');
      click(button);
      expect(loadMoreSessionsMock).toHaveBeenCalledOnce();
    });
  });

  it('remembers expanded and collapsed groups by directory when reopening the list', async () => {
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'project',
      git: true,
    });
    openRepoWorkspace();
    const now = Date.now();
    const main = session('main', now);
    const feature = session('feature', now - 1_000, {
      directory: '/worktrees/feature',
      isGitWorktree: true,
    });
    const groups = () =>
      container.querySelectorAll<HTMLButtonElement>('.session-worktree-group-toggle');
    const titles = () =>
      Array.from(container.querySelectorAll('.session-item-title-text'), (el) => el.textContent);

    seedSessions([main, feature]);
    renderSessionList();
    await vi.waitFor(() => expect(groups()).toHaveLength(2));
    click(groups()[0]!);
    click(groups()[1]!);
    unmount();

    renderSessionList();
    await vi.waitFor(() => expect(groups()).toHaveLength(2));
    expect(titles()).toEqual(['main', 'feature']);
    click(groups()[0]!);
    unmount();

    seedSessions([main, feature, session('other', now, { directory: '/other/feature' })]);
    renderSessionList();
    await vi.waitFor(() => expect(groups()).toHaveLength(3));
    expect(titles()).toEqual(['feature']);
    expect(Array.from(groups(), (button) => button.getAttribute('aria-expanded'))).toEqual([
      'false',
      'false',
      'true',
    ]);
  });

  it('starts a new session from a worktree group header scoped to that worktree', async () => {
    clearNewChatDraftDirectory();
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'project',
      git: true,
    });
    openRepoWorkspace();
    setShowSessionPicker(true);
    seedSessions([
      session('feature-session', Date.now(), {
        directory: '/worktrees/feature',
        isGitWorktree: true,
      }),
    ]);

    renderSessionList();
    await vi.waitFor(() =>
      expect(container.querySelectorAll('.session-worktree-group-header')).toHaveLength(1)
    );
    flushSolid();
    const button = container.querySelector<HTMLButtonElement>('.session-worktree-group-new')!;
    expect(button.getAttribute('aria-label')).toBe('New session in feature');

    click(button);

    expect(showSessionPicker()).toBe(false);
    expect(getComposerWorkspacePath()).toBe('/worktrees/feature');
    clearNewChatDraftDirectory();
  });

  it('shows empty worktrees in Worktree scope and starts a session from them', async () => {
    clearNewChatDraftDirectory();
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'project',
      git: true,
    });
    vi.mocked(client.varro.sessionHistoryScope.options).mockResolvedValue({
      nested: true,
      worktree: false,
      worktrees: ['/worktrees/empty', '/worktrees/pinned-only'],
    });
    openRepoWorkspace();
    setShowSessionPicker(true);
    renderSessionList();
    await vi.waitFor(() =>
      expect(container.querySelectorAll('.session-worktree-group-header')).toHaveLength(2)
    );
    flushSolid();
    expect(container.querySelector('.session-list-section-toggle')?.textContent).toContain(
      'Recent'
    );
    expect(
      Array.from(
        container.querySelectorAll('.session-worktree-group-name'),
        (element) => element.textContent
      )
    ).toEqual(['empty', 'pinned-only']);
    applyState(storePath('pinnedSessionIds', ['pinned-only']));
    seedSessions([
      session('pinned-only', Date.now(), {
        directory: '/worktrees/pinned-only',
        isGitWorktree: true,
      }),
    ]);
    await vi.waitFor(() =>
      expect(container.querySelectorAll('.session-worktree-group-header')).toHaveLength(1)
    );
    flushSolid();
    expect(container.querySelector('.session-worktree-group-name')?.textContent).toBe('empty');
    expect(container.querySelector('.session-worktree-group-count')?.textContent).toBe('(0)');
    container
      .querySelector('.session-worktree-group-header')!
      .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    flushSolid();
    const menu = document.querySelector('[aria-label="Worktree actions"]')!;
    expect(menu.textContent).toContain('Copy path');
    expect(menu.textContent).not.toContain('Worktree changes');
    expect(menu.textContent).not.toContain('Worktree files');
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSolid();
    click(container.querySelector<HTMLButtonElement>('.session-worktree-group-new')!);
    expect(showSessionPicker()).toBe(false);
    expect(getComposerWorkspacePath()).toBe('/worktrees/empty');
    clearNewChatDraftDirectory();
  });

  describe('empty worktree groups', () => {
    const groupLabels = () =>
      Array.from(container.querySelectorAll('.session-worktree-group-label'), (element) =>
        element.textContent?.trim()
      );
    const expandedSection = () =>
      container.querySelector('.session-list-section.expanded .session-list-section-toggle')
        ?.textContent;
    const openScope = (scope: 'directory' | 'project') => {
      vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({ scope, git: true });
      vi.mocked(client.varro.sessionHistoryScope.options).mockResolvedValue({
        nested: false,
        worktree: false,
        worktrees: ['/worktrees/feature'],
      });
      openRepoWorkspace();
    };
    const featureSession = () =>
      session('feature-session', Date.now(), {
        directory: '/worktrees/feature',
        isGitWorktree: true,
      });

    it.each(['sessionsLoadError', 'recycleBinLoadError'] as const)(
      'keeps the retry action visible after %s',
      async (key) => {
        openScope('project');
        renderSessionList();
        await vi.waitFor(() => expect(groupLabels()).toEqual(['feature (0)']));
        applyState(storePath(key, 'Failed to load'));
        expect(groupLabels()).toEqual([]);
        expect(container.querySelector('.session-load-error button')).not.toBeNull();
        applyState(storePath(key, null));
        expect(groupLabels()).toEqual(['feature (0)']);
      }
    );

    it('waits for the saved scope to load its sessions', async () => {
      const reload = deferred<void>();
      reloadSessionsMock.mockReturnValueOnce(reload.promise);
      openScope('project');
      renderSessionList();
      await vi.waitFor(() =>
        expect(container.querySelector('.session-history-scope-trigger')).not.toBeNull()
      );
      expect(groupLabels()).toEqual([]);
      reload.resolve();
      await vi.waitFor(() => expect(groupLabels()).toEqual(['feature (0)']));
    });

    it('does not show a worktree as empty while a scope switch loads its sessions', async () => {
      const reload = deferred<void>();
      openScope('directory');
      vi.spyOn(client.varro.sessionHistoryScope, 'set').mockResolvedValue({
        scope: 'project',
        git: true,
      });
      const main = session('main', Date.now());
      seedSessions([main]);
      renderSessionList();
      await vi.waitFor(() =>
        expect(container.querySelector('.session-history-scope-trigger')).not.toBeNull()
      );
      reloadSessionsMock.mockClear();
      reloadSessionsMock.mockReturnValueOnce(reload.promise);
      click(container.querySelector<HTMLButtonElement>('.session-history-scope-trigger')!);
      click(
        Array.from(
          container.querySelectorAll<HTMLButtonElement>('.session-history-scope-option')
        ).at(-1)!
      );
      await vi.waitFor(() => expect(reloadSessionsMock).toHaveBeenCalledOnce());
      flushSolid();
      expect(groupLabels()).toEqual(['repo (1)']);
      seedSessions([main, featureSession()]);
      reload.resolve();
      await reload.promise;
      flushSolid();
      expect(groupLabels().toSorted()).toEqual(['feature (1)', 'repo (1)']);
    });

    it('omits the count until every session page is loaded', async () => {
      openScope('project');
      seedSessions([session('main', Date.now())]);
      applyState(storePath('sessionsHasMore', true));
      renderSessionList();
      await vi.waitFor(() => expect(groupLabels()).toEqual(['repo (1)', 'feature']));
      applyState(storePath('sessionsHasMore', false));
      expect(groupLabels()).toEqual(['repo (1)', 'feature (0)']);
    });

    it('opens older sessions by default when Recent has only empty worktrees', async () => {
      openScope('project');
      seedSessions([session('old', Date.now() - 60 * 86_400_000)]);
      renderSessionList();
      await vi.waitFor(() =>
        expect(container.querySelectorAll('.session-list-section')).toHaveLength(2)
      );
      expect(expandedSection()).toContain('Older');
      expect(groupLabels()).toEqual(['repo (1)']);
      click(container.querySelector<HTMLButtonElement>('.session-list-section-toggle')!);
      expect(expandedSection()).toContain('Recent');
      expect(groupLabels()).toEqual(['feature (0)']);
    });
  });

  it('keeps pinned sessions above worktree groups and excludes them from group counts', async () => {
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'project',
      git: true,
    });
    openRepoWorkspace();
    const now = Date.now();
    applyState(storePath('pinnedSessionIds', ['pinned-worktree']));
    seedSessions([
      session('pinned-worktree', now - 4_000, {
        directory: '/worktrees/feature',
        isGitWorktree: true,
      }),
      session('feature-session', now - 1_000, {
        directory: '/worktrees/feature',
        isGitWorktree: true,
      }),
      session('main-session', now - 2_000, { directory: '/repo' }),
    ]);

    renderSessionList();
    await vi.waitFor(() =>
      expect(container.querySelectorAll('.session-worktree-group-header')).toHaveLength(2)
    );
    flushSolid();

    expect(
      Array.from(container.querySelectorAll('.session-item-title-text')).map(
        (element) => element.textContent
      )
    ).toEqual(['pinned-worktree']);
    expect(
      Array.from(container.querySelectorAll('.session-worktree-group-name')).map(
        (element) => element.textContent
      )
    ).toEqual(['repo', 'feature']);
    const featureGroup = Array.from(
      container.querySelectorAll('.session-worktree-group-header')
    ).find((header) => header.textContent?.includes('feature'))!;
    expect(featureGroup.querySelector('.session-worktree-group-count')?.textContent).toBe('(1)');
    expect(container.querySelector('.session-item-folder')?.textContent).toBe('feature');
  });

  it.each(['descendants', 'project'] as const)(
    'shows compact folder names for sessions outside the current folder in %s scope',
    async (scope) => {
      vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({ scope, git: true });
      openRepoWorkspace();
      applyState(
        storePath('sessions', [
          session('root-session', 2, { directory: '/repo' }),
          session('nested-session', 1, { directory: '/repo/src/qil-frontend-web' }),
        ])
      );

      renderSessionList();
      if (scope === 'project') {
        await vi.waitFor(() => {
          expect(container.querySelectorAll('.session-worktree-group-name')).toHaveLength(2);
        });
        flushSolid();
        const group = Array.from(
          container.querySelectorAll<HTMLElement>('.session-worktree-group-name')
        ).find((element) => element.textContent === 'qil-frontend-web');
        expect(group?.title).toBe('/repo/src/qil-frontend-web');
        expect(container.querySelector('.session-item-folder')).toBeNull();
        return;
      }
      await vi.waitFor(() => {
        expect(container.querySelectorAll('.session-item-folder')).toHaveLength(1);
      });
      flushSolid();

      const folder = container.querySelector<HTMLElement>('.session-item-folder');
      expect(folder?.textContent).toBe('qfw');
      expect(folder?.title).toBe('/repo/src/qil-frontend-web');
      expect(
        container
          .querySelector('.session-item-folder')
          ?.closest('.session-item')
          ?.querySelector('.session-item-title-text')?.textContent
      ).toBe('nested-session');
      flushSolid();
    }
  );

  it.each(['descendants', 'project'] as const)(
    'respects %s in a selected workspace folder and its title search',
    async (scope) => {
      const saved = { scope, git: true, projectID: 'project-1' };
      vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue(saved);
      openRepoWorkspace();
      applyState(
        storePath('editorContext', 'workspaceFolders', [
          { name: 'Repo', path: '/repo' },
          { name: 'Other', path: '/repo-other' },
        ])
      );
      const matching = session('matching', 4, {
        directory: scope === 'project' ? '/branch' : '/repo/sub',
        projectID: scope === 'project' ? 'project-1' : 'subrepo',
      });
      const rows = [
        matching,
        session('other', 3, { directory: '/repo-other', projectID: 'other' }),
        session('workspace', 2, { directory: '/repo/sub', workspaceScope: 'workspace' }),
      ];
      seedSessions(rows);
      vi.spyOn(client.session, 'list').mockResolvedValue({ items: [matching], hasMore: false });
      renderSessionList();
      click(container.querySelector<HTMLButtonElement>('.workspace-picker-button')!);
      click(container.querySelector<HTMLButtonElement>('[data-workspace-path="/repo"]')!);
      await vi.waitFor(() => expect(reloadSessionsMock).toHaveBeenCalled());
      flushSolid();
      if (scope === 'project') {
        const groups = container.querySelectorAll<HTMLElement>('.session-worktree-group-toggle');
        expect(groups).toHaveLength(1);
        click(groups[0]!);
      }
      const titles = () =>
        Array.from(container.querySelectorAll('.session-item-title-text'), (el) => el.textContent);
      expect(titles()).toEqual(['matching']);
      const search = container.querySelector<HTMLInputElement>('.session-list-search-input')!;
      search.value = 'match';
      search.dispatchEvent(new InputEvent('input', { bubbles: true }));
      flushSolid();
      await vi.waitFor(() => expect(client.session.list).toHaveBeenCalled());
      flushSolid();
      expect(titles()).toEqual(['matching']);
    }
  );

  it('shows folder scope only after selecting a folder in a multi-root workspace', async () => {
    const onPrimarySessionsCountChange = vi.fn();
    const getScope = vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'project',
      git: true,
    });
    const send = installBridgeSender();
    applyState(
      storePath('editorContext', {
        workspacePath: '/repo-a',
        workspaceFolders: [
          { name: 'carpathia-lambda-label-management', path: '/repo-a' },
          { name: 'Repo B', path: '/repo-b' },
        ],
        activeFile: null,
        selection: null,
        diagnostics: [],
      })
    );
    applyState(
      storePath('sessions', [
        session('session-1', 2, { directory: '/repo-a', workspaceScope: 'workspace' }),
        session('session-2', 1, { directory: '/repo-b' }),
      ])
    );
    setShowSessionPicker(false);
    flushSolid();

    cleanup = render(
      () => <SessionListView onPrimarySessionsCountChange={onPrimarySessionsCountChange} />,
      container
    );
    flushSolid();

    const selector = container.querySelector('.session-list-workspace-selector');
    const search = container.querySelector('.session-list-search');
    expect(selector?.nextElementSibling).toBe(search);
    expect(selector?.textContent).toContain('Folder:');
    expect(selector?.textContent).toContain('Workspace');
    expect(selector?.querySelector('.workspace-picker-folder-icon')).toBeNull();
    expect(container.querySelector('.session-history-scope-picker')).toBeNull();
    expect(getScope).not.toHaveBeenCalled();
    expect(container.querySelectorAll('.session-item-folder-meta-icon')).toHaveLength(2);
    expect(onPrimarySessionsCountChange).toHaveBeenLastCalledWith(2);
    expect(
      Array.from(container.querySelectorAll('.session-item-folder')).map(
        (element) => element.textContent
      )
    ).toEqual(['Workspace', 'Repo B']);

    selector?.querySelector<HTMLButtonElement>('.workspace-picker-button')?.click();
    flushSolid();
    selector?.querySelector<HTMLButtonElement>('[data-workspace-path="/repo-b"]')?.click();
    flushSolid();
    await vi.waitFor(() => expect(getScope).toHaveBeenCalledWith('/repo-b'));
    await vi.waitFor(() =>
      expect(client.varro.sessionHistoryScope.options).toHaveBeenCalledWith('/repo-b', {
        older: false,
        signal: expect.any(AbortSignal),
      })
    );
    flushSolid();
    expect(send).toHaveBeenCalledWith({
      type: 'workspace/select',
      payload: { path: '/repo-b', requestId: expect.any(Number) },
    });
    expect(selector?.textContent).toContain('Repo B');
    expect(showSessionPicker()).toBe(false);
    const group = container.querySelector<HTMLButtonElement>('.session-worktree-group-toggle')!;
    expect(group.getAttribute('aria-expanded')).toBe('false');
    click(group);
    expect(
      Array.from(container.querySelectorAll('.session-item-title-text')).map(
        (element) => element.textContent
      )
    ).toEqual(['session-2']);
    expect(container.querySelectorAll('.session-item-folder-meta-icon')).toHaveLength(0);
    expect(container.querySelector('.session-item-meta')?.textContent).not.toContain('Repo B');
    expect(container.querySelector('.session-history-scope-trigger')?.textContent?.trim()).toBe(
      'Worktree'
    );
    expect(onPrimarySessionsCountChange).toHaveBeenLastCalledWith(1);

    selector?.querySelector<HTMLButtonElement>('.workspace-picker-button')?.click();
    flushSolid();
    selector?.querySelector<HTMLButtonElement>('.workspace-popover-all')?.click();
    flushSolid();
    applyState(storePath('editorContext', 'workspacePath', '/repo-b'));
    expect(selector?.textContent).toContain('Workspace');
    expect(container.querySelector('.session-history-scope-picker')).toBeNull();
    expect(getScope).toHaveBeenCalledOnce();
    expect(
      container.querySelectorAll('.session-worktree-group-toggle[aria-expanded="false"]')
    ).toHaveLength(2);
    expect(container.querySelectorAll('.session-item-title-text')).toHaveLength(0);
    expect(onPrimarySessionsCountChange).toHaveBeenLastCalledWith(2);

    send.mockClear();
    selector?.querySelector<HTMLButtonElement>('.workspace-picker-button')?.click();
    flushSolid();
    selector?.querySelector<HTMLButtonElement>('.workspace-popover-all')?.click();
    flushSolid();
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'workspace/select' }));

    click(selector!.querySelector<HTMLButtonElement>('.workspace-picker-button')!);
    click(selector!.querySelector<HTMLButtonElement>('[data-workspace-path="/repo-b"]')!);
    await vi.waitFor(() =>
      expect(
        container.querySelector('.session-worktree-group-toggle')?.getAttribute('aria-expanded')
      ).toBe('true')
    );
    expect(container.querySelector('.session-item-title-text')?.textContent).toBe('session-2');
  });

  it('shows the empty state when the selected folder has no sessions', () => {
    applyState(
      storePath('editorContext', {
        workspacePath: '/repo-a',
        workspaceFolders: [
          { name: 'Repo A', path: '/repo-a' },
          { name: 'Repo B', path: '/repo-b' },
        ],
        activeFile: null,
        selection: null,
        diagnostics: [],
      })
    );
    applyState(storePath('sessions', [session('session-a', 1, { directory: '/repo-a' })]));

    renderSessionList();
    const selector = container.querySelector('.session-list-workspace-selector');
    selector?.querySelector<HTMLButtonElement>('.workspace-picker-button')?.click();
    flushSolid();
    selector?.querySelector<HTMLButtonElement>('[data-workspace-path="/repo-b"]')?.click();
    flushSolid();

    expect(container.querySelector('.session-item')).toBeNull();
    expect(container.textContent).toContain('No sessions yet');
  });

  it('opens an Alt-clicked session row in an editor tab', () => {
    const send = installBridgeSender();
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    applyState(storePath('defaultOpenMode', 'window'));
    vi.mocked(selectSession).mockClear();

    renderSessionList();
    container
      .querySelector<HTMLButtonElement>('.session-item-main')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true }));
    flushSolid();

    expect(send).toHaveBeenCalledWith({
      type: 'session/open-in-editor',
      payload: {
        sessionId: 'session-1',
        directory: '/repo',
        rootSessionId: 'session-1',
        title: 'session-1',
        model: undefined,
      },
    });
    expect(selectSession).not.toHaveBeenCalled();
  });

  it('hands its default model to the first editor tab of a chat without one', () => {
    const send = vi.fn<(message: WebviewMessage) => void>();
    // SAFETY: The fixture provides the bridge callback used by postMessage.
    (window as { __sendToExtension?: (message: WebviewMessage) => void }).__sendToExtension = send;
    const model = { providerID: 'openai', modelID: 'sidebar-default' };
    setSelectedModel(model);
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    renderSessionList();
    const openInEditor = () => {
      send.mockClear();
      container
        .querySelector<HTMLButtonElement>('.session-item-main')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true }));
      flushSolid();
      return send.mock.calls.find(([message]) => message.type === 'session/open-in-editor')?.[0];
    };

    expect(openInEditor()).toMatchObject({ payload: { sessionId: 'session-1', model } });

    // An open tab already shows a model, so revealing it must not replace that choice.
    applyState(storePath('openEditorSessionIds', ['session-1']));
    expect(openInEditor()).toMatchObject({
      payload: { sessionId: 'session-1', model: undefined },
    });
  });

  it('opens a clicked session row in an editor tab for the editor default', () => {
    const send = installBridgeSender();
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    applyState(storePath('defaultOpenMode', 'editor'));
    vi.mocked(selectSession).mockClear();

    renderSessionList();
    click(container.querySelector<HTMLButtonElement>('.session-item-main')!);

    expect(send).toHaveBeenCalledWith({
      type: 'session/open-in-editor',
      payload: {
        sessionId: 'session-1',
        directory: '/repo',
        rootSessionId: 'session-1',
        title: 'session-1',
        model: undefined,
      },
    });
    expect(selectSession).not.toHaveBeenCalled();
  });

  it('opens a clicked session row in its own window for the window default', () => {
    const send = installBridgeSender();
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    applyState(storePath('defaultOpenMode', 'window'));
    vi.mocked(selectSession).mockClear();

    renderSessionList();
    click(container.querySelector<HTMLButtonElement>('.session-item-main')!);

    expect(send).toHaveBeenCalledWith({
      type: 'session/open-in-editor',
      payload: {
        sessionId: 'session-1',
        directory: '/repo',
        rootSessionId: 'session-1',
        title: 'session-1',
        model: undefined,
        inWindow: true,
      },
    });
    expect(selectSession).not.toHaveBeenCalled();
  });

  it('opens a clicked session row in OpenCode for the terminal default', () => {
    const send = installBridgeSender();
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    applyState(storePath('defaultOpenMode', 'terminal'));
    vi.mocked(selectSession).mockClear();

    renderSessionList();
    click(container.querySelector<HTMLButtonElement>('.session-item-main')!);

    expect(send).toHaveBeenCalledWith({
      type: 'session/open-in-opencode',
      payload: { sessionId: 'session-1', directory: '/repo' },
    });
    expect(selectSession).not.toHaveBeenCalled();
  });

  it('falls back to sidebar activation when the configured default mode is unavailable', () => {
    Object.assign(window, { __initialWebviewState: { hostCapabilities: { editors: false } } });
    const send = installBridgeSender();
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    applyState(storePath('defaultOpenMode', 'editor'));
    vi.mocked(selectSession).mockClear();

    renderSessionList();
    click(container.querySelector<HTMLButtonElement>('.session-item-main')!);

    expect(selectSession).toHaveBeenCalledOnce();
    expect(selectSession).toHaveBeenCalledWith('session-1', { directory: '/repo' });
    expect(send).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'session/open-in-editor' })
    );
  });

  it('keeps embedded session lists activating chats in place', () => {
    const send = installBridgeSender();
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    applyState(storePath('defaultOpenMode', 'editor'));
    vi.mocked(selectSession).mockClear();

    renderSessionList({ embedded: true });
    click(container.querySelector<HTMLButtonElement>('.session-item-main')!);

    expect(selectSession).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'session/open-in-editor' })
    );
  });

  it('reveals an editor when its session is selected from the sidebar', () => {
    const send = installBridgeSender();
    applyState(storePath('editorTabsOpen', true));
    applyState(storePath('editorSessionIds', ['session-1']));
    applyState(storePath('openEditorSessionIds', ['session-1']));
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    applyState(
      storePath('sessionSelectedModels', {
        'session-1': { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'xhigh' },
      })
    );
    vi.mocked(selectSession).mockClear();

    renderSessionList();
    click(container.querySelector<HTMLButtonElement>('.session-item-main')!);

    expect(send).toHaveBeenCalledWith({
      type: 'session/open-in-editor',
      payload: {
        sessionId: 'session-1',
        directory: '/repo',
        rootSessionId: 'session-1',
        title: 'session-1',
        model: { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'xhigh' },
      },
    });
    expect(selectSession).not.toHaveBeenCalled();
  });

  it.each([
    ['an Alt-click', true, []],
    ['a session the host reports open in an editor', false, ['session-1']],
  ])('opens %s in place when the host has no editors', (_, altKey, openEditorSessionIds) => {
    Object.assign(window, { __initialWebviewState: { hostCapabilities: { editors: false } } });
    const send = installBridgeSender();
    applyState(storePath('openEditorSessionIds', openEditorSessionIds));
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    vi.mocked(selectSession).mockClear();

    renderSessionList();
    container
      .querySelector<HTMLButtonElement>('.session-item-main')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true, altKey }));
    flushSolid();

    expect(selectSession).toHaveBeenCalledOnce();
    expect(vi.mocked(selectSession).mock.calls[0]?.[0]).toBe('session-1');
    expect(send).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'session/open-in-editor' })
    );
  });

  it('does not show an unread completion dot for a session visible in an editor tab', () => {
    applyState(storePath('sessions', [session('session-1', 500)]));
    applyState(storePath('lastSeenSessions', { 'session-1': 100 }));
    applyState(storePath('completedSessionResponses', { 'session-1': 500 }));
    applyState(storePath('editorTabsOpen', true));
    applyState(storePath('editorSessionIds', ['session-1']));

    renderSessionList();

    expect(container.querySelector('.session-item-indicator.is-completed')).toBeNull();
  });

  it.each([
    ['build', '.is-completed'],
    ['plan', '.is-plan-completed'],
  ])('shows an unread %s reply in a visible editor tab nobody was watching', (agent, dot) => {
    applyState(storePath('sessions', [session('session-1', 500)]));
    applyState(storePath('lastSeenSessions', { 'session-1': 100 }));
    applyState(storePath('sessionSelectedAgents', { 'session-1': agent }));
    applyState(storePath('completedSessionResponses', { 'session-1': 500 }));
    applyState(storePath('editorTabsOpen', true));
    applyState(storePath('editorSessionIds', ['session-1']));
    setHostAttention({ present: true, active: false });
    try {
      renderSessionList();
      expect(container.querySelector(`.session-item-indicator${dot}`)).not.toBeNull();

      setHostAttention({ present: true, active: true });
      acknowledgeVisibleChat();
      flushSolid();
      expect(container.querySelector(`.session-item-indicator${dot}`)).toBeNull();
    } finally {
      setHostAttention({ present: true, active: true });
      applyState((draft) => {
        delete draft.sessionSelectedAgents['session-1'];
      });
    }
  });

  it('shows an unread completion dot when its open editor tab is not visible', () => {
    applyState(storePath('sessions', [session('session-1', 500)]));
    applyState(storePath('lastSeenSessions', { 'session-1': 100 }));
    applyState(storePath('completedSessionResponses', { 'session-1': 500 }));
    applyState(storePath('editorTabsOpen', true));
    applyState(storePath('editorSessionIds', []));
    applyState(storePath('openEditorSessionIds', ['session-1']));

    renderSessionList();

    expect(container.querySelector('.session-item-indicator.is-completed')).not.toBeNull();
  });

  it.each(['build', 'plan'])(
    'does not mark an unread interrupted %s session as failed',
    (agent) => {
      applyState(storePath('sessions', [session('session-1', 500)]));
      applyState(storePath('lastSeenSessions', { 'session-1': 100 }));
      applyState(storePath('sessionSelectedAgents', { 'session-1': agent }));
      markSessionResponseInterrupted('session-1', 500);
      flushSolid();

      renderSessionList();

      expect(deriveSessionIndicators(appState.sessions).failedIds.size).toBe(0);
      expect(container.querySelector('.session-item-indicator.is-failed')).toBeNull();
      expect(container.querySelector('.session-item-indicator.is-completed')).toBeNull();
      expect(container.querySelector('.session-item-indicator.is-plan-completed')).toBeNull();

      markSessionSeen('session-1', 500);
      flushSolid();
      expect(container.querySelector('.session-item-indicator.is-failed')).toBeNull();
    }
  );

  it.each([100, 450])(
    'keeps genuine failure status separate from an interruption when last seen at %s',
    (seenAt) => {
      applyState(storePath('sessions', [session('session-1', 500)]));
      applyState(storePath('lastSeenSessions', { 'session-1': seenAt }));
      applyState(storePath('failedSessionIds', ['session-1']));
      applyState(storePath('failedSessionUpdatedAt', { 'session-1': 400 }));
      markSessionResponseInterrupted('session-1', 500);
      flushSolid();
      renderSessionList();

      expect(deriveSessionIndicators(appState.sessions).failedIds.has('session-1')).toBe(true);
      const marker = container.querySelector('.session-item-indicator.is-failed');
      if (seenAt < 400) expect(marker?.getAttribute('aria-label')).toBe('Failed');
      else expect(marker).toBeNull();
    }
  );

  it('shows a completion marker after a previously unread interruption', () => {
    applyState(storePath('sessions', [session('session-1', 500)]));
    applyState(storePath('lastSeenSessions', { 'session-1': 100 }));
    applyState(storePath('sessionSelectedAgents', { 'session-1': 'build' }));
    markSessionResponseInterrupted('session-1', 500);
    flushSolid();
    renderSessionList();
    expect(container.querySelector('.session-item-indicator')).toBeNull();

    markSessionResponseCompleted('session-1', 600);
    flushSolid();

    expect(container.querySelector('.session-item-indicator.is-failed')).toBeNull();
    expect(container.querySelector('.session-item-indicator.is-completed')).not.toBeNull();
  });

  it('shows a completion dot when a run finishes after its earlier step was read', async () => {
    vi.useFakeTimers();
    try {
      applyState(storePath('sessions', [session('session-1', 500), session('session-2', 400)]));
      applyState(storePath('sessionSelectedAgents', { 'session-1': 'build' }));
      applyState(storePath('activeSessionId', 'session-2'));
      renderSessionList();
      const indicator = () =>
        container.querySelector('[data-session-id="session-1"] .session-item-indicator')
          ?.className ?? '';
      sessionStore.setSessionStatusEntry('session-1', { type: 'busy' });
      markSessionResponseCompleted('session-1', 600);
      markSessionSeen('session-1', 600);
      flushSolid();
      expect(indicator()).toContain('is-running');

      sessionStore.setSessionStatusEntry('session-1', { type: 'idle' }, 9_000);
      flushSolid();
      // The row keeps showing the run briefly, so gaps between steps do not flicker.
      await vi.advanceTimersByTimeAsync(1_200);
      flushSolid();
      expect(indicator()).toContain('is-completed');
    } finally {
      restoreRealTimers();
    }
  });

  it.each(['busy', 'retry', 'visible-editor'] as const)(
    'does not show an interrupted marker while the session is %s',
    (visibility) => {
      applyState(storePath('sessions', [session('session-1', 500)]));
      applyState(storePath('lastSeenSessions', { 'session-1': 100 }));
      markSessionResponseInterrupted('session-1', 500);
      flushSolid();
      if (visibility === 'visible-editor') setState(storePath('editorSessionIds', ['session-1']));
      else
        setState(
          storePath('sessionStatus', {
            'session-1':
              visibility === 'retry'
                ? { type: 'retry', attempt: 1, message: 'Retrying', next: Date.now() + 1_000 }
                : { type: 'busy' },
          })
        );
      flushSolid();

      renderSessionList();

      expect(container.querySelector('.session-item-indicator.is-failed')).toBeNull();
    }
  );

  it('does not classify an unread child interruption or its parent as failed', () => {
    seedSessions([session('root', 500), session('child', 500, { parentID: 'root' })]);
    applyState(storePath('sessionStatus', { root: { type: 'idle' }, child: { type: 'idle' } }));
    applyState(storePath('lastSeenSessions', { root: 100, child: 100 }));
    markSessionResponseInterrupted('child', 500);
    flushSolid();
    renderSessionList();

    expect(deriveSessionIndicators(appState.sessions).failedIds.size).toBe(0);
    expect(container.querySelector('.session-item-indicator.is-failed')).toBeNull();
    markSessionSeen('root', 500);
    flushSolid();
    expect(container.querySelector('.session-item-indicator.is-failed')).toBeNull();
  });

  it.each(['', 'session-1'])('reveals a hidden editor on Enter with search %j', async (query) => {
    const send = installBridgeSender();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    try {
      setShowSessionPicker(true);
      applyState(storePath('editorTabsOpen', true));
      applyState(storePath('openEditorSessionIds', ['session-1']));
      const target = session('session-1', Date.now());
      seedSessions([target]);
      vi.spyOn(client.session, 'list').mockResolvedValue({ items: [target], hasMore: false });
      vi.mocked(selectSession).mockClear();
      renderSessionList();
      const input = container.querySelector<HTMLInputElement>('.session-list-search-input')!;
      if (query) {
        input.value = query;
        input.dispatchEvent(new InputEvent('input', { bubbles: true }));
        flushSolid();
        await vi.waitFor(() => expect(client.session.list).toHaveBeenCalled());
        flushSolid();
      }
      for (const key of ['ArrowDown', 'Enter']) {
        input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        flushSolid();
      }
      await Promise.resolve();
      expect(send).toHaveBeenCalledWith({
        type: 'session/open-in-editor',
        payload: expect.objectContaining({ sessionId: 'session-1', directory: '/repo' }),
      });
      expect(selectSession).not.toHaveBeenCalled();
      expect(showSessionPicker()).toBe(true);
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
      setShowSessionPicker(false);
    }
  });

  it('reveals a hidden editor when its session is selected from the sidebar', () => {
    const send = installBridgeSender();
    applyState(storePath('editorTabsOpen', true));
    applyState(storePath('editorSessionIds', []));
    applyState(storePath('openEditorSessionIds', ['session-1']));
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    vi.mocked(selectSession).mockClear();

    renderSessionList();
    click(container.querySelector<HTMLButtonElement>('.session-item-main')!);

    expect(send).toHaveBeenCalledWith({
      type: 'session/open-in-editor',
      payload: {
        sessionId: 'session-1',
        directory: '/repo',
        rootSessionId: 'session-1',
        title: 'session-1',
        model: undefined,
      },
    });
    expect(selectSession).not.toHaveBeenCalled();
  });

  it('opens unrelated sessions in the sidebar while another chat editor is open', () => {
    const send = installBridgeSender();
    applyState(storePath('editorTabsOpen', true));
    applyState(storePath('editorSessionIds', ['other-session']));
    applyState(storePath('openEditorSessionIds', ['other-session']));
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    vi.mocked(selectSession).mockClear();

    renderSessionList();
    click(container.querySelector<HTMLButtonElement>('.session-item-main')!);

    expect(send).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'session/open-in-editor' })
    );
    expect(selectSession).toHaveBeenCalledWith('session-1', { directory: '/repo' });
  });

  it('renders hover-only model details and the provider icon in the row', async () => {
    mockEmptyDiffSummary({
      model: { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'very_high' },
    });
    applyState(
      storePath('providers', [
        {
          id: 'openai',
          name: 'OpenAI',
          source: 'api',
          models: {
            'gpt-5.6-sol': {
              id: 'gpt-5.6-sol',
              name: 'GPT-5.6 Sol',
              capabilities: {},
              cost: { input: 0, output: 0 },
            },
          },
        },
      ])
    );
    applyState(storePath('sessions', [session('session-1', Date.now())]));

    renderSessionList();

    await vi.waitFor(() => {
      const row = container.querySelector('.session-item');
      expect(row?.getAttribute('title')).toBeNull();
      expect(row?.classList.contains('has-model-details')).toBe(true);
      expect(row?.querySelector('.session-item-model-meta')?.textContent).toBe(
        ' · GPT-5.6 Sol · Very High'
      );
      const icon = row?.querySelector<HTMLElement>('.session-item-provider-icon');
      expect(icon).not.toBeNull();
      expect(icon?.style.getPropertyValue('--provider-icon-mask')).toContain('url(');
      expect(row?.querySelector('.session-item-provider-name')).toBeNull();
    });
    flushSolid();

    vi.mocked(selectSession).mockClear();
    click(container.querySelector<HTMLButtonElement>('.session-item-main')!);
    expect(selectSession).toHaveBeenCalledWith('session-1', {
      directory: '/repo',
      selectedModel: {
        providerID: 'openai',
        modelID: 'gpt-5.6-sol',
        variant: 'very_high',
      },
    });
  });

  it.each([
    { name: 'GPT-6.1 Sol Fast', count: 1, text: 'GPT-6.1 Sol ' },
    { name: 'GPT-6.1 Sol Ultrafast', count: 2, text: 'GPT-6.1 Sol ' },
    { name: 'GPT-6.1 Sol', count: 0, text: 'GPT-6.1 Sol' },
  ])('renders $name with $count speed icons instead of emoji', async ({ name, count, text }) => {
    mockEmptyDiffSummary({
      model: { providerID: 'openai', modelID: 'gpt-6.1-sol', variant: 'high' },
    });
    applyState(
      storePath('providers', [
        {
          id: 'openai',
          name: 'OpenAI',
          source: 'api',
          models: {
            'gpt-6.1-sol': {
              id: 'gpt-6.1-sol',
              name,
              capabilities: {},
              cost: { input: 0, output: 0 },
            },
          },
        },
      ])
    );
    applyState(storePath('sessions', [session('session-1', Date.now())]));

    renderSessionList();

    await vi.waitFor(() => {
      const details = container.querySelector('.session-item-model-meta');
      expect(details?.textContent).toBe(` · ${text} · High`);
      expect(details?.textContent).not.toContain('⚡');
      const icons = details?.querySelectorAll<HTMLElement>('.model-speed-icon');
      expect(icons).toHaveLength(count);
      icons?.forEach((icon) => {
        expect(icon.classList).toContain('ui-icon');
        expect(icon.style.getPropertyValue('--ui-icon-mask')).toBe(toCssUrl(flashSolidIcon));
      });
    });
    flushSolid();
  });

  it('shows the provider name when no provider icon is available', async () => {
    mockEmptyDiffSummary();
    applyState(
      storePath('providers', [
        {
          id: 'local-gateway',
          name: 'Local Gateway',
          source: 'custom',
          models: {
            'claude-sonnet': {
              id: 'claude-sonnet',
              name: 'Claude Sonnet',
              capabilities: {},
              cost: { input: 0, output: 0 },
            },
          },
        },
      ])
    );
    applyState(
      storePath('sessions', [
        session('session-1', Date.now(), {
          model: { providerID: 'local-gateway', id: 'claude-sonnet' },
        }),
      ])
    );

    renderSessionList();

    await vi.waitFor(() => {
      expect(container.querySelector('.session-item-model-meta')?.textContent).toBe(
        ' · Claude Sonnet · Default'
      );
      expect(container.querySelector('.session-item-provider-icon')).toBeNull();
      expect(container.querySelector('.session-item-provider-name')?.textContent).toBe(
        'Local Gateway'
      );
    });
    flushSolid();
  });

  it('shows the main provider icon first, then the others in the Models view order', async () => {
    mockEmptyDiffSummary({
      model: { providerID: 'deepseek', modelID: 'model' },
      // Without an icon: local-gateway. Same icon: anthropic and claude-agent.
      models: ['google', 'claude-agent', 'local-gateway', 'deepseek', 'anthropic', 'openai'].map(
        (providerID) => ({ providerID, modelID: 'model' })
      ),
    });
    applyState(storePath('providerOrder', []));
    applyState(storePath('sessions', [session('session-1', Date.now())]));

    renderSessionList();

    const expectIcons = (ids: string[]) => {
      const icons = container.querySelectorAll<HTMLElement>('.session-item-provider-icon');
      expect([...icons].map((icon) => icon.style.getPropertyValue('--provider-icon-mask'))).toEqual(
        ids.map((id) => `url("${getProviderIcon(id)}")`)
      );
    };
    await vi.waitFor(() => expectIcons(['deepseek', 'openai', 'anthropic', 'google']));
    flushSolid();
    expect(container.querySelector('.session-item-provider-name')).toBeNull();

    applyState(storePath('providerOrder', ['google', 'openai']));
    flushSolid();
    expectIcons(['deepseek', 'google', 'openai', 'anthropic']);
    applyState(storePath('providerOrder', []));
  });

  it('keeps the name of a main provider without an icon before the other icons', async () => {
    mockEmptyDiffSummary({
      model: { providerID: 'local-gateway', modelID: 'local-model' },
      models: [
        { providerID: 'openai', modelID: 'gpt-5.6-sol' },
        { providerID: 'local-gateway', modelID: 'local-model' },
      ],
    });
    applyState(storePath('sessions', [session('session-1', Date.now())]));

    renderSessionList();

    await vi.waitFor(() => {
      const icons = container.querySelectorAll('.session-item-provider-icon');
      expect(icons).toHaveLength(1);
      expect(icons[0]?.previousElementSibling?.textContent).toBe('local-gateway');
    });
    flushSolid();
  });

  it('shows and opens with the message summary instead of a persisted selection', async () => {
    mockEmptyDiffSummary({
      model: { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'high' },
    });
    applyState(
      storePath('providers', [
        {
          id: 'openai',
          name: 'OpenAI',
          source: 'api',
          models: {
            'gpt-5.6-sol': {
              id: 'gpt-5.6-sol',
              name: 'GPT-5.6 Sol',
              capabilities: {},
              cost: { input: 0, output: 0 },
            },
            'gpt-5.6-luna': {
              id: 'gpt-5.6-luna',
              name: 'GPT-5.6 Luna',
              capabilities: {},
              cost: { input: 0, output: 0 },
            },
          },
        },
      ])
    );
    applyState(
      storePath('sessionSelectedModels', {
        'session-1': { providerID: 'openai', modelID: 'gpt-5.6-luna', variant: 'max' },
      })
    );
    applyState(storePath('sessions', [session('session-1', Date.now())]));

    renderSessionList();

    await vi.waitFor(() => {
      expect(container.querySelector('.session-item-model-meta')?.textContent).toBe(
        ' · GPT-5.6 Sol · High'
      );
    });
    flushSolid();

    vi.mocked(selectSession).mockClear();
    click(container.querySelector<HTMLButtonElement>('.session-item-main')!);
    expect(selectSession).toHaveBeenCalledWith('session-1', {
      directory: '/repo',
      selectedModel: {
        providerID: 'openai',
        modelID: 'gpt-5.6-sol',
        variant: 'high',
      },
    });
  });

  it('reveals model details for every row while Alt is held', async () => {
    mockEmptyDiffSummary({
      model: { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'high' },
    });
    applyState(
      storePath('sessions', [
        session('session-1', Date.now()),
        session('session-2', Date.now() - 1),
      ])
    );

    renderSessionList();

    await vi.waitFor(() => {
      expect(container.querySelectorAll('.session-item.has-model-details')).toHaveLength(2);
    });
    flushSolid();
    const list = container.querySelector('.session-list-view')!;

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control' }));
    flushSolid();
    expect(list.classList.contains('show-all-model-details')).toBe(false);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    flushSolid();
    expect(list.classList.contains('show-all-model-details')).toBe(true);

    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt' }));
    flushSolid();
    expect(list.classList.contains('show-all-model-details')).toBe(false);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    flushSolid();
    window.dispatchEvent(new Event('blur'));
    flushSolid();
    expect(list.classList.contains('show-all-model-details')).toBe(false);
  });
});

describe('SessionListView queued messages', () => {
  it('shows reactive per-session queue counts with the outcome icon', async () => {
    const now = Date.now();
    applyState(
      storePath('sessions', [
        session('session-1', now, { summary: { files: 1, additions: 0, deletions: 0 } }),
        session('session-2', now - 1, { summary: { files: 1, additions: 0, deletions: 0 } }),
        session('session-3', now - 2, { summary: { files: 1, additions: 0, deletions: 0 } }),
      ])
    );
    applyState(
      storePath('queuedMessages', [
        { id: 'queue-1', sessionId: 'session-1', text: 'First follow-up' },
        { id: 'queue-2', sessionId: 'session-1', text: 'Second follow-up' },
        { id: 'queue-3', sessionId: 'session-2', text: 'Other session follow-up' },
      ])
    );

    renderSessionList();

    const rows = () => Array.from(container.querySelectorAll<HTMLElement>('.session-item'));
    const row = (title: string) =>
      rows().find((item) => item.querySelector('.session-item-title-text')?.textContent === title)!;

    const firstCount = row('session-1').querySelector<HTMLElement>(
      '[aria-label="2 queued messages"]'
    );
    const firstButton = row('session-1').querySelector<HTMLButtonElement>('.session-item-main');
    expect(firstCount?.textContent).toBe('2');
    expect(row('session-1').dataset.sessionId).toBe('session-1');
    expect(firstCount?.dataset.sessionId).toBe('session-1');
    expect(firstCount?.dataset.queuedMessageCount).toBe('2');
    expect(firstCount?.id).toBeTruthy();
    expect(firstButton?.getAttribute('aria-describedby')).toBe(firstCount?.id);
    expect(firstCount?.closest('.session-item-trailing')).not.toBeNull();
    flushSolid();
    expect(
      firstCount
        ?.querySelector<HTMLElement>('.session-item-queued-icon')
        ?.style.getPropertyValue('--ui-icon-mask')
    ).toBe(toCssUrl(forwardMessageIcon));
    const secondCount = row('session-2').querySelector<HTMLElement>(
      '[aria-label="1 queued message"]'
    );
    expect(secondCount?.textContent).toBe('1');
    expect(
      row('session-2').querySelector('.session-item-main')?.getAttribute('aria-describedby')
    ).toBe(secondCount?.id);
    expect(row('session-3').querySelector('.session-item-queued-counter')).toBeNull();
    expect(
      row('session-3').querySelector('.session-item-main')?.getAttribute('aria-describedby')
    ).toBeNull();

    applyState(
      storePath(
        'queuedMessages',
        appState.queuedMessages.filter((item) => item.sessionId !== 'session-1')
      )
    );

    await vi.waitFor(() => {
      expect(row('session-1').querySelector('.session-item-queued-counter')).toBeNull();
      expect(row('session-2').querySelector('[aria-label="1 queued message"]')).not.toBeNull();
    });
    flushSolid();
  });
});

describe('SessionListView diff summaries', () => {
  it('does not let an old request settle a new request for the same revision after a reset', async () => {
    const old = deferred<SessionDiffSummary>();
    const current = deferred<SessionDiffSummary>();
    const load = vi
      .spyOn(client.varro.session, 'diffSummary')
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(current.promise);
    seedSessions([session('pending', Date.now())]);
    renderSessionList();
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    unmount();
    resetSessionDiffSummaryStateForTests();
    renderSessionList();
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    const summary = {
      files: 1,
      additions: 4,
      deletions: 0,
      tokens: 100,
      durationMs: 0,
      activeStartedAt: null,
    };
    old.resolve(summary);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    flushSolid();
    expect(getSessionDiffSummaryStateForTests().active).toBe(1);
    expect(container.querySelector('.session-item-meta-skeleton')).not.toBeNull();
    current.resolve(summary);
    await vi.waitFor(() => expect(getSessionDiffSummaryStateForTests().active).toBe(0));
  });

  it('does not reread settled row statistics when another summary resolves', async () => {
    const pending = deferred<SessionDiffSummary>();
    let settledTokenReads = 0;
    const settled: SessionDiffSummary = {
      files: 2,
      additions: 6,
      deletions: 4,
      get tokens() {
        settledTokenReads += 1;
        return 900;
      },
      durationMs: 65_000,
      activeStartedAt: null,
    };
    vi.spyOn(client.varro.session, 'diffSummary').mockImplementation((id) =>
      id === 'settled' ? Promise.resolve(settled) : pending.promise
    );
    const now = Date.now();
    seedSessions([session('settled', now), session('pending', now - 1)]);
    renderSessionList();
    const settledRow = container.querySelector('[data-session-id="settled"]');
    const pendingRow = container.querySelector('[data-session-id="pending"]');
    await vi.waitFor(() => expect(settledRow?.textContent).toContain('900 tokens'));
    flushSolid();
    expect(pendingRow?.querySelector('.session-item-meta-skeleton')).not.toBeNull();
    const previousText = settledRow?.textContent;
    settledTokenReads = 0;

    pending.resolve({
      files: 3,
      additions: 10,
      deletions: 2,
      tokens: 1200,
      durationMs: 10_000,
      activeStartedAt: null,
    });
    flushSolid();
    await vi.waitFor(() => expect(getSessionDiffSummaryStateForTests().active).toBe(0));
    flushSolid();

    expect(settledTokenReads).toBe(0);
    expect(container.querySelector('[data-session-id="settled"]')).toBe(settledRow);
    expect(container.querySelector('[data-session-id="pending"]')).toBe(pendingRow);
    expect(settledRow?.textContent).toBe(previousText);
    expect(pendingRow?.textContent).toContain('3 files');
    expect(pendingRow?.querySelector('.session-item-meta-skeleton')).toBeNull();
  });

  it('shows a skeleton instead of zero counters while the aggregate summary loads', async () => {
    const pending = deferred<{
      files: number;
      additions: number;
      deletions: number;
      tokens: number;
      durationMs: number;
      activeStartedAt: number | null;
    }>();
    vi.spyOn(client.varro.session, 'diffSummary').mockReturnValue(pending.promise);
    applyState(storePath('sessions', [session('session-1', Date.now())]));

    renderSessionList();

    await vi.waitFor(() => {
      expect(container.querySelector('.session-item-meta-skeleton')).not.toBeNull();
    });
    flushSolid();
    expect(container.querySelector('.session-item-meta')?.textContent).not.toContain('0 files');

    pending.resolve({
      files: 2,
      additions: 6,
      deletions: 4,
      tokens: 12_345,
      durationMs: 65_000,
      activeStartedAt: null,
    });
    flushSolid();
    await vi.waitFor(() => {
      expect(container.querySelector('.session-item-meta-skeleton')).toBeNull();
      expect(container.querySelector('.session-item-meta')?.textContent).toContain('2 files');
    });
    flushSolid();
    expect(container.querySelector('.session-item-cost')).toBeNull();
  });

  it('uses the aggregate session diff response instead of loading full diffs or messages', async () => {
    const diffSummarySpy = vi.spyOn(client.varro.session, 'diffSummary').mockResolvedValue({
      files: 2,
      additions: 6,
      deletions: 4,
      tokens: 12_345,
      tokenBreakdown: {
        session: {
          total: 100,
          input: 100,
          output: 0,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cost: 0.0074,
        },
        subagents: {
          total: 200,
          input: 200,
          output: 0,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cost: 0.0626,
        },
        subagentCount: 2,
      },
      durationMs: 65_000,
      activeStartedAt: null,
    });
    const diffSpy = vi.spyOn(client.session, 'diff').mockResolvedValue([]);
    const messagesSpy = vi.spyOn(client.session, 'messages').mockResolvedValue([]);
    applyState(storePath('sessions', [session('session-1', Date.now())]));

    renderSessionList();

    await vi.waitFor(() =>
      expect(diffSummarySpy).toHaveBeenCalledWith('session-1', expect.any(Number), {
        directory: '/repo',
      })
    );
    flushSolid();
    await vi.waitFor(() => {
      expect(container.querySelector('.session-item-meta')?.textContent).toContain('2 files');
    });
    flushSolid();
    expect(container.querySelector('.session-item-meta')?.textContent).toContain('+6');
    expect(container.querySelector('.session-item-meta')?.textContent).toContain('-4');
    expect(container.querySelector('.session-item-meta')?.textContent).toContain('12k tokens');
    expect(container.querySelector('.session-item-meta')?.textContent).toContain('1m 5s');
    const tokenLabel = Array.from(container.querySelectorAll('.session-item-meta span')).find(
      (element) => element.textContent === '12k tokens'
    );
    expect(tokenLabel).toBeDefined();
    expect(tokenLabel?.hasAttribute('title')).toBe(false);
    expect(container.querySelector('[title="1m 5s total time worked"]')).not.toBeNull();
    expect(container.querySelector('.session-item-cost')?.textContent).toBe('$0.07');
    expect(container.querySelector('.session-item-meta')?.textContent).toContain('1m 5s · $0.07');
    expect(diffSpy).not.toHaveBeenCalled();
    expect(messagesSpy).not.toHaveBeenCalled();
  });

  it('shows the file count without +0 -0 when writes only identify file paths', async () => {
    mockEmptyDiffSummary({ files: 3, tokens: 15_000_000, durationMs: 12_240_000 });
    seedSessions([session('root', Date.now())]);
    renderSessionList();

    await vi.waitFor(() =>
      expect(container.querySelector('.session-item-stats-meta')?.textContent).toBe(
        '3 files · 15.0M tokens · 3h 24m'
      )
    );
  });

  it('compacts large edit counts', async () => {
    vi.spyOn(client.varro.session, 'diffSummary').mockResolvedValue({
      files: 62,
      additions: 8_190,
      deletions: 32_568,
      tokens: 0,
      durationMs: 0,
      activeStartedAt: null,
    });
    applyState(storePath('sessions', [session('session-1', Date.now())]));

    renderSessionList();

    await vi.waitFor(() => {
      const meta = container.querySelector('.session-item-meta')?.textContent;
      expect(meta).toContain('62 files');
      expect(meta).toContain('+8190');
      expect(meta).toContain('-33K');
    });
    flushSolid();
  });

  it('labels trimmed file summaries without zero line counts', async () => {
    vi.spyOn(client.varro.session, 'diffSummary').mockResolvedValue({
      files: 0,
      filesTruncated: true,
      historyStatsUnavailable: true,
      additions: 0,
      deletions: 0,
      tokens: 0,
      durationMs: 0,
      activeStartedAt: null,
    });
    applyState(storePath('sessions', [session('session-1', Date.now())]));

    renderSessionList();

    await vi.waitFor(() => {
      const meta = container.querySelector('.session-item-meta')?.textContent;
      expect(meta).toContain('Large change set');
      expect(meta).not.toContain('+0');
      expect(meta).not.toContain('-0');
      expect(meta).not.toContain('tokens');
    });
    flushSolid();
  });

  it('replaces the loading bar with a size notice and skips repeated reads during updates', async () => {
    const pending = deferred<SessionDiffSummary>();
    const read = mockEmptyDiffSummary({ files: 2, tokens: 100 }).mockReturnValueOnce(
      pending.promise
    );
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const update = (offset: number) =>
      seedSessions([
        session('root', now + offset, { summary: undefined }),
        session('child', now + offset + 1, { parentID: 'root' }),
      ]);
    update(0);
    renderSessionList();
    const meta = container.querySelector('[data-session-id="root"] .session-item-stats-meta')!;
    await vi.waitFor(() =>
      expect(meta.querySelector('.session-item-meta-skeleton')).not.toBeNull()
    );
    pending.resolve({
      files: 0,
      additions: 0,
      deletions: 0,
      tokens: 0,
      durationMs: 0,
      activeStartedAt: null,
      filesTruncated: true,
      historyStatsUnavailable: true,
      historyLimit: 'session',
    });
    await vi.waitFor(() => expect(meta.textContent).toBe('Session too large to summarize'));
    expect(meta.querySelector('.session-item-meta-skeleton')).toBeNull();
    for (const offset of [1_000, 10_000, 60_000]) {
      clock.mockReturnValue(now + offset);
      update(offset);
      expect(meta.textContent).toBe('Session too large to summarize');
    }
    expect(read).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(now + 301_000);
    update(301_000);
    await vi.waitFor(() => expect(meta.textContent).toContain('2 files'));
    expect(read).toHaveBeenCalledTimes(2);
    expect(meta.textContent).not.toContain('too large');
  });

  it('marks partial subagent file and token totals while keeping duration statistics', async () => {
    mockEmptyDiffSummary({
      historyLimit: 'subagent',
      files: 1,
      additions: 2,
      tokens: 150,
      durationMs: 65_000,
    });
    seedSessions([session('root', Date.now())]);
    renderSessionList();
    await vi.waitFor(() =>
      expect(container.querySelector('.session-item-stats-meta')?.textContent).toBe(
        'Partial · 1 file · +2 -0 · 150 tokens · 1m 5s'
      )
    );
  });

  it('shows a fallback for missing statistics and keeps cached counts on a failed refresh', async () => {
    const read = mockEmptyDiffSummary({ files: 3, tokens: 100 }).mockRejectedValueOnce(
      new Error('offline')
    );
    const now = Date.now();
    const update = (offset: number) =>
      seedSessions([session('root', now + offset, { summary: undefined })]);
    update(0);
    renderSessionList();
    const meta = container.querySelector('.session-item-stats-meta')!;
    await vi.waitFor(() => expect(meta.textContent).toBe('Statistics unavailable'));
    update(1);
    await vi.waitFor(() => expect(meta.textContent).toContain('3 files'));
    read.mockRejectedValueOnce(new Error('offline'));
    update(2);
    await vi.waitFor(() => {
      expect(read).toHaveBeenCalledTimes(3);
      expect(getSessionDiffSummaryStateForTests().active).toBe(0);
    });
    expect(meta.textContent).toContain('3 files');
    expect(meta.textContent).toContain('100 tokens');
    expect(meta.textContent).not.toContain('unavailable');
  });

  it('uses loaded diff counts when stale edit counts already exist on the session', async () => {
    const diffSummarySpy = vi.spyOn(client.varro.session, 'diffSummary').mockResolvedValue({
      files: 2,
      additions: 6,
      deletions: 4,
      tokens: 900,
      durationMs: 0,
      activeStartedAt: null,
    });
    applyState(
      storePath('sessions', [
        session('session-1', Date.now(), {
          summary: { files: 1, additions: 3, deletions: 2 },
        }),
      ])
    );

    renderSessionList();

    await vi.waitFor(() =>
      expect(diffSummarySpy).toHaveBeenCalledWith('session-1', expect.any(Number), {
        directory: '/repo',
      })
    );
    flushSolid();
    await vi.waitFor(() => {
      const meta = container.querySelector('.session-item-meta')?.textContent;
      expect(meta).toContain('2 files');
      expect(meta).toContain('+6');
      expect(meta).toContain('-4');
      expect(meta).toContain('900 tokens');
    });
    flushSolid();
  });

  it('updates the duration of a running session every second', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    flushSolid();
    vi.spyOn(client.varro.session, 'diffSummary').mockResolvedValue({
      files: 0,
      additions: 0,
      deletions: 0,
      tokens: 100,
      durationMs: 5_000,
      activeStartedAt: 90_000,
    });
    applyState(storePath('sessionStatus', { 'session-1': { type: 'busy' } }));
    applyState(storePath('sessions', [session('session-1', 100_000)]));

    try {
      renderSessionList();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(container.querySelector('.session-item-meta')?.textContent).toContain('15s');

      await vi.advanceTimersByTimeAsync(2_000);
      flushSolid();
      expect(container.querySelector('.session-item-meta')?.textContent).toContain('17s');
    } finally {
      unmount();
      restoreRealTimers();
      flushSolid();
    }
  });

  it('caps and drops queued work when sessions are no longer visible', async () => {
    const pending = deferred<{
      files: number;
      additions: number;
      deletions: number;
      tokens: number;
      durationMs: number;
      activeStartedAt: number | null;
    }>();
    vi.spyOn(client.varro.session, 'diffSummary').mockReturnValue(pending.promise);
    applyState(
      storePath(
        'sessions',
        Array.from({ length: 160 }, (_, index) => session(`session-${index}`, Date.now() - index))
      )
    );

    renderSessionList();

    expect(getSessionDiffSummaryStateForTests().active).toBe(4);
    expect(getSessionDiffSummaryStateForTests().queued).toBeGreaterThan(0);
    expect(getSessionDiffSummaryStateForTests().queued).toBeLessThan(30);

    applyState(storePath('sessions', []));
    expect(getSessionDiffSummaryStateForTests().queued).toBe(0);

    pending.resolve({
      files: 0,
      additions: 0,
      deletions: 0,
      tokens: 0,
      durationMs: 0,
      activeStartedAt: null,
    });
    flushSolid();
    await vi.waitFor(() => expect(getSessionDiffSummaryStateForTests().active).toBe(0));
    flushSolid();
  });

  it('loads summaries only when rows approach the scroll viewport', async () => {
    const callbacks = new Map<Element, IntersectionObserverCallback>();
    let observerCount = 0;
    class TestIntersectionObserver {
      constructor(private readonly callback: IntersectionObserverCallback) {
        observerCount += 1;
      }

      observe(target: Element) {
        callbacks.set(target, this.callback);
      }

      unobserve(target: Element) {
        callbacks.delete(target);
      }

      disconnect() {}
    }
    // SAFETY: The fixture provides the unknown fields read by this statement.
    globalThis.IntersectionObserver =
      fixture<typeof IntersectionObserver>(TestIntersectionObserver);
    const diffSummarySpy = mockEmptyDiffSummary();
    const now = Date.now();
    applyState(
      storePath(
        'sessions',
        Array.from({ length: 20 }, (_, index) => session(`viewport-session-${index}`, now - index))
      )
    );

    cleanup = render(() => <SessionListView embedded />, container);
    flushSolid();
    expect(diffSummarySpy).not.toHaveBeenCalled();

    const rows = Array.from(container.querySelectorAll('.session-item')).slice(0, 3);
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => callbacks.has(row))).toBe(true);
    expect(observerCount).toBe(1);
    for (const row of rows) {
      // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
      callbacks.get(row)?.(
        [{ target: row, isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver
      );
    }

    await vi.waitFor(() => expect(diffSummarySpy).toHaveBeenCalledTimes(3));
    flushSolid();
    await vi.waitFor(() =>
      expect(getSessionDiffSummaryStateForTests()).toMatchObject({ active: 0, queued: 0 })
    );
    flushSolid();
  });

  it('bounds cached summaries across changing visible session sets', async () => {
    mockEmptyDiffSummary();
    renderSessionList();

    for (let batch = 0; batch < 3; batch += 1) {
      applyState(
        storePath(
          'sessions',
          Array.from({ length: 90 }, (_, index) =>
            session(`batch-${batch}-session-${index}`, Date.now() - index)
          )
        )
      );
      await vi.waitFor(
        () => {
          const state = getSessionDiffSummaryStateForTests();
          expect(state.active).toBe(0);
          expect(state.queued).toBe(0);
        },
        { timeout: 5_000 }
      );
      flushSolid();
    }

    const state = getSessionDiffSummaryStateForTests();
    expect(state.cached).toBe(state.cacheLimit);
  });

  it('settles failures for a revision instead of immediately retrying', async () => {
    const diffSummarySpy = vi
      .spyOn(client.varro.session, 'diffSummary')
      .mockRejectedValue(new Error('server unavailable'));
    const updated = Date.now();
    applyState(storePath('sessions', [session('session-1', updated)]));

    renderSessionList();

    await vi.waitFor(() => expect(getSessionDiffSummaryStateForTests().active).toBe(0));
    flushSolid();
    expect(diffSummarySpy).toHaveBeenCalledTimes(1);

    applyState(storePath('sessions', [session('session-1', updated)]));
    await Promise.resolve();
    flushSolid();
    expect(diffSummarySpy).toHaveBeenCalledTimes(1);

    applyState(storePath('sessions', [session('session-1', updated + 1)]));
    await vi.waitFor(() => expect(diffSummarySpy).toHaveBeenCalledTimes(2));
    flushSolid();
  });

  it('refreshes a root summary when a descendant session updates', async () => {
    const diffSummarySpy = vi.spyOn(client.varro.session, 'diffSummary').mockResolvedValue({
      files: 0,
      additions: 0,
      deletions: 0,
      tokens: 100,
      durationMs: 0,
      activeStartedAt: null,
    });
    seedSessions([
      session('session-1', 100_000),
      session('child-1', 100_000, { parentID: 'session-1' }),
    ]);

    renderSessionList();
    await vi.waitFor(() => expect(diffSummarySpy).toHaveBeenCalledTimes(1));
    flushSolid();

    seedSessions([
      session('session-1', 100_000),
      session('child-1', 100_001, {
        parentID: 'session-1',
        tokens: {
          input: 200,
          output: 20,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
      }),
    ]);

    await vi.waitFor(() => expect(diffSummarySpy).toHaveBeenCalledTimes(2));
    flushSolid();
    expect(diffSummarySpy).toHaveBeenNthCalledWith(2, 'session-1', 100_001, {
      directory: '/repo',
    });
  });
});

describe('SessionListView pins', () => {
  it('does not show a reorder handle for the only pinned session', () => {
    const now = Date.now();
    applyState(storePath('sessions', [session('pinned', now), session('unpinned', now - 1_000)]));
    applyState(storePath('pinnedSessionIds', ['pinned']));
    applyState(
      storePath('sessionStatus', {
        pinned: { type: 'busy', background: true },
        unpinned: { type: 'busy', background: true },
      })
    );

    renderSessionList();

    const pinnedRow = container.querySelector<HTMLElement>('[data-session-id="pinned"]');
    expect(pinnedRow?.querySelector('.session-item-drag-handle')).toBeNull();
    expect(pinnedRow?.querySelector('.session-item-leading.has-status')).not.toBeNull();
    expect(container.querySelector('.session-item-leading.can-reorder')).toBeNull();
  });

  it('keeps a non-blocking service counter visible in the sessions list while the session is idle', () => {
    applyState(storePath('sessions', [session('server', Date.now())]));
    applyState(storePath('sessionStatus', { server: { type: 'idle', backgroundServices: 1 } }));
    renderSessionList();
    const badge = container.querySelector('.session-item-background-services');
    expect(badge?.getAttribute('aria-label')).toBe('1 running background service');
    expect(badge?.querySelector('.session-item-subagents-count')?.textContent).toBe('1');
    applyState(storePath('sessionStatus', { server: { type: 'idle' } }));
    expect(container.querySelector('.session-item-background-services')).toBeNull();
  });

  it('pins and unpins a session from its row menu and marks it', async () => {
    const setPinned = vi
      .spyOn(client.varro.session, 'setPinned')
      .mockResolvedValueOnce(['session-1'])
      .mockResolvedValueOnce([]);
    mockEmptyDiffSummary();
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    renderSessionList();

    const row = () => container.querySelector<HTMLElement>('.session-item')!;
    expect(row().querySelector('.session-item-pin')).toBeNull();
    expect(row().querySelector('.session-item-archive')).toBeNull();

    expect(row().querySelector('[aria-label="Session actions"]')).toBeNull();
    openSessionActions(row());
    clickMenuItem('Pin session');

    await vi.waitFor(() =>
      expect(setPinned).toHaveBeenCalledWith('session-1', true, { directory: '/repo' })
    );
    flushSolid();
    await vi.waitFor(() => {
      expect(row().classList.contains('is-pinned')).toBe(true);
      const pinnedIcon = row().querySelector<HTMLElement>('.session-item-pinned-icon');
      expect(pinnedIcon?.classList).toContain('ui-icon');
      expect(pinnedIcon?.style.getPropertyValue('--ui-icon-width')).toBe('12px');
    });
    flushSolid();
    openSessionActions(row());
    clickMenuItem('Unpin session');

    await vi.waitFor(() =>
      expect(setPinned).toHaveBeenLastCalledWith('session-1', false, { directory: '/repo' })
    );
    flushSolid();
    await vi.waitFor(() => {
      expect(row().classList.contains('is-pinned')).toBe(false);
      expect(row().querySelector('[aria-label="Pinned session"]')).toBeNull();
    });
    flushSolid();
  });

  it('marks a session as todo from its row menu without changing its order', async () => {
    const setTodo = vi
      .spyOn(client.varro.session, 'setTodo')
      .mockResolvedValueOnce(['older'])
      .mockResolvedValueOnce([]);
    mockEmptyDiffSummary();
    const now = Date.now();
    applyState(storePath('sessions', [session('newer', now), session('older', now - 1_000)]));
    renderSessionList();

    const row = () => container.querySelector<HTMLElement>('[data-session-id="older"]')!;
    const order = () =>
      [...container.querySelectorAll<HTMLElement>('.session-item')].map(
        (item) => item.dataset.sessionId
      );
    expect(row().querySelector('.session-item-indicator.is-todo')).toBeNull();
    openSessionActions(row());
    clickMenuItem('Mark as ToDo');

    await vi.waitFor(() =>
      expect(setTodo).toHaveBeenCalledWith('older', true, { directory: '/repo' })
    );
    flushSolid();
    await vi.waitFor(() => {
      const marker = row().querySelector<HTMLElement>('.session-item-indicator.is-todo');
      expect(marker?.getAttribute('aria-label')).toBe('ToDo');
      expect(
        marker?.querySelector<HTMLElement>('.ui-icon')?.style.getPropertyValue('--ui-icon-mask')
      ).toBe(toCssUrl(squareIcon));
    });
    expect(order()).toEqual(['newer', 'older']);

    // The host clears the mark when the next prompt reaches the session.
    applyState(storePath('todoSessionIds', []));
    expect(row().querySelector('.session-item-indicator.is-todo')).toBeNull();

    applyState(storePath('todoSessionIds', ['older']));
    openSessionActions(row());
    clickMenuItem('Remove ToDo mark');
    await vi.waitFor(() =>
      expect(setTodo).toHaveBeenLastCalledWith('older', false, { directory: '/repo' })
    );
    flushSolid();
    await vi.waitFor(() =>
      expect(row().querySelector('.session-item-indicator.is-todo')).toBeNull()
    );
  });

  it('prefers a live status indicator over the todo mark', () => {
    applyState(storePath('sessions', [session('busy', Date.now())]));
    applyState(storePath('todoSessionIds', ['busy']));
    applyState(storePath('sessionStatus', { busy: { type: 'busy' } }));
    renderSessionList();

    const row = container.querySelector<HTMLElement>('[data-session-id="busy"]');
    expect(row?.querySelector('.session-item-indicator.is-running')).not.toBeNull();
    expect(row?.querySelector('.session-item-indicator.is-todo')).toBeNull();
  });

  it('shows the todo mark of a running session once its completion has been seen', async () => {
    vi.useFakeTimers();
    try {
      applyState(storePath('sessions', [session('saved-prompt', 500), session('session-2', 400)]));
      applyState(storePath('sessionSelectedAgents', { 'saved-prompt': 'build' }));
      applyState(storePath('activeSessionId', 'session-2'));
      applyState(storePath('todoSessionIds', ['saved-prompt']));
      renderSessionList();
      const indicators = () =>
        Array.from(
          container.querySelectorAll('[data-session-id="saved-prompt"] .session-item-indicator'),
          (item) => [...item.classList].find((name) => name.startsWith('is-'))
        );
      expect(indicators()).toEqual(['is-todo']);

      sessionStore.setSessionStatusEntry('saved-prompt', { type: 'busy' });
      flushSolid();
      expect(indicators()).toEqual(['is-running']);

      sessionStore.setSessionStatusEntry('saved-prompt', { type: 'idle' }, 9_000);
      markSessionResponseCompleted('saved-prompt', 9_000);
      flushSolid();
      await vi.advanceTimersByTimeAsync(1_200);
      flushSolid();
      expect(indicators()).toEqual(['is-completed']);

      // Opening the session acknowledges the completion.
      markSessionSeen('saved-prompt');
      flushSolid();
      expect(indicators()).toEqual(['is-todo']);
    } finally {
      restoreRealTimers();
    }
  });

  it('shows active and resolved goals beside the session counters', async () => {
    const goal = (status: 'active' | 'paused' | 'complete') => ({
      id: 'goal-1',
      objective: 'Ship it',
      status,
      rounds: 0,
      maxRounds: 50,
      updatedAt: 1,
    });
    const readGoal = vi
      .spyOn(client.session, 'goal')
      .mockImplementation(async (sessionID) => (sessionID === 'with-goal' ? goal('active') : null));
    mockEmptyDiffSummary();
    const previousStatus = appState.serverStatus;
    applyState(storePath('serverStatus', { state: 'running', apiVersion: 2 }));
    const now = Date.now();
    applyState(storePath('sessions', [session('with-goal', now), session('no-goal', now - 1)]));
    try {
      renderSessionList();
      const badge = () =>
        container.querySelector<HTMLElement>('[data-session-id="with-goal"] .session-item-goal');
      await vi.waitFor(() => expect(badge()?.getAttribute('aria-label')).toBe('Goal active'));
      const iconMask = () =>
        badge()?.querySelector<HTMLElement>('.ui-icon')?.style.getPropertyValue('--ui-icon-mask');
      expect(iconMask()).toBe(toCssUrl(pasteClipboardIcon));
      expect(readGoal).toHaveBeenCalledWith('with-goal', { directory: '/repo' });
      expect(container.querySelector('[data-session-id="no-goal"] .session-item-goal')).toBeNull();

      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'server/event',
            payload: {
              type: 'session.goal.updated',
              properties: { sessionID: 'with-goal', goal: goal('complete') },
            },
          },
        })
      );
      flushSolid();
      expect(badge()?.getAttribute('aria-label')).toBe('Goal complete');
      expect(iconMask()).toBe(toCssUrl(clipboardCheckIcon));

      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'server/event',
            payload: {
              type: 'session.goal.updated',
              properties: { sessionID: 'with-goal', goal: null },
            },
          },
        })
      );
      flushSolid();
      expect(badge()).toBeNull();
    } finally {
      applyState(storePath('serverStatus', previousStatus));
    }
  });

  it('separates the pinned group from the first unpinned session', () => {
    const now = Date.now();
    applyState(
      storePath('sessions', [
        session('unpinned', now),
        session('pinned-newer', now - 1_000),
        session('pinned-older', now - 2_000),
      ])
    );
    applyState(storePath('pinnedSessionIds', ['pinned-newer', 'pinned-older']));

    renderSessionList();

    const rows = Array.from(container.querySelectorAll<HTMLElement>('.session-item'));
    expect(rows.map((row) => row.querySelector('.session-item-title-text')?.textContent)).toEqual([
      'pinned-newer',
      'pinned-older',
      'unpinned',
    ]);
    expect(rows.filter((row) => row.classList.contains('starts-unpinned-group'))).toEqual([
      rows[2],
    ]);
  });

  it('renders persisted pin order and reorders pinned sessions by drag and drop', async () => {
    const reorderPinned = vi
      .spyOn(client.varro.session, 'reorderPinned')
      .mockResolvedValue(['pinned-newer', 'pinned-older']);
    const now = Date.now();
    applyState(
      storePath('sessions', [
        session('pinned-newer', now),
        session('pinned-older', now - 1_000),
        session('unpinned', now + 1_000),
      ])
    );
    applyState(storePath('pinnedSessionIds', ['pinned-older', 'pinned-newer']));
    applyState(storePath('sessionStatus', { 'pinned-newer': { type: 'busy' } }));
    renderSessionList();

    const rows = () => Array.from(container.querySelectorAll<HTMLElement>('.session-item'));
    expect(rows().map((row) => row.dataset.sessionId)).toEqual([
      'pinned-older',
      'pinned-newer',
      'unpinned',
    ]);
    const handles = container.querySelectorAll<HTMLElement>('.session-item-drag-handle');
    expect(handles).toHaveLength(2);
    expect(container.querySelectorAll('.session-item-leading.can-reorder')).toHaveLength(2);
    expect(
      container.querySelector('[data-session-id="unpinned"] .session-item-leading.can-reorder')
    ).toBeNull();
    expect(rows()[0]?.querySelector('.session-item-leading.has-status')).toBeNull();
    expect(
      rows()[0]?.querySelector('.session-item-leading > .session-item-drag-handle')
    ).not.toBeNull();
    expect(
      rows()[1]?.querySelector('.session-item-leading.has-status > .session-status-indicator')
    ).not.toBeNull();
    expect(
      rows()[1]?.querySelector('.session-item-leading.has-status > .session-item-drag-handle')
    ).not.toBeNull();

    const dataTransfer = createDragDataTransfer();
    dispatchDragEvent(handles[0]!, 'dragstart', dataTransfer);
    flushSolid();
    dispatchDragEvent(rows()[1]!, 'dragover', dataTransfer);
    flushSolid();
    expect(rows()[0]?.classList.contains('is-dragging-pinned')).toBe(true);
    expect(rows()[1]?.classList.contains('is-drag-over-pinned')).toBe(true);
    dispatchDragEvent(rows()[1]!, 'drop', dataTransfer);
    flushSolid();

    await vi.waitFor(() =>
      expect(reorderPinned).toHaveBeenCalledWith('pinned-older', 'pinned-newer', {
        directory: '/repo',
        targetDirectory: '/repo',
      })
    );
    flushSolid();
    await vi.waitFor(() =>
      expect(rows().map((row) => row.dataset.sessionId)).toEqual([
        'pinned-newer',
        'pinned-older',
        'unpinned',
      ])
    );
    flushSolid();
  });

  it('supports keyboard pin reordering and restores order after a failed write', async () => {
    const reorderPinned = vi
      .spyOn(client.varro.session, 'reorderPinned')
      .mockRejectedValue(new Error('write failed'));
    const now = Date.now();
    applyState(storePath('sessions', [session('first', now), session('second', now - 1_000)]));
    applyState(storePath('pinnedSessionIds', ['first', 'second']));
    renderSessionList();

    container
      .querySelector<HTMLButtonElement>('[aria-label="Reorder pinned session: first"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
    flushSolid();

    await vi.waitFor(() =>
      expect(reorderPinned).toHaveBeenCalledWith('first', 'second', {
        directory: '/repo',
        targetDirectory: '/repo',
      })
    );
    flushSolid();
    await vi.waitFor(() => expect(error()).toBe('write failed'));
    flushSolid();
    expect(appState.pinnedSessionIds).toEqual(['first', 'second']);
    expect(
      Array.from(container.querySelectorAll<HTMLElement>('.session-item')).map(
        (row) => row.dataset.sessionId
      )
    ).toEqual(['first', 'second']);
  });
  it('keeps a pin snapshot that arrives while a failed reorder is in flight', async () => {
    vi.spyOn(client.varro.session, 'reorderPinned').mockImplementation(async () => {
      applyPinnedSessionsSync(['second', 'third', 'first']);
      throw new Error('write failed');
    });
    const now = Date.now();
    applyState(
      storePath('sessions', [
        session('first', now),
        session('second', now - 1_000),
        session('third', now - 2_000),
      ])
    );
    applyState(storePath('pinnedSessionIds', ['first', 'second']));
    renderSessionList();

    container
      .querySelector<HTMLButtonElement>('[aria-label="Reorder pinned session: first"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
    flushSolid();
    await vi.waitFor(() => expect(error()).toBe('write failed'));
    flushSolid();

    expect(appState.pinnedSessionIds).toEqual(['second', 'third', 'first']);
  });
});

describe('SessionListView multi-selection', () => {
  function press(key: string, modifiers: KeyboardEventInit = {}) {
    const event = new KeyboardEvent('keydown', {
      key,
      bubbles: true,
      cancelable: true,
      ...modifiers,
    });
    document.activeElement!.dispatchEvent(event);
    flushSolid();
    return event.defaultPrevented;
  }

  const row = (id: string) =>
    container.querySelector<HTMLButtonElement>(`[data-session-id="${id}"] .session-item-main`)!;
  const count = () => container.querySelector('.session-selection-all [aria-live]')?.textContent;
  const toolbarAction = (label: string) =>
    container.querySelector<HTMLButtonElement>(`.session-list-selection [aria-label="${label}"]`)!;

  afterEach(() => {
    setInputText('');
    setShowSessionPicker(false);
    applyState(storePath('recycleBinEntries', []));
  });

  it('enters empty on the first Cmd+A, ignores key repeat and selects eligible rows on the second press', async () => {
    const now = Date.now();
    seedSessions(['pinned', 'busy', 'one', 'two'].map((id) => session(id, now)));
    applyState(storePath('pinnedSessionIds', ['pinned']));
    applyState(storePath('sessionStatus', { busy: { type: 'busy' } }));
    setShowSessionPicker(true);
    vi.mocked(selectSession).mockClear();
    renderSessionList();
    const search = container.querySelector<HTMLInputElement>('.session-list-search-input')!;
    search.focus();
    expect(press('a', { metaKey: true })).toBe(true);
    expect(count()).toBe('0 selected');
    expect(toolbarAction('Archive').disabled).toBe(true);
    expect(toolbarAction('Delete').disabled).toBe(true);
    expect(press('a', { metaKey: true, repeat: true })).toBe(true);
    expect(count()).toBe('0 selected');
    click(row('one'));
    expect(count()).toBe('1 selected');
    expect(toolbarAction('Archive').disabled).toBe(false);
    expect(toolbarAction('Clear selection').dataset.state).toBe('mixed');
    expect(press('a', { metaKey: true })).toBe(true);
    expect(count()).toBe('2 selected');
    expect(row('one').getAttribute('aria-pressed')).toBe('true');
    expect(row('two').getAttribute('aria-pressed')).toBe('true');
    expect(row('pinned').getAttribute('aria-pressed')).toBe('false');
    click(row('pinned'));
    expect(count()).toBe('3 selected');
    click(row('pinned'));
    click(row('busy'));
    expect(row('busy').getAttribute('aria-pressed')).toBe('false');

    row('one').dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' })
    );
    click(row('one'));
    expect(count()).toBe('1 selected');
    expect(row('one').getAttribute('aria-pressed')).toBe('false');
    click(row('one'));
    expect(count()).toBe('2 selected');
    click(toolbarAction('Clear selection'));
    expect(count()).toBe('0 selected');
    expect(toolbarAction('Clear selection').disabled).toBe(true);
    expect(press('a', { metaKey: true })).toBe(true);
    expect(count()).toBe('2 selected');
    expect(selectSession).not.toHaveBeenCalled();
    expect(press('Escape')).toBe(true);
    await Promise.resolve();
    expect(showSessionPicker()).toBe(true);
    expect(document.activeElement).toBe(search);
    expect(row('one').hasAttribute('aria-pressed')).toBe(false);
    click(row('one'));
    expect(selectSession).toHaveBeenCalledWith('one', { directory: '/repo' });
  });

  it('scopes Ctrl+A to the expanded section, including rows outside the virtual window', () => {
    const now = Date.now();
    const recent = Array.from({ length: 120 }, (_, i) => session(`recent-${i}`, now - i));
    const deleted = session('deleted', now);
    seedSessions([
      ...recent,
      session('old', now - 8 * 86_400_000),
      archivedSession('archived', now),
    ]);
    applyState(
      storePath('recycleBinEntries', [
        {
          rootID: deleted.id,
          root: deleted,
          sessions: [deleted],
          deletedAt: now,
          expiresAt: now + 60_000,
        },
      ])
    );
    cleanup = render(() => <SessionListView embedded />, container);
    flushSolid();
    const list = container.querySelector<HTMLElement>('.session-list-view')!;
    list.focus();
    expect(press('a', { ctrlKey: true })).toBe(true);
    expect(count()).toBe('0 selected');
    expect(press('a', { ctrlKey: true })).toBe(true);
    expect(count()).toBe('120 selected');
    click(container.querySelector<HTMLElement>('[aria-label="Expand Older"]')!);
    expect(count()).toBeUndefined();
    row('old').focus();
    expect(press('a', { ctrlKey: true })).toBe(true);
    expect(count()).toBe('0 selected');
    expect(press('a', { ctrlKey: true })).toBe(true);
    expect(count()).toBe('1 selected');
    expect(row('old').getAttribute('aria-pressed')).toBe('true');
    expect(toolbarAction('Archive').disabled).toBe(false);
    expect(toolbarAction('Delete').disabled).toBe(false);
    click(container.querySelector<HTMLElement>('[aria-label="Expand Archive"]')!);
    expect(count()).toBeUndefined();
    row('archived').focus();
    expect(press('a', { ctrlKey: true })).toBe(true);
    click(row('archived'));
    expect(toolbarAction('Unarchive').disabled).toBe(false);
    expect(toolbarAction('Delete').disabled).toBe(false);
    const bin = container.querySelector<HTMLElement>('[aria-label="Expand Recycle Bin"]')!;
    click(bin);
    expect(count()).toBeUndefined();
    bin.focus();
    expect(press('a', { ctrlKey: true })).toBe(true);
    expect(count()).toBe('0 selected');
    expect(press('a', { ctrlKey: true })).toBe(true);
    expect(count()).toBe('1 selected');
    expect(toolbarAction('Restore').disabled).toBe(false);
    click(toolbarAction('Delete permanently'));
    expect(applySessionListAction).not.toHaveBeenCalled();
    click(
      container.querySelector<HTMLButtonElement>(
        '.session-list-selection .session-list-section-cancel'
      )!
    );
    click(container.querySelector<HTMLElement>('.recycle-bin-item-main')!);
    expect(count()).toBe('0 selected');
    click(toolbarAction('Exit selection mode'));
    expect(count()).toBeUndefined();
  });

  it('withdraws permanent-delete confirmations when a chat in the bin is replaced', () => {
    const now = Date.now();
    const deleted = session('deleted', now);
    const setBin = (deletedAt: number) =>
      applyState(
        storePath('recycleBinEntries', [
          {
            rootID: deleted.id,
            root: deleted,
            sessions: [deleted],
            deletedAt,
            expiresAt: now + 60_000,
          },
        ])
      );
    const find = (selector: string) => container.querySelector<HTMLElement>(selector);
    const confirmEmpty = '[aria-label="Confirm empty Recycle Bin"]';
    seedSessions([session('one', now)]);
    setBin(now - 2);
    cleanup = render(() => <SessionListView embedded />, container);
    flushSolid();

    click(find('[aria-label="Empty Recycle Bin"]')!);
    expect(find(confirmEmpty)).not.toBeNull();
    setBin(now - 1);
    expect(find(confirmEmpty)).toBeNull();
    click(find('[aria-label="Empty Recycle Bin"]')!);
    click(find(confirmEmpty)!);
    expect(emptyRecycleBin).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ rootID: 'deleted', deletedAt: now - 1 }),
    ]);

    const bin = find('[aria-label="Expand Recycle Bin"]')!;
    click(bin);
    bin.focus();
    press('a', { ctrlKey: true });
    press('a', { ctrlKey: true });
    click(toolbarAction('Delete permanently'));
    const confirmSelected = '.session-list-selection .session-list-section-confirm';
    expect(find(confirmSelected)).not.toBeNull();
    setBin(now);
    expect(find(confirmSelected)).toBeNull();
    expect(applySessionListAction).not.toHaveBeenCalled();
  });

  it('shows a restored chat while an outdated bin could not be reloaded', () => {
    const now = Date.now();
    const restored = session('restored', now);
    seedSessions([restored]);
    applyState(
      storePath('recycleBinEntries', [
        {
          rootID: restored.id,
          root: restored,
          sessions: [restored],
          deletedAt: now,
          expiresAt: now + 60_000,
        },
      ])
    );
    renderSessionList();
    expect(row('restored')).toBeFalsy();

    applyState(storePath('recycleBinLoadError', 'Failed to load the recycle bin'));

    expect(row('restored')).toBeTruthy();
  });

  it('drops newly running or pinned automatic picks and supports manual picks of pins', () => {
    seedSessions([session('one', Date.now()), session('two', Date.now())]);
    renderSessionList();
    row('one').focus();
    expect(press('a', { ctrlKey: true })).toBe(true);
    expect(press('a', { ctrlKey: true })).toBe(true);
    applyState(storePath('sessionStatus', { one: { type: 'busy' } }));
    expect(count()).toBe('1 selected');
    expect(row('one').getAttribute('aria-pressed')).toBe('false');
    applyState(storePath('pinnedSessionIds', ['two']));
    expect(count()).toBe('0 selected');
    click(row('two'));
    expect(count()).toBe('1 selected');
    applyState(storePath('sessionStatus', { one: { type: 'busy' }, two: { type: 'busy' } }));
    expect(count()).toBeUndefined();
    row('one').focus();
    expect(press('a', { ctrlKey: true })).toBe(false);
  });

  it('does not open or select hidden sessions after collapsing Recent', () => {
    seedSessions([session('one', Date.now())]);
    renderSessionList();
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Collapse Recent"]')!;
    click(toggle);
    toggle.focus();
    expect(row('one')).toBeNull();
    expect(press('a', { ctrlKey: true })).toBe(false);
    click(toggle);
    expect(row('one')).toBeInstanceOf(HTMLButtonElement);
  });

  it('preserves native shortcuts for text, modified chords, composition and other controls', () => {
    seedSessions([session('one', Date.now())]);
    renderSessionList();
    const search = container.querySelector<HTMLInputElement>('.session-list-search-input')!;
    search.focus();
    for (const extra of [
      { shiftKey: true },
      { altKey: true },
      { metaKey: true },
      { isComposing: true },
    ]) {
      expect(press('a', { ctrlKey: true, ...extra })).toBe(false);
    }
    search.value = ' ';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    flushSolid();
    expect(press('a', { metaKey: true })).toBe(false);
    row('one').focus();
    expect(press('a', { ctrlKey: true })).toBe(false);
    click(container.querySelector<HTMLElement>('.session-list-search-clear')!);
    setInputText(' ');
    expect(press('a', { ctrlKey: true })).toBe(false);
    row('one').focus();
    expect(press('a', { metaKey: true })).toBe(false);
    setInputText('');
    const other = document.createElement('input');
    container.querySelector('.session-list-view')!.append(other);
    other.focus();
    expect(press('a', { ctrlKey: true })).toBe(false);
    expect(count()).toBeUndefined();
  });

  it.each([{ ctrlKey: true }, { metaKey: true }])(
    'keeps ordinary row navigation for %o clicks',
    (modifier) => {
      vi.mocked(selectSession).mockClear();
      seedSessions([session('one', Date.now())]);
      renderSessionList();
      row('one').dispatchEvent(new MouseEvent('click', { bubbles: true, ...modifier }));
      flushSolid();
      expect(selectSession).toHaveBeenCalledWith('one', { directory: '/repo' });
      expect(count()).toBeUndefined();
    }
  );
});

describe('SessionListView selection', () => {
  it('does not steal focus after pointer interaction during mount', () => {
    let focusCallback: FrameRequestCallback | undefined;
    const requestFrame = vi
      .spyOn(globalThis, 'requestAnimationFrame')
      .mockImplementation((callback) => {
        focusCallback = callback;
        return 42;
      });
    const cancelFrame = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {});
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    renderSessionList();

    const sessionButton = container.querySelector<HTMLButtonElement>('.session-item-main')!;
    sessionButton.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    flushSolid();
    sessionButton.focus();
    flushSolid();
    focusCallback?.(performance.now());
    flushSolid();

    expect(document.activeElement).toBe(sessionButton);
    expect(requestFrame).toHaveBeenCalledOnce();
    unmount();
    expect(cancelFrame).toHaveBeenCalledWith(42);
  });

  it('does not highlight the active session in the session picker', () => {
    mockEmptyDiffSummary();
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    applyState(storePath('activeSessionId', 'session-1'));

    renderSessionList();

    expect(container.querySelector('.session-item')?.classList.contains('active')).toBe(false);
    expect(container.querySelector('.session-item-main')?.getAttribute('aria-current')).toBeNull();
  });

  it('keeps tab markers tooltip-free and independent of pinning, picker selection and split focus', () => {
    mockEmptyDiffSummary();
    const ids = ['background', 'visible', 'active', 'closed'];
    applyState(
      storePath(
        'sessions',
        ids.map((id, i) => session(id, Date.now() - i))
      )
    );
    applyState(storePath('pinnedSessionIds', ['background']));
    applyState(storePath('activeSessionId', 'closed'));
    applyState(storePath('openEditorSessionIds', ids.slice(0, 3)));
    applyState(storePath('editorSessionIds', ['visible', 'active']));
    applyState(storePath('activeEditorSessionId', 'active'));
    renderSessionList();

    const item = (id: string) => container.querySelector(`[data-session-id="${id}"]`)!;
    const marker = (id: string) => item(id).querySelector('.session-item-editor-tab');
    expect(marker('background')?.getAttribute('aria-label')).toBe('Open in a background tab');
    expect(item('background').querySelector('.session-item-pinned-marker')).not.toBeNull();
    expect(marker('visible')?.getAttribute('aria-label')).toBe('Visible in another editor group');
    expect(marker('active')?.getAttribute('aria-label')).toBe('Active editor');
    expect(marker('closed')).toBeNull();
    for (const id of ids.slice(0, 3)) expect(marker(id)?.hasAttribute('title')).toBe(false);

    applyState(storePath('activeEditorSessionId', 'visible'));
    flushSolid();
    expect(item('visible').querySelector('[aria-current="page"]')).not.toBeNull();
    expect(item('active').classList.contains('active')).toBe(false);
    expect(marker('active')?.getAttribute('aria-label')).toBe('Visible in another editor group');
    applyState(storePath('activeEditorSessionId', null));
    applyState(storePath('openEditorSessionIds', ['visible', 'active']));
    flushSolid();
    expect(container.querySelector('.session-item.active')).toBeNull();
    expect(marker('background')).toBeNull();
    expect(marker('visible')).not.toBeNull();
  });

  it('highlights the active session without a marker tooltip in the embedded desktop list', () => {
    mockEmptyDiffSummary();
    applyState(
      storePath('sessions', [
        session('session-1', Date.now()),
        session('session-2', Date.now() - 1),
      ])
    );
    applyState(storePath('activeSessionId', 'session-1'));

    cleanup = render(() => <SessionListView embedded />, container);
    flushSolid();

    const items = container.querySelectorAll('.session-item');
    expect(items[0]?.classList.contains('active')).toBe(true);
    expect(items[0]?.querySelector('.session-item-main')?.getAttribute('aria-current')).toBe(
      'page'
    );
    expect(items[1]?.classList.contains('active')).toBe(false);
    expect(items[1]?.querySelector('.session-item-main')?.getAttribute('aria-current')).toBeNull();
    const marker = '.session-item-editor-tab[aria-label="Active chat"]';
    expect(items[0]?.querySelector(marker)).not.toBeNull();
    expect(items[0]?.querySelector(marker)?.hasAttribute('title')).toBe(false);
    expect(items[1]?.querySelector(marker)).toBeNull();

    applyState(storePath('activeSessionId', 'session-2'));
    flushSolid();
    expect(items[0]?.querySelector(marker)).toBeNull();
    expect(items[1]?.querySelector(marker)).not.toBeNull();
  });

  it('reports an active session reselect without reloading it', () => {
    vi.mocked(selectSession).mockClear();
    const onActiveSessionReselect = vi.fn();
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    applyState(storePath('activeSessionId', 'session-1'));
    cleanup = render(
      () => <SessionListView embedded onActiveSessionReselect={onActiveSessionReselect} />,
      container
    );
    flushSolid();

    click(container.querySelector<HTMLButtonElement>('.session-item-main')!);

    expect(selectSession).not.toHaveBeenCalled();
    expect(onActiveSessionReselect).toHaveBeenCalledOnce();
    const row = container.querySelector<HTMLButtonElement>('.session-item-main')!;
    row.focus();
    flushSolid();
    row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    flushSolid();
    expect(selectSession).not.toHaveBeenCalled();
    expect(onActiveSessionReselect).toHaveBeenCalledTimes(2);
  });

  it('navigates, wraps, scrolls, and selects sessions with the keyboard', async () => {
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    const now = Date.now();
    applyState(storePath('sessions', [session('session-1', now), session('session-2', now - 1)]));

    try {
      cleanup = render(() => <SessionListView embedded />, container);
      flushSolid();
      const list = container.querySelector<HTMLElement>('.session-list-view')!;
      const items = Array.from(container.querySelectorAll<HTMLElement>('.session-item'));

      list.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
      flushSolid();
      await Promise.resolve();
      flushSolid();
      expect(items[1]?.classList.contains('keyboard-focus')).toBe(true);
      expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'nearest' });

      list.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      flushSolid();
      await Promise.resolve();
      flushSolid();
      expect(items[0]?.classList.contains('keyboard-focus')).toBe(true);

      list.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      flushSolid();
      expect(selectSession).toHaveBeenCalledWith('session-1', { directory: '/repo' });
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it('synchronizes keyboard selection when a session receives focus', () => {
    applyState(
      storePath('sessions', [
        session('session-1', Date.now()),
        session('session-2', Date.now() - 1),
      ])
    );
    cleanup = render(() => <SessionListView embedded />, container);
    flushSolid();

    const buttons = container.querySelectorAll<HTMLButtonElement>('.session-item-main');
    buttons[1]!.focus();
    flushSolid();

    expect(
      container.querySelectorAll('.session-item')[1]?.classList.contains('keyboard-focus')
    ).toBe(true);
  });

  it('does not let stationary hover override keyboard selection after a refresh', async () => {
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    const now = Date.now();
    applyState(storePath('sessions', [session('session-1', now), session('session-2', now - 1)]));

    try {
      cleanup = render(() => <SessionListView embedded />, container);
      flushSolid();

      const list = container.querySelector<HTMLElement>('.session-list-view')!;
      let items = container.querySelectorAll<HTMLElement>('.session-item');
      items[0]!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
      flushSolid();
      list.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      flushSolid();
      expect(items[1]?.classList.contains('keyboard-focus')).toBe(true);

      applyState(
        storePath('sessions', [session('session-1', now + 1), session('session-2', now - 1)])
      );
      await Promise.resolve();
      flushSolid();
      items = container.querySelectorAll<HTMLElement>('.session-item');
      items[0]!.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
      flushSolid();

      expect(items[1]?.classList.contains('keyboard-focus')).toBe(true);
      items[0]!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
      flushSolid();
      expect(items[0]?.classList.contains('keyboard-focus')).toBe(true);
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it('clears pointer focus when the pointer leaves a session', () => {
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    cleanup = render(() => <SessionListView embedded />, container);
    flushSolid();

    const item = container.querySelector<HTMLElement>('.session-item')!;
    item.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    flushSolid();
    expect(item.classList.contains('keyboard-focus')).toBe(true);

    item.dispatchEvent(new MouseEvent('mouseleave'));
    flushSolid();
    expect(item.classList.contains('keyboard-focus')).toBe(false);
  });

  it('keeps keyboard focus when a new session moves the hovered row from under the pointer', () => {
    const now = Date.now();
    const sessions = [0, 1, 2, 3].map((index) => session(`session-${index}`, now - index * 1_000));
    applyState(storePath('sessions', sessions));
    cleanup = render(() => <SessionListView embedded />, container);
    flushSolid();
    const focused = () =>
      container.querySelector('.session-item.keyboard-focus')?.getAttribute('data-session-id');

    const hovered = container.querySelector<HTMLElement>('[data-session-id="session-3"]')!;
    hovered.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    flushSolid();
    container
      .querySelector('.session-list-view')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    flushSolid();
    expect(focused()).toBe('session-2');

    applyState(storePath('sessions', [session('newest', now + 1_000), ...sessions]));
    flushSolid();
    hovered.dispatchEvent(new MouseEvent('mouseleave'));
    flushSolid();

    expect(focused()).toBe('session-2');
  });

  it.each([
    { name: 'the keyboard returns to the hovered row', count: 4, keys: ['ArrowUp', 'ArrowDown'] },
    { name: 'the down arrow wraps to the only row', count: 1, keys: ['ArrowDown'] },
    { name: 'the up arrow wraps to the only row', count: 1, keys: ['ArrowUp'] },
  ])('keeps keyboard focus on a row moved from under the pointer when $name', ({ count, keys }) => {
    const now = Date.now();
    const sessions = Array.from({ length: count }, (_, index) =>
      session(`session-${index}`, now - index * 1_000)
    );
    const hoveredId = `session-${count - 1}`;
    applyState(storePath('sessions', sessions));
    cleanup = render(() => <SessionListView embedded />, container);
    flushSolid();
    const focused = () =>
      container.querySelector('.session-item.keyboard-focus')?.getAttribute('data-session-id');

    const hovered = container.querySelector<HTMLElement>(`[data-session-id="${hoveredId}"]`)!;
    hovered.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    flushSolid();
    for (const key of keys) {
      container
        .querySelector('.session-list-view')!
        .dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      flushSolid();
    }
    expect(focused()).toBe(hoveredId);

    applyState(storePath('sessions', [session('newest', now + 1_000), ...sessions]));
    flushSolid();
    hovered.dispatchEvent(new MouseEvent('mouseleave'));
    flushSolid();
    expect(focused()).toBe(hoveredId);

    // Moving the pointer over the row takes the selection back, so leaving clears it again.
    hovered.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    flushSolid();
    hovered.dispatchEvent(new MouseEvent('mouseleave'));
    flushSolid();
    expect(focused()).toBeUndefined();
  });

  it.each([
    { name: 'keeps Tab focus', focusVisible: true, expected: 'session-3' },
    { name: 'clears a mouse selection', focusVisible: false, expected: undefined },
  ])('$name when a new session moves the hovered row', ({ focusVisible, expected }) => {
    const now = Date.now();
    const sessions = [0, 1, 2, 3].map((index) => session(`session-${index}`, now - index * 1_000));
    applyState(storePath('sessions', sessions));
    cleanup = render(() => <SessionListView embedded />, container);
    flushSolid();
    const focused = () =>
      container.querySelector('.session-item.keyboard-focus')?.getAttribute('data-session-id');

    const hovered = container.querySelector<HTMLElement>('[data-session-id="session-3"]')!;
    hovered.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    flushSolid();
    const button = hovered.querySelector<HTMLButtonElement>('.session-item-main')!;
    // jsdom does not track whether the keyboard or the mouse moved focus.
    const matches = button.matches.bind(button);
    vi.spyOn(button, 'matches').mockImplementation((selector: string) =>
      selector === ':focus-visible' ? focusVisible : matches(selector)
    );
    button.focus();
    flushSolid();
    expect(focused()).toBe('session-3');

    applyState(storePath('sessions', [session('newest', now + 1_000), ...sessions]));
    flushSolid();
    hovered.dispatchEvent(new MouseEvent('mouseleave'));
    flushSolid();

    expect(focused()).toBe(expected);
  });

  it('selects a session from the trailing row area', () => {
    vi.mocked(selectSession).mockClear();
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    cleanup = render(() => <SessionListView embedded />, container);
    flushSolid();

    click(container.querySelector<HTMLElement>('.session-item-age')!);

    expect(selectSession).toHaveBeenCalledWith('session-1', { directory: '/repo' });
  });

  it('opens desktop sessions on pointer down without double-selecting on click', () => {
    vi.mocked(selectSession).mockClear();
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    cleanup = render(() => <SessionListView embedded />, container);
    flushSolid();
    const row = container.querySelector<HTMLElement>('.session-item')!;
    const capturePointer = vi.fn();
    row.setPointerCapture = capturePointer;

    row.querySelector<HTMLElement>('.session-item-main')!.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        button: 0,
        pointerId: 7,
        pointerType: 'mouse',
      })
    );
    flushSolid();
    expect(capturePointer).toHaveBeenCalledWith(7);
    expect(selectSession).toHaveBeenCalledWith('session-1', { directory: '/repo' });

    click(row.querySelector<HTMLElement>('.session-item-main')!);
    expect(selectSession).toHaveBeenCalledTimes(1);

    const trailingControl = document.createElement('button');
    row.append(trailingControl);
    trailingControl.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 8 })
    );
    flushSolid();
    expect(capturePointer).toHaveBeenCalledTimes(1);
    expect(selectSession).toHaveBeenCalledTimes(1);
  });

  it('opens picker sessions on pointer down without starting text selection', () => {
    vi.mocked(selectSession).mockClear();
    const now = Date.now();
    applyState(storePath('sessions', [session('session-1', now), session('session-2', now - 1)]));
    renderSessionList();
    const row = container.querySelector<HTMLElement>('.session-item')!;

    const pointerDown = new PointerEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      button: 0,
      pointerId: 7,
      pointerType: 'mouse',
    });
    row.querySelector<HTMLElement>('.session-item-main')!.dispatchEvent(pointerDown);
    flushSolid();

    expect(pointerDown.defaultPrevented).toBe(true);
    expect(selectSession).toHaveBeenCalledWith('session-1', { directory: '/repo' });
    applyState(storePath('sessions', [session('session-2', now + 1), session('session-1', now)]));
    click(row.querySelector<HTMLElement>('.session-item-main')!);
    expect(selectSession).toHaveBeenCalledTimes(1);
  });
});

describe('SessionListView ordering', () => {
  it('keeps the spinner when a completion dot briefly returns to running', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    flushSolid();
    applyState(storePath('sessions', [session('session-1', 500)]));
    applyState(storePath('sessionStatus', { 'session-1': { type: 'busy' } }));
    applyState(storePath('completedSessionResponses', { 'session-1': 10_000 }));

    try {
      renderSessionList();
      expect(
        container.querySelector('.session-item-indicator')?.classList.contains('is-running')
      ).toBe(true);

      applyState(storePath('sessionStatus', 'session-1', { type: 'idle' }));
      await vi.advanceTimersByTimeAsync(600);
      flushSolid();
      expect(
        container.querySelector('.session-item-indicator')?.classList.contains('is-running')
      ).toBe(true);

      applyState(storePath('sessionStatus', 'session-1', { type: 'busy' }));
      await vi.advanceTimersByTimeAsync(1200);
      flushSolid();
      expect(
        container.querySelector('.session-item-indicator')?.classList.contains('is-running')
      ).toBe(true);

      applyState(storePath('sessionStatus', 'session-1', { type: 'idle' }));
      await vi.advanceTimersByTimeAsync(1199);
      flushSolid();
      expect(
        container.querySelector('.session-item-indicator')?.classList.contains('is-running')
      ).toBe(true);

      await vi.advanceTimersByTimeAsync(1);
      flushSolid();
      expect(
        container.querySelector('.session-item-indicator')?.classList.contains('is-completed')
      ).toBe(true);
    } finally {
      unmount();
      restoreRealTimers();
      flushSolid();
    }
  });

  it('preserves a running indicator across same-session updates', () => {
    mockEmptyDiffSummary();
    const now = Date.now();
    seedSessions([session('session-1', now)]);
    applyState(storePath('sessionStatus', { 'session-1': { type: 'busy' } }));

    renderSessionList();

    const indicator = container.querySelector('.session-item-indicator.is-running');
    expect(indicator).not.toBeNull();

    seedSessions([session('session-1', now + 1, { title: 'Updated title' })]);

    expect(container.querySelector('.session-item-indicator.is-running')).toBe(indicator);
  });

  it('keeps similarly updated sessions in newest-created-first order', () => {
    mockEmptyDiffSummary();
    const now = Date.now();
    seedSessions([
      session('older-created', now - 1_000, {
        time: { created: now - 50_000, updated: now - 1_000 },
      }),
      session('newer-created', now - 20_000, {
        time: { created: now - 30_000, updated: now - 20_000 },
      }),
    ]);

    renderSessionList();

    expect(
      Array.from(container.querySelectorAll('.session-item-title-text')).map(
        (element) => element.textContent
      )
    ).toEqual(['newer-created', 'older-created']);
  });
});

describe('SessionListView sub-agent tree', () => {
  const MINUTE = 60_000;
  afterEach(() => setSubagentListView('tree'));
  const rowsSummary = () =>
    Array.from(container.querySelectorAll<HTMLElement>('.session-item')).map((row) => [
      row.dataset.sessionId,
      Array.from(row.querySelectorAll('.session-item-tree-guide')).map((guide) =>
        guide.className.replace('session-item-tree-guide is-', '')
      ),
    ]);
  const seedTree = () => {
    const now = Date.now();
    seedSessions([
      session('parent', now),
      session('child-a', now - 30 * MINUTE, { parentID: 'parent' }),
      session('child-b', now - 10 * MINUTE, { parentID: 'parent' }),
      session('grand-a', now - MINUTE, { parentID: 'child-a' }),
      session('grand-a2', now - 20 * MINUTE, { parentID: 'child-a' }),
      session('great-a', now - 2 * MINUTE, { parentID: 'grand-a' }),
    ]);
  };

  it('nests sub-agents under their parents with the newest branch first', () => {
    mockEmptyDiffSummary();
    seedTree();

    cleanup = render(() => <SessionListView subagentParentId="parent" />, container);
    flushSolid();

    // child-a is older than child-b, but its branch has the newest update.
    expect(rowsSummary()).toEqual([
      ['child-a', []],
      ['grand-a', ['branch']],
      ['great-a', ['through', 'last']],
      ['grand-a2', ['last']],
      ['child-b', []],
    ]);
    // Status indicators stay in the fixed leading column; only the title side nests.
    const nested = container.querySelector<HTMLElement>('[data-session-id="great-a"]')!;
    expect(nested.firstElementChild?.classList).toContain('session-item-leading');
    expect(nested.dataset.treeDepth).toBe('2');
  });

  it('lists sub-agents newest first in flat view and reports nesting to the header', () => {
    mockEmptyDiffSummary();
    seedTree();

    cleanup = render(() => <SessionListView subagentParentId="parent" />, container);
    flushSolid();
    expect(hasNestedSubagents('parent')).toBe(true);

    setSubagentListView('flat');
    flushSolid();

    expect(rowsSummary()).toEqual([
      ['grand-a', []],
      ['great-a', []],
      ['child-b', []],
      ['grand-a2', []],
      ['child-a', []],
    ]);

    cleanup?.();
    cleanup = undefined;
    flushSolid();
    expect(hasNestedSubagents('parent')).toBe(false);
  });

  it('does not report single-level sub-agent lists as nested', () => {
    mockEmptyDiffSummary();
    const now = Date.now();
    seedSessions([
      session('parent', now),
      session('child-a', now - MINUTE, { parentID: 'parent' }),
      session('child-b', now - 2 * MINUTE, { parentID: 'parent' }),
    ]);

    cleanup = render(() => <SessionListView subagentParentId="parent" />, container);
    flushSolid();

    expect(hasNestedSubagents('parent')).toBe(false);
    expect(container.querySelector('.session-item-tree-guide')).toBeNull();
  });

  it('starts a branch for sessions whose parent is not listed', () => {
    const now = Date.now();
    const sessions = [
      session('orphan', now, { parentID: 'missing' }),
      session('child', now - MINUTE, { parentID: 'parent' }),
      session('loop-a', now - 2 * MINUTE, { parentID: 'loop-b' }),
      session('loop-b', now - 3 * MINUTE, { parentID: 'loop-a' }),
    ];

    const arranged = arrangeSubagentSessions(sessions, 'tree', now);

    // Cyclic links never reach a root but stay visible.
    expect(arranged.sessions.map((item) => item.id)).toEqual([
      'orphan',
      'child',
      'loop-a',
      'loop-b',
    ]);
    expect(arranged.guides.size).toBe(0);
    expect(getSubagentSessionsForParent([session('parent', now), ...sessions], 'parent')).toEqual([
      sessions[1],
    ]);
  });
});

describe('SessionListView actions', () => {
  it('hides rename and recycle-bin actions for sub-agent sessions', () => {
    mockEmptyDiffSummary();
    seedSessions([session('parent', 2), session('child', 1, { parentID: 'parent' })]);

    cleanup = render(() => <SessionListView subagentParentId="parent" />, container);
    flushSolid();
    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);

    const menu = document.querySelector<HTMLElement>('[aria-label="Session actions"]');
    expect(menu?.textContent).not.toContain('Rename');
    expect(menu?.textContent).not.toContain('Move to Recycle Bin');
    expect(menu?.textContent).toContain('Copy session ID');
    expect(menu?.textContent).toContain('Open in Editor');
    expect(menu?.textContent).toContain('Open in Terminal');
    expect(menu?.textContent).not.toContain('Share session');
  });

  it('opens a session in a terminal from its row menu', () => {
    const send = installBridgeSender(vi.fn());
    mockEmptyDiffSummary();
    seedSessions([session('session-1', Date.now())]);
    renderSessionList();

    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
    clickMenuItem('Open in Terminal');

    expect(send).toHaveBeenCalledWith({
      type: 'session/open-in-opencode',
      payload: { sessionId: 'session-1', directory: '/repo' },
    });
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it('opens a session in the sidebar from its row menu', () => {
    const send = installBridgeSender(vi.fn());
    seedSessions([session('session-1', Date.now())]);
    renderSessionList();

    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
    clickMenuItem('Open');

    expect(send).toHaveBeenCalledWith({
      type: 'session/open-in-sidebar',
      payload: { sessionId: 'session-1', directory: '/repo' },
    });
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it.each(['Open in Editor', 'Open in Window'])(
    'opens a session using %s from its row menu',
    (label) => {
      const send = installBridgeSender();
      mockEmptyDiffSummary();
      seedSessions([session('session-1', Date.now())]);
      applyState(
        storePath('sessionSelectedModels', {
          'session-1': { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'xhigh' },
        })
      );
      renderSessionList();

      openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
      clickMenuItem(label);

      expect(send).toHaveBeenCalledWith({
        type: 'session/open-in-editor',
        payload: {
          sessionId: 'session-1',
          directory: '/repo',
          title: 'session-1',
          model: { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'xhigh' },
          inWindow: label === 'Open in Window' || undefined,
        },
      });
      expect(document.querySelector('[role="menu"]')).toBeNull();
    }
  );

  it('leaves opening the worktree folder to the group menu', () => {
    mockEmptyDiffSummary();
    seedSessions([
      session('worktree', Date.now(), {
        directory: '/worktrees/feature',
        isGitWorktree: true,
      }),
    ]);
    renderSessionList();

    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
    const menu = document.querySelector<HTMLElement>('[aria-label="Session actions"]');
    const labels = Array.from(menu!.querySelectorAll('[role="menuitem"]')).map((item) =>
      item.textContent?.trim()
    );
    expect(labels).toEqual(
      expect.arrayContaining(['Copy worktree path', 'Merge changes', 'Move changes'])
    );
    expect(labels.filter((label) => label?.startsWith('Open'))).toEqual([
      'Open',
      'Open in Editor',
      'Open in Window',
      'Open in Terminal',
    ]);
  });

  it('opens a worktree in a new window from its group header menu', async () => {
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'project',
      git: true,
    });
    const send = installBridgeSender();
    applyState(storePath('serverStatus', { state: 'running', apiVersion: 2 }));
    openRepoWorkspace();
    seedSessions([
      session('main-session', Date.now(), { directory: '/repo' }),
      session('worktree-session', Date.now() - 1, {
        directory: '/worktrees/feature',
        isGitWorktree: true,
      }),
    ]);
    renderSessionList();
    await vi.waitFor(() =>
      expect(container.querySelectorAll('.session-worktree-group-header')).toHaveLength(2)
    );
    const header = Array.from(
      container.querySelectorAll<HTMLElement>('.session-worktree-group-header')
    ).find((element) => element.textContent?.includes('feature'))!;
    header.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 })
    );
    flushSolid();
    const menu = document.querySelector<HTMLElement>('[aria-label="Worktree actions"]');
    expect(
      Array.from(menu!.querySelectorAll('[role="menuitem"]'), (item) => item.textContent?.trim())
    ).toEqual([
      'Open in Editor',
      'Open in Terminal',
      'Copy path',
      'Worktree changes',
      'Worktree files',
      'Archive sessions',
      'Remove worktree…',
    ]);
    clickMenuItem('Open in Editor');

    expect(send).toHaveBeenCalledWith({
      type: 'vscode/open-folder',
      payload: { sessionId: 'worktree-session', directory: '/worktrees/feature' },
    });
    expect(document.querySelector('[aria-label="Worktree actions"]')).toBeNull();
  });

  it('shows worktree files from its group header menu', async () => {
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'project',
      git: true,
    });
    const showFiles = vi.spyOn(locationActions, 'showWorktreeFiles').mockResolvedValue(true);
    openRepoWorkspace();
    seedSessions([
      session('main-session', Date.now(), { directory: '/repo' }),
      session('worktree-session', Date.now() - 1, {
        directory: '/worktrees/feature',
        isGitWorktree: true,
      }),
    ]);
    renderSessionList();
    await vi.waitFor(() =>
      expect(container.querySelectorAll('.session-worktree-group-header')).toHaveLength(2)
    );
    const header = Array.from(
      container.querySelectorAll<HTMLElement>('.session-worktree-group-header')
    ).find((element) => element.textContent?.includes('feature'))!;
    header.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 })
    );
    flushSolid();
    clickMenuItem('Worktree files');

    expect(showFiles).toHaveBeenCalledExactlyOnceWith('worktree-session', '/worktrees/feature');
    expect(document.querySelector('[aria-label="Worktree actions"]')).toBeNull();
  });

  it('opens a worktree terminal from its group header menu', async () => {
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'project',
      git: true,
    });
    const openTerminal = vi.spyOn(locationActions, 'openSessionTerminal').mockResolvedValue(true);
    openRepoWorkspace();
    seedSessions([
      session('main-session', Date.now(), { directory: '/repo' }),
      session('worktree-session', Date.now() - 1, {
        directory: '/worktrees/feature',
        isGitWorktree: true,
      }),
    ]);
    renderSessionList();
    await vi.waitFor(() =>
      expect(container.querySelectorAll('.session-worktree-group-header')).toHaveLength(2)
    );
    const header = Array.from(
      container.querySelectorAll<HTMLElement>('.session-worktree-group-header')
    ).find((element) => element.textContent?.includes('feature'))!;
    header.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 })
    );
    flushSolid();
    clickMenuItem('Open in Terminal');

    expect(openTerminal).toHaveBeenCalledExactlyOnceWith('worktree-session', '/worktrees/feature');
    expect(document.querySelector('[aria-label="Worktree actions"]')).toBeNull();
  });

  it('opens a terminal in a folder group from its group header menu', async () => {
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'project',
      git: true,
    });
    const openTerminal = vi.spyOn(locationActions, 'openSessionTerminal').mockResolvedValue(true);
    openRepoWorkspace();
    seedSessions([
      session('main-session', Date.now(), { directory: '/repo' }),
      session('worktree-session', Date.now() - 1, {
        directory: '/worktrees/feature',
        isGitWorktree: true,
      }),
    ]);
    renderSessionList();
    await vi.waitFor(() =>
      expect(container.querySelectorAll('.session-worktree-group-header')).toHaveLength(2)
    );
    const header = Array.from(
      container.querySelectorAll<HTMLElement>('.session-worktree-group-header')
    ).find((element) => !element.textContent?.includes('feature'))!;
    header.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 })
    );
    flushSolid();
    const menu = document.querySelector<HTMLElement>('[aria-label="Worktree actions"]');
    expect(menu?.textContent).not.toContain('Open in Editor');
    expect(menu?.textContent).not.toContain('Worktree files');
    expect(menu?.textContent).toContain('Open in Terminal');
    clickMenuItem('Open in Terminal');

    expect(openTerminal).toHaveBeenCalledExactlyOnceWith('main-session', '/repo');
    expect(document.querySelector('[aria-label="Worktree actions"]')).toBeNull();
  });

  it('deletes a worktree and archives its sessions from its group header menu', async () => {
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'project',
      git: true,
    });
    vi.mocked(applySessionListAction).mockReset().mockResolvedValue(true);
    const deleteWorktree = vi
      .spyOn(locationActions, 'deleteSessionWorktree')
      .mockResolvedValue(true);
    openRepoWorkspace();
    applyState(storePath('serverStatus', { state: 'running', apiVersion: 2 }));
    const now = Date.now();
    applyState(storePath('pinnedSessionIds', ['pinned-worktree']));
    seedSessions([
      session('main-session', now, { directory: '/repo' }),
      session('pinned-worktree', now - 1, {
        directory: '/worktrees/feature',
        isGitWorktree: true,
      }),
      session('worktree-session', now - 2, {
        directory: '/worktrees/feature',
        isGitWorktree: true,
      }),
      session('worktree-other', now - 3, {
        directory: '/worktrees/feature',
        isGitWorktree: true,
      }),
      session('archived-worktree', now - 4, {
        directory: '/worktrees/feature',
        isGitWorktree: true,
        time: { created: now - 5, updated: now - 4, archived: now - 4 },
      }),
    ]);
    renderSessionList();
    await vi.waitFor(() =>
      expect(container.querySelectorAll('.session-worktree-group-header')).toHaveLength(2)
    );
    const header = Array.from(
      container.querySelectorAll<HTMLElement>('.session-worktree-group-header')
    ).find((element) => element.textContent?.includes('feature'))!;
    header.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 })
    );
    flushSolid();
    const worktreeMenu = document.querySelector<HTMLElement>('[aria-label="Worktree actions"]');
    expect(worktreeMenu?.textContent).toContain('Archive sessions');
    expect(worktreeMenu?.textContent).toContain('Remove worktree…');
    clickMenuItem('Remove worktree…');
    expect(document.querySelector('[aria-label="Worktree actions"]')?.textContent).toContain(
      'Remove worktree'
    );
    clickMenuItem('Remove worktree');

    await vi.waitFor(() => expect(deleteWorktree).toHaveBeenCalledOnce());
    const [ownerId, directory] = deleteWorktree.mock.calls[0]!;
    expect(['pinned-worktree', 'worktree-session', 'worktree-other']).toContain(ownerId);
    expect(directory).toBe('/worktrees/feature');
    const [action, ids] = vi.mocked(applySessionListAction).mock.calls[0]!;
    expect(action).toBe('archive');
    expect(ids).toHaveLength(3);
    expect(ids).toEqual(
      expect.arrayContaining(['pinned-worktree', 'worktree-session', 'worktree-other'])
    );
    await vi.waitFor(() =>
      expect(container.querySelector('.session-selection-notice')?.textContent).toContain(
        'Worktree removed, 3 sessions archived'
      )
    );
    expect(document.querySelector('[aria-label="Worktree actions"]')).toBeNull();
  });

  it('archives sessions from a non-worktree group header menu', async () => {
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'project',
      git: true,
    });
    vi.mocked(applySessionListAction).mockReset().mockResolvedValue(true);
    openRepoWorkspace();
    const now = Date.now();
    seedSessions([
      session('main-session', now, { directory: '/repo' }),
      session('deleted-worktree-session', now - 1, {
        directory: '/worktrees/deleted',
      }),
      session('deleted-worktree-other', now - 2, {
        directory: '/worktrees/deleted',
      }),
    ]);
    renderSessionList();
    await vi.waitFor(() =>
      expect(container.querySelectorAll('.session-worktree-group-header')).toHaveLength(2)
    );
    const header = Array.from(
      container.querySelectorAll<HTMLElement>('.session-worktree-group-header')
    ).find((element) => element.textContent?.includes('deleted'))!;
    header.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 })
    );
    flushSolid();
    const menu = document.querySelector<HTMLElement>('[aria-label="Worktree actions"]');
    expect(menu?.textContent).not.toContain('Remove worktree');
    expect(menu?.textContent).toContain('Move sessions to Recycle Bin');
    clickMenuItem('Archive sessions');

    await vi.waitFor(() => expect(vi.mocked(applySessionListAction)).toHaveBeenCalled());
    const [action, ids] = vi.mocked(applySessionListAction).mock.calls[0]!;
    expect(action).toBe('archive');
    expect(ids).toEqual(
      expect.arrayContaining(['deleted-worktree-session', 'deleted-worktree-other'])
    );
    expect(ids).toHaveLength(2);
  });

  it('moves sessions from a non-worktree group to the Recycle Bin', async () => {
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'project',
      git: true,
    });
    vi.mocked(applySessionListAction).mockReset().mockResolvedValue(true);
    openRepoWorkspace();
    const now = Date.now();
    seedSessions([
      session('main-session', now, { directory: '/repo' }),
      session('deleted-worktree-session', now - 1, {
        directory: '/worktrees/deleted',
      }),
    ]);
    renderSessionList();
    await vi.waitFor(() =>
      expect(container.querySelectorAll('.session-worktree-group-header')).toHaveLength(2)
    );
    const header = Array.from(
      container.querySelectorAll<HTMLElement>('.session-worktree-group-header')
    ).find((element) => element.textContent?.includes('deleted'))!;
    header.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 })
    );
    flushSolid();
    clickMenuItem('Move sessions to Recycle Bin');

    await vi.waitFor(() => expect(vi.mocked(applySessionListAction)).toHaveBeenCalled());
    expect(vi.mocked(applySessionListAction).mock.calls[0]?.[0]).toBe('delete');
    expect(vi.mocked(applySessionListAction).mock.calls[0]?.[1]).toEqual([
      'deleted-worktree-session',
    ]);
  });

  it('keeps bulk actions off the main group and worktree removal off v1 servers', async () => {
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'project',
      git: true,
    });
    openRepoWorkspace();
    applyState(storePath('serverStatus', { state: 'running', apiVersion: 1 }));
    const now = Date.now();
    seedSessions([
      session('main-session', now, { directory: '/repo' }),
      session('worktree-session', now - 1, {
        directory: '/worktrees/feature',
        isGitWorktree: true,
      }),
    ]);
    renderSessionList();
    await vi.waitFor(() =>
      expect(container.querySelectorAll('.session-worktree-group-header')).toHaveLength(2)
    );
    const openGroupMenu = (name: string) => {
      Array.from(container.querySelectorAll<HTMLElement>('.session-worktree-group-header'))
        .find((element) => element.textContent?.includes(name))!
        .dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            clientX: 40,
            clientY: 50,
          })
        );
      flushSolid();
      return document.querySelector<HTMLElement>('[aria-label="Worktree actions"]')!.textContent;
    };
    const mainMenu = openGroupMenu('repo');
    expect(mainMenu).toContain('Copy path');
    expect(mainMenu).not.toContain('Archive sessions');
    expect(mainMenu).not.toContain('Move sessions to Recycle Bin');
    const worktreeMenu = openGroupMenu('feature');
    expect(worktreeMenu).toContain('Archive sessions');
    expect(worktreeMenu).not.toContain('Remove worktree');
  });

  it('restores archived sessions when removing a worktree fails', async () => {
    vi.spyOn(client.varro.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'project',
      git: true,
    });
    vi.mocked(applySessionListAction).mockReset().mockResolvedValue(true);
    const deleteWorktree = vi
      .spyOn(locationActions, 'deleteSessionWorktree')
      .mockResolvedValue(false);
    openRepoWorkspace();
    applyState(storePath('serverStatus', { state: 'running', apiVersion: 2 }));
    const now = Date.now();
    seedSessions([
      session('main-session', now, { directory: '/repo' }),
      session('worktree-session', now - 1, {
        directory: '/worktrees/feature',
        isGitWorktree: true,
      }),
    ]);
    renderSessionList();
    await vi.waitFor(() =>
      expect(container.querySelectorAll('.session-worktree-group-header')).toHaveLength(2)
    );
    const header = Array.from(
      container.querySelectorAll<HTMLElement>('.session-worktree-group-header')
    ).find((element) => element.textContent?.includes('feature'))!;
    header.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 })
    );
    flushSolid();
    clickMenuItem('Remove worktree…');
    clickMenuItem('Remove worktree');

    await vi.waitFor(() => expect(deleteWorktree).toHaveBeenCalled());
    await vi.waitFor(() => expect(vi.mocked(applySessionListAction)).toHaveBeenCalledTimes(2));
    expect(vi.mocked(applySessionListAction).mock.calls[1]?.[0]).toBe('unarchive');
    expect(vi.mocked(applySessionListAction).mock.calls[1]?.[1]).toEqual(['worktree-session']);
  });

  it('clears an existing v1 share link and copies the session ID from its row menu', async () => {
    const activityUpdatedAt = Date.now() - 60_000;
    const shareUpdatedAt = Date.now();
    mockEmptyDiffSummary();
    const unshareResult = session('session-1', shareUpdatedAt + 1, {
      share: { url: 'https://share.test/1' },
    });
    const pendingUnshare = deferred<Session>();
    const unshare = vi.spyOn(client.session, 'unshare').mockReturnValue(pendingUnshare.promise);
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    applyState(
      storePath('sessions', [
        session('session-1', activityUpdatedAt, { share: { url: 'https://share.test/1' } }),
      ])
    );

    try {
      cleanup = render(
        () => (
          <>
            <SessionListView />
            <SessionActionFeedback />
          </>
        ),
        container
      );
      flushSolid();
      const row = container.querySelector<HTMLElement>('.session-item')!;

      expect(row.querySelector('.session-item-shared-marker')?.getAttribute('title')).toBe(
        'Session is shared'
      );
      const sharedIcon = row.querySelector<HTMLElement>('.shared-session-icon');
      expect(sharedIcon?.classList).toContain('ui-icon');
      expect(sharedIcon?.style.getPropertyValue('--ui-icon-width')).toBe('12px');

      openSessionActions(row);
      const sharedActions = Array.from(
        document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')
      );
      sharedActions.find((button) => button.textContent?.trim() === 'Unshare session')!.click();
      flushSolid();

      expect(document.querySelector('[role="menu"]')).toBeNull();
      await vi.waitFor(() =>
        expect(unshare).toHaveBeenCalledWith('session-1', { directory: '/repo' })
      );
      flushSolid();
      const inFlightEvent = applySessionShareOverride({
        ...unshareResult,
        share: undefined,
      });
      flushSolid();
      expect(inFlightEvent.time.updated).toBe(activityUpdatedAt);

      pendingUnshare.resolve(unshareResult);
      flushSolid();
      await vi.waitFor(() => {
        const feedback = document.querySelector<HTMLElement>('.session-action-feedback');
        expect(feedback?.textContent?.trim()).toBe('Session unshared');
        expect(feedback?.getAttribute('aria-live')).toBe('polite');
        expect(feedback?.classList).toContain('is-success');
      });
      flushSolid();
      expect(appState.sessions[0]?.time.updated).toBe(activityUpdatedAt);
      expect(row.querySelector('.session-item-shared-marker')).toBeNull();
      openSessionActions(row);
      const unsharedActions = Array.from(
        document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')
      );
      expect(unsharedActions.some((button) => button.textContent?.trim() === 'Share session')).toBe(
        false
      );
      expect(
        unsharedActions.some((button) => button.textContent?.trim() === 'Unshare session')
      ).toBe(false);
      unsharedActions.find((button) => button.textContent?.trim() === 'Copy session ID')!.click();
      flushSolid();
      await vi.waitFor(() => expect(writeText).toHaveBeenLastCalledWith('session-1'));
      flushSolid();
      await vi.waitFor(() => {
        expect(document.querySelector('.session-action-feedback')?.textContent?.trim()).toBe(
          'Session ID copied'
        );
      });
      flushSolid();
    } finally {
      if (clipboardDescriptor) {
        Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
        flushSolid();
      }
      flushSolid();
    }
  });

  it('closes the context menu without selecting another session with one click', () => {
    mockEmptyDiffSummary();
    const updated = Date.now();
    applyState(
      storePath('sessions', [session('session-1', updated), session('session-2', updated - 1)])
    );
    renderSessionList();

    const rows = container.querySelectorAll<HTMLElement>('.session-item');
    const owningRow = rows[0]!;
    const otherRow = rows[1]!;
    vi.mocked(selectSession).mockClear();
    openSessionActions(owningRow);

    expect(owningRow.classList.contains('is-context-selected')).toBe(true);
    expect(otherRow.classList.contains('is-context-obscured')).toBe(true);
    expect(owningRow.hasAttribute('inert')).toBe(true);
    expect(otherRow.hasAttribute('inert')).toBe(true);

    otherRow.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    flushSolid();
    expect(otherRow.classList.contains('keyboard-focus')).toBe(false);

    otherRow.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
    flushSolid();
    click(otherRow.querySelector<HTMLButtonElement>('.session-item-main')!);

    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(otherRow.classList.contains('is-context-obscured')).toBe(false);
    expect(otherRow.hasAttribute('inert')).toBe(false);
    expect(selectSession).not.toHaveBeenCalled();
  });

  it('freezes session row order until the context menu closes', () => {
    mockEmptyDiffSummary();
    const updated = Date.now();
    seedSessions([session('session-1', updated), session('session-2', updated - 1)]);
    renderSessionList();

    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
    seedSessions([session('session-1', updated), session('session-2', updated + 1)]);

    const rowTitles = () =>
      Array.from(container.querySelectorAll('.session-item-title-text')).map(
        (element) => element.textContent
      );
    expect(rowTitles()).toEqual(['session-1', 'session-2']);

    document.body.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, cancelable: true })
    );
    flushSolid();

    expect(rowTitles()).toEqual(['session-2', 'session-1']);
  });

  it('keeps the context menu and owning row selected across session list updates', () => {
    mockEmptyDiffSummary();
    const now = Date.now();
    seedSessions([session('session-1', now, { title: 'First session' })]);
    renderSessionList();
    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);

    expect(
      container.querySelector('.session-item')?.classList.contains('is-context-selected')
    ).toBe(true);
    expect(document.querySelector('[role="menu"]')).not.toBeNull();

    seedSessions([
      session('session-1', now + 1, { title: 'Updated session' }),
      session('archived-session', now - 2 * 24 * 60 * 60 * 1_000),
    ]);

    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    expect(
      container.querySelector('.session-item')?.classList.contains('is-context-selected')
    ).toBe(true);
  });

  it('keeps an in-progress rename across session list updates', async () => {
    mockEmptyDiffSummary();
    const now = Date.now();
    seedSessions([session('session-1', now, { title: 'First session' })]);
    renderSessionList();
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(
        container.querySelector<HTMLInputElement>('.session-list-search-input')
      )
    );
    flushSolid();

    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
    clickMenuItem('Rename');
    await Promise.resolve();
    flushSolid();
    const input = document.querySelector<HTMLInputElement>('[id^="session-rename-"]')!;
    input.value = 'Draft rename';
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();
    input.focus();
    flushSolid();
    input.setSelectionRange(5, 5);
    flushSolid();
    input.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    flushSolid();

    const unrelatedMutation = document.createElement('div');
    document.body.append(unrelatedMutation);
    await Promise.resolve();
    flushSolid();
    expect(input.selectionStart).toBe(5);
    expect(input.selectionEnd).toBe(5);
    unrelatedMutation.remove();
    flushSolid();

    seedSessions([
      session('session-1', now + 1, { title: 'Updated session' }),
      session('archived-session', now - 2 * 24 * 60 * 60 * 1_000),
    ]);

    await vi.waitFor(() => {
      const updatedInput = document.querySelector<HTMLInputElement>('[id^="session-rename-"]');
      expect(updatedInput?.value).toBe('Draft rename');
      expect(document.activeElement).toBe(updatedInput);
      expect(updatedInput?.selectionStart).toBe(5);
      expect(updatedInput?.selectionEnd).toBe(5);
    });
    flushSolid();
    expect(
      container.querySelector('.session-item')?.classList.contains('is-context-selected')
    ).toBe(true);
  });

  it('does not override repeated caret placement while renaming', async () => {
    mockEmptyDiffSummary();
    const now = Date.now();
    seedSessions([session('session-1', now, { title: 'First session' })]);
    renderSessionList();

    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
    clickMenuItem('Rename');
    await Promise.resolve();
    flushSolid();

    const input = document.querySelector<HTMLInputElement>('[id^="session-rename-"]')!;
    const setSelectionRange = vi.spyOn(input, 'setSelectionRange');

    input.setSelectionRange(3, 3);
    flushSolid();
    setSelectionRange.mockClear();
    input.dispatchEvent(new Event('select', { bubbles: true }));
    flushSolid();
    input.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    flushSolid();

    input.setSelectionRange(8, 8);
    flushSolid();
    setSelectionRange.mockClear();
    input.dispatchEvent(new Event('select', { bubbles: true }));
    flushSolid();
    input.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(setSelectionRange).not.toHaveBeenCalled();
    expect(input.selectionStart).toBe(8);
    expect(input.selectionEnd).toBe(8);
  });

  it('closes the context menu when rename is cancelled', () => {
    mockEmptyDiffSummary();
    const updated = Date.now();
    seedSessions([session('session-1', updated), session('session-2', updated - 1)]);
    renderSessionList();

    const rows = container.querySelectorAll<HTMLElement>('.session-item');
    openSessionActions(rows[0]!);
    clickMenuItem('Rename');
    Array.from(document.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent === 'Cancel')!
      .click();
    flushSolid();

    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.querySelector('.session-item-actions-backdrop')).toBeNull();
    expect(rows[0]!.classList.contains('is-context-selected')).toBe(false);
    expect(rows[1]!.classList.contains('is-context-obscured')).toBe(false);
  });

  it('disables Rename for a read-only moved link without opening the form', () => {
    seedSessions([
      session('moved', Date.now(), {
        directory: '/outside',
        transfer: { originDirectory: '/repo', available: false },
      }),
    ]);
    renderSessionList();
    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);

    const rename = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')
    ).find((button) => button.textContent?.trim() === 'Rename')!;
    expect(rename.disabled).toBe(true);
    expect(rename.title).toBe('Open the destination folder to rename this moved conversation');
    click(rename);

    expect(document.querySelector('.session-item-rename-form')).toBeNull();
    expect(renameSessionMock).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'renames a writable session from its row menu, moved=%s',
    async (moved) => {
      mockEmptyDiffSummary();
      seedSessions([
        session('session-1', Date.now(), {
          transfer: moved ? { originDirectory: '/other', available: true } : undefined,
        }),
      ]);
      renderSessionList();

      openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
      const rename = Array.from(
        document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')
      ).find((button) => button.textContent?.trim() === 'Rename')!;
      expect(rename.disabled).toBe(false);
      expect(rename.hasAttribute('title')).toBe(false);
      click(rename);

      const input = document.querySelector<HTMLInputElement>('[id^="session-rename-"]')!;
      input.value = '  Better title  ';
      input.dispatchEvent(new InputEvent('input', { bubbles: true }));
      flushSolid();
      input.closest('form')!.dispatchEvent(new SubmitEvent('submit', { bubbles: true }));
      flushSolid();

      await vi.waitFor(() => {
        expect(renameSessionMock).toHaveBeenCalledWith('session-1', 'Better title');
      });
      flushSolid();
      await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull());
      flushSolid();
    }
  );

  it('opens the row menu at the right-click position without an actions button', () => {
    mockEmptyDiffSummary();
    const updated = Date.now();
    applyState(
      storePath('sessions', [
        session('parent', updated),
        session('child', updated - 1, { parentID: 'parent' }),
      ])
    );
    cleanup = render(() => <SessionListView onOpenSubagents={vi.fn()} />, container);
    flushSolid();

    const row = container.querySelector<HTMLElement>('.session-item')!;
    expect(row.querySelector('.session-item-actions-trigger')).toBeNull();

    openSessionActions(row, 72, 84);

    const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
    expect(menu.style.left).toBe('72px');
    expect(menu.style.top).toBe('84px');
  });
});

describe('SessionListView load errors', () => {
  it('shows the bottom separator only for secondary groups or overflowing sessions', async () => {
    const now = Date.now();
    applyState(storePath('sessions', [session('recent', now)]));
    renderSessionList();

    const list = container.querySelector<HTMLElement>('.session-list-view')!;
    const scroll = container.querySelector<HTMLElement>('.session-list-scroll')!;
    expect(list.classList).not.toContain('has-bottom-separator');

    const rows = scroll.querySelector<HTMLElement>('.session-list-rows')!;
    Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: 100 });
    Object.defineProperty(rows, 'offsetHeight', { configurable: true, value: 101 });
    window.dispatchEvent(new Event('resize'));
    flushSolid();
    await Promise.resolve();
    flushSolid();
    expect(list.classList).toContain('has-bottom-separator');

    Object.defineProperty(rows, 'offsetHeight', { configurable: true, value: 100 });
    window.dispatchEvent(new Event('resize'));
    flushSolid();
    await Promise.resolve();
    flushSolid();
    expect(list.classList).not.toContain('has-bottom-separator');

    applyState(
      storePath('sessions', [
        ...Array.from({ length: 50 }, (_, index) => session(`recent-${index}`, now - index)),
        archivedSession('archived', now),
      ])
    );
    await Promise.resolve();
    flushSolid();
    expect(list.classList).toContain('has-bottom-separator');
  });

  it('loads an archive session instead of showing an unknown zero count', async () => {
    const now = Date.now();
    const recent = Array.from({ length: 50 }, (_, index) =>
      session(`recent-${index}`, now - index)
    );
    const archived = archivedSession('archived', now);
    loadMoreSessionsMock.mockImplementationOnce(async () => {
      setState(storePath('sessions', [...recent, archived]));
      setState(storePath('sessionsHasMore', false));
    });
    applyState(storePath('sessions', recent));
    applyState(storePath('sessionsHasMore', true));
    renderSessionList();

    expect(container.textContent).not.toContain('0+');
    await vi.waitFor(() => expect(loadMoreSessionsMock).toHaveBeenCalledOnce());
    flushSolid();
    await vi.waitFor(() => {
      const archive = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.session-list-section-toggle')
      ).find((button) => button.textContent?.includes('Archive'));
      expect(archive?.textContent).toContain('1');
    });
    flushSolid();
  });

  it('offers continuation when the loaded page has no visible sessions', () => {
    applyState(storePath('sessionsHasMore', true));
    renderSessionList();

    expect(container.textContent).not.toContain('No sessions yet');
    expect(container.querySelector('.session-list-continuation')).not.toBeNull();
    expect(container.textContent).not.toContain('Load more');
  });

  it('skips the skeleton for quick loads and replaces it with retry on failure', () => {
    vi.useFakeTimers();
    try {
      applyState(storePath('sessionsHasMore', true));
      applyState(storePath('sessionsLoadingMore', true));
      renderSessionList();
      const rows = () => container.querySelectorAll('.session-list-skeleton-row');
      vi.advanceTimersByTime(80);
      applyState(storePath('sessionsLoadingMore', false));
      vi.advanceTimersByTime(200);
      flushSolid();
      expect(rows()).toHaveLength(0);

      applyState(storePath('sessionsLoadingMore', true));
      vi.advanceTimersByTime(200);
      flushSolid();
      expect(rows()).toHaveLength(3);
      applyState(storePath('sessions', [session('older', Date.now() - 8 * 86_400_000)]));
      expect(rows()).toHaveLength(1);

      applyState(storePath('sessionsPaginationError', 'Failed to load more sessions'));
      applyState(storePath('sessionsLoadingMore', false));
      expect(rows()).toHaveLength(0);
      const retry = container.querySelector<HTMLButtonElement>(
        '.session-list-continuation-error button'
      )!;
      loadMoreSessionsMock.mockClear();
      click(retry);
      expect(loadMoreSessionsMock).toHaveBeenCalledOnce();
    } finally {
      unmount();
      restoreRealTimers();
    }
  });

  it('observes a continuation sentinel that appears after mount and disconnects on disposal', async () => {
    const observed = new Map<Element, IntersectionObserverCallback>();
    const disconnect = vi.fn();
    class TestIntersectionObserver {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        observed.set(target, this.callback);
      }
      unobserve(target: Element) {
        observed.delete(target);
      }
      disconnect() {
        disconnect();
        observed.clear();
      }
    }
    globalThis.IntersectionObserver =
      fixture<typeof IntersectionObserver>(TestIntersectionObserver);

    renderSessionList();
    expect(container.querySelector('.session-list-continuation')).toBeNull();
    await Promise.resolve();
    flushSolid();

    applyState(storePath('sessionsHasMore', true));
    await Promise.resolve();
    flushSolid();

    const continuation = container.querySelector('.session-list-continuation')!;
    expect(observed.has(continuation)).toBe(true);
    loadMoreSessionsMock.mockClear();
    // SAFETY: The callback fixture supplies the browser entry and observer shapes used by this test.
    observed.get(continuation)?.(
      [{ target: continuation, isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver
    );
    await vi.waitFor(() => expect(loadMoreSessionsMock).toHaveBeenCalledOnce());
    flushSolid();

    applyState(storePath('sessionsHasMore', false));
    await Promise.resolve();
    flushSolid();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(observed.size).toBe(0);

    applyState(storePath('sessionsHasMore', true));
    await Promise.resolve();
    flushSolid();
    expect(observed.has(container.querySelector('.session-list-continuation')!)).toBe(true);

    unmount();
    expect(disconnect).toHaveBeenCalledTimes(2);
  });

  it('does not paginate beyond recent sessions for a status filter', () => {
    applyState(storePath('sessions', [session('running', Date.now())]));
    applyState(storePath('sessionStatus', { running: { type: 'busy' } }));
    applyState(storePath('sessionsHasMore', true));

    cleanup = render(() => <SessionListView sessionFilter="running" />, container);
    flushSolid();

    expect(container.querySelector('.session-item-title-text')?.textContent).toBe('running');
    expect(container.querySelector('.session-list-continuation')).toBeNull();
    expect(loadMoreSessionsMock).not.toHaveBeenCalled();
  });

  function observeSessionContinuation() {
    const callbacks = new Map<Element, IntersectionObserverCallback>();
    class TestIntersectionObserver {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        callbacks.set(target, this.callback);
      }
      unobserve(target: Element) {
        callbacks.delete(target);
      }
      disconnect() {}
    }
    globalThis.IntersectionObserver =
      fixture<typeof IntersectionObserver>(TestIntersectionObserver);
    return () => {
      const continuation = container.querySelector('.session-list-continuation')!;
      callbacks.get(continuation)!(
        [fixture<IntersectionObserverEntry>({ target: continuation, isIntersecting: true })],
        fixture<IntersectionObserver>({})
      );
      flushSolid();
    };
  }

  it('keeps Archive hidden during discovery and retries its lookup independently of Older', async () => {
    const now = Date.now();
    const list = vi
      .spyOn(client.session, 'list')
      .mockRejectedValueOnce(new Error('Archive unavailable'))
      .mockResolvedValueOnce({ items: [archivedSession('deep', now)], hasMore: true });
    seedSessions([
      session('recent', now),
      ...Array.from({ length: 50 }, (_, index) => session(`old-${index}`, now - 8 * 86_400_000)),
    ]);
    applyState(storePath('sessionsHasMore', true));
    renderSessionList();
    const archive = () => container.querySelector('[aria-label="Expand Archive"]');
    expect(archive()).toBeNull();
    await vi.waitFor(() => {
      flushSolid();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'Archive unavailable'
      );
    });
    expect(archive()).toBeNull();
    click(container.querySelector<HTMLButtonElement>('.session-list-continuation-error button')!);
    await vi.waitFor(() => {
      flushSolid();
      expect(archive()).not.toBeNull();
    });
    expect(container.textContent).toContain('Archive1+');
    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenLastCalledWith({
      limit: 1,
      archivedOnly: true,
      roots: true,
      signal: expect.any(AbortSignal),
    });
    expect(loadMoreSessionsMock).not.toHaveBeenCalled();
  });

  it('retries only Archive when an earlier history preload finishes with too few Older rows', async () => {
    const intersect = observeSessionContinuation();
    const archived = archivedSession('archived', Date.now());
    const list = vi
      .spyOn(client.session, 'list')
      .mockRejectedValueOnce(new Error('Archive unavailable'))
      .mockResolvedValueOnce({ items: [archived], hasMore: false });
    applyState(storePath('sessions', [session('recent', Date.now()), archived]));
    applyState(storePath('sessionsHasMore', true));
    applyState(storePath('sessionsLoadingMore', true));
    renderSessionList();
    click(container.querySelector<HTMLButtonElement>('[aria-label="Expand Archive"]')!);
    intersect();
    applyState(storePath('sessionsLoadingMore', false));
    await vi.waitFor(() => {
      flushSolid();
      expect(container.querySelector('.session-list-continuation-error')?.textContent).toContain(
        'Archive unavailable'
      );
    });
    expect(appState.sessionsPaginationError).toBeNull();
    click(container.querySelector<HTMLButtonElement>('.session-list-continuation-error button')!);
    await vi.waitFor(() => {
      flushSolid();
      expect(container.querySelector('.session-list-continuation')).toBeNull();
      expect(container.querySelector('[data-session-id="archived"]')).not.toBeNull();
    });
    expect(list.mock.calls.map(([options]) => options?.archivedOnly)).toEqual([true, true]);
    expect(loadMoreSessionsMock).not.toHaveBeenCalled();
    expect(appState.sessionsHasMore).toBe(true);
  });

  it('resolves the archive count without loading Older or resurrecting an unarchived session', async () => {
    const intersect = observeSessionContinuation();
    const now = Date.now();
    const archivedSessions = Array.from({ length: 50 }, (_, index) =>
      archivedSession(`archived-${index}`, now - (index + 2) * 86_400_000)
    );
    const pending = deferred<{ items: Session[]; hasMore: boolean }>();
    const list = vi.spyOn(client.session, 'list').mockReturnValueOnce(pending.promise);
    applyState(
      storePath('sessions', [
        ...Array.from({ length: 50 }, (_, index) => session(`recent-${index}`, now - index)),
        ...archivedSessions,
      ])
    );
    applyState(storePath('sessionsHasMore', true));
    renderSessionList();

    const archive = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.session-list-section-toggle')
    ).find((button) => button.textContent?.includes('Archive'));
    expect(archive?.textContent).toContain('50+');
    expect(loadMoreSessionsMock).not.toHaveBeenCalled();

    click(archive!);
    intersect();

    expect(list).toHaveBeenCalledWith({
      limit: 150,
      roots: true,
      archivedOnly: true,
      signal: expect.any(AbortSignal),
    });
    applyState(storePath('sessions', 50, 'time', 'archived', undefined));
    pending.resolve({
      items: [...archivedSessions, archivedSession('deep-archive', now), session('unrelated', 1)],
      hasMore: false,
    });
    await vi.waitFor(() => {
      flushSolid();
      expect(container.querySelector('[data-session-id="deep-archive"]')).not.toBeNull();
    });
    expect(archive?.textContent).toBe('Archive50');
    expect(appState.sessions.some((row) => row.id === 'unrelated')).toBe(false);
    expect(appState.sessionsHasMore).toBe(true);
    expect(container.querySelector('.session-list-continuation')).toBeNull();
    expect(loadMoreSessionsMock).not.toHaveBeenCalled();
    flushSolid();
  });

  it('loads another session window while fewer than 50 history sessions are loaded', async () => {
    const now = Date.now();
    applyState(storePath('sessions', [session('recent', now), archivedSession('archived', now)]));
    applyState(storePath('sessionsHasMore', true));

    renderSessionList();

    await vi.waitFor(() => expect(loadMoreSessionsMock).toHaveBeenCalledOnce());
    flushSolid();
  });

  it('searches all sessions without adding search-only sessions to the archive', async () => {
    const now = Date.now();
    const loadedSessions = [
      ...Array.from({ length: 50 }, (_, index) => session(`recent-${index}`, now - index)),
      archivedSession('archived', now),
    ];
    const searchOnlySession = session('deep-archive', now - 30 * 86_400_000, {
      title: 'Flick through old notes',
    });
    vi.spyOn(client.session, 'list').mockResolvedValueOnce({
      items: [searchOnlySession],
      hasMore: false,
    });
    applyState(storePath('sessions', loadedSessions));
    applyState(storePath('sessionsHasMore', true));
    renderSessionList();

    await vi.waitFor(() => expect(loadMoreSessionsMock).toHaveBeenCalledOnce());
    flushSolid();

    const getArchive = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('.session-list-section-toggle')
      ).find((button) => button.textContent?.includes('Archive'))!;
    expect(getArchive().textContent).toContain('1+');
    click(getArchive());

    const search = container.querySelector<HTMLInputElement>('.session-list-search-input')!;
    search.value = '  flick  ';
    search.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();

    await vi.waitFor(() => {
      expect(container.querySelector('.session-item-title-text')?.textContent).toBe(
        'Flick through old notes'
      );
    });
    flushSolid();
    expect(client.session.list).toHaveBeenCalledOnce();
    expect(client.session.list).toHaveBeenCalledWith({
      limit: 30,
      search: 'flick',
      roots: true,
      signal: expect.any(AbortSignal),
    });
    expect(loadMoreSessionsMock).toHaveBeenCalledOnce();
    expect(container.querySelector('.session-list-continuation')).toBeNull();
    expect(appState.sessions).toEqual(loadedSessions);

    const clearIcon = container.querySelector<HTMLElement>('.session-list-search-clear-icon');
    expect(clearIcon?.classList).toContain('ui-icon');
    expect(clearIcon?.style.getPropertyValue('--ui-icon-width')).toBe('10px');
    click(container.querySelector<HTMLButtonElement>('.session-list-search-clear')!);

    expect(container.textContent).not.toContain('Flick through old notes');
    expect(getArchive().textContent).toContain('1+');
    expect(appState.sessions).toEqual(loadedSessions);
  });

  it('debounces search, aborts immediately, and ignores stale responses', async () => {
    vi.useFakeTimers();
    const first = deferred<{ items: Session[]; hasMore: false }>();
    const second = deferred<{ items: Session[]; hasMore: false }>();
    const list = vi
      .spyOn(client.session, 'list')
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    try {
      renderSessionList();
      const search = container.querySelector<HTMLInputElement>('.session-list-search-input')!;
      search.value = 'first';
      search.dispatchEvent(new InputEvent('input', { bubbles: true }));
      flushSolid();

      await vi.advanceTimersByTimeAsync(199);
      flushSolid();
      expect(list).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      flushSolid();
      expect(list).toHaveBeenCalledOnce();
      const firstSignal = list.mock.calls[0]![0]!.signal!;

      search.value = 'second';
      search.dispatchEvent(new InputEvent('input', { bubbles: true }));
      flushSolid();
      expect(firstSignal.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(199);
      flushSolid();
      expect(list).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      flushSolid();
      expect(list).toHaveBeenCalledTimes(2);

      second.resolve({
        items: [session('current-result', 2, { title: 'Current result' })],
        hasMore: false,
      });
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(container.querySelector('.session-item-title-text')?.textContent).toBe(
        'Current result'
      );

      first.resolve({
        items: [session('stale-result', 1, { title: 'Stale result' })],
        hasMore: false,
      });
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(container.querySelector('.session-item-title-text')?.textContent).toBe(
        'Current result'
      );

      search.value = 'cancelled';
      search.dispatchEvent(new InputEvent('input', { bubbles: true }));
      flushSolid();
      click(container.querySelector<HTMLButtonElement>('.session-list-search-clear')!);
      await vi.advanceTimersByTimeAsync(200);
      flushSolid();
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      unmount();
      restoreRealTimers();
      flushSolid();
    }
  });

  it('resolves paginated sub-agents without adding archive sessions to loaded state', async () => {
    const now = Date.now();
    const loadedSessions = [
      session('parent', now, { directory: '/repo-a' }),
      session('loaded-child', now - 1, { parentID: 'parent', directory: '/repo-a' }),
    ];
    const unrelatedArchiveSession = session('unrelated-archive', now - 30 * 86_400_000);
    const paginatedChild = session('paginated-child', now - 2, {
      parentID: 'parent',
      directory: '/repo-b',
    });
    vi.spyOn(client.session, 'list')
      .mockResolvedValueOnce({
        items: [...loadedSessions, unrelatedArchiveSession],
        hasMore: true,
      })
      .mockResolvedValueOnce({
        items: [...loadedSessions, unrelatedArchiveSession],
        hasMore: true,
      })
      .mockResolvedValueOnce({
        items: [...loadedSessions, unrelatedArchiveSession],
        hasMore: true,
      })
      .mockResolvedValueOnce({
        items: [...loadedSessions, unrelatedArchiveSession, paginatedChild],
        hasMore: false,
      });
    applyState(storePath('sessions', loadedSessions));
    applyState(storePath('sessionsHasMore', true));
    applyState(
      storePath('editorContext', {
        workspacePath: '/repo-a',
        workspaceFolders: [
          { name: 'Repo A', path: '/repo-a' },
          { name: 'Repo B', path: '/repo-b' },
        ],
        activeFile: null,
        selection: null,
        diagnostics: [],
      })
    );

    cleanup = render(() => <SessionListView subagentParentId="parent" />, container);
    flushSolid();

    await vi.waitFor(() => {
      expect(
        Array.from(container.querySelectorAll('.session-item-title-text')).map(
          (element) => element.textContent
        )
      ).toEqual(['loaded-child', 'paginated-child']);
    });
    flushSolid();
    const selector = container.querySelector('.session-list-workspace-selector');
    selector?.querySelector<HTMLButtonElement>('.workspace-picker-button')?.click();
    flushSolid();
    selector?.querySelector<HTMLButtonElement>('[data-workspace-path="/repo-b"]')?.click();
    flushSolid();
    expect(
      Array.from(container.querySelectorAll('.session-item-title-text')).map(
        (element) => element.textContent
      )
    ).toEqual(['paginated-child']);
    expect(client.session.list).toHaveBeenNthCalledWith(1, {
      limit: 100,
      signal: expect.any(AbortSignal),
    });
    expect(client.session.list).toHaveBeenNthCalledWith(2, {
      limit: 200,
      signal: expect.any(AbortSignal),
    });
    expect(client.session.list).toHaveBeenNthCalledWith(3, {
      limit: 400,
      signal: expect.any(AbortSignal),
    });
    expect(client.session.list).toHaveBeenNthCalledWith(4, {
      limit: 800,
      signal: expect.any(AbortSignal),
    });
    expect(loadMoreSessionsMock).not.toHaveBeenCalled();
    expect(container.querySelector('.session-list-continuation')).toBeNull();
    expect(container.textContent).not.toContain('unrelated-archive');
    expect(appState.sessions).toEqual(loadedSessions);
  });

  it('shows a retryable error instead of the empty state when sessions fail to load', async () => {
    applyState(storePath('sessionsLoadError', 'Failed to load sessions'));
    renderSessionList();

    const errorRow = container.querySelector('.session-load-error');
    expect(errorRow?.textContent).toContain('Failed to load sessions');
    expect(container.textContent).not.toContain('No sessions yet');

    const retry = errorRow?.querySelector<HTMLButtonElement>('button');
    expect(retry).not.toBeNull();
    retry!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    await vi.waitFor(() => expect(reloadSessionsMock).toHaveBeenCalledTimes(1));
    flushSolid();
  });

  it('keeps the empty state when sessions load fine', () => {
    renderSessionList();

    expect(container.querySelector('.session-load-error')).toBeNull();
    expect(container.textContent).toContain('No sessions yet');
  });
});
