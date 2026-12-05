import { ariaBoolean } from '../lib/aria';
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from 'solid-js';
import { getSessionTreeIds, isActiveSessionWorking, showChangedFiles, state } from '../lib/state';
import { client, serverEvents } from '../lib/client';
import { createRecordSnapshots } from '../lib/record-snapshots';
import { postMessage } from '../lib/bridge';
import {
  getDiffFileChanges,
  MessageFileChangeScan,
  type FileChange,
  type FileChangeKind,
} from '../lib/tool-file-change';
import { createSettledHistoryRanges } from './message-list/history-segments';
import { isMessageBehindStagedRevert } from './message-list/thread-visibility';
import { getDiffSummaryStats } from './chat/SessionListView';
import { formatDisplayPath, getLeafPathName } from '../lib/path-display';
import { formatEditCount } from '../lib/format';
import { navArrowDownIcon } from '../lib/ui-icons';
import { FileTypeIcon } from './FileTypeIcon';
import { UiIcon } from './UiIcon';
import { isObject } from '../lib/runtime-values';
import { getToolKind } from '../../shared/tool-normalization';
import type { SessionStepFiles } from '../../shared/protocol';
import type { MessageEntry } from '../types';

type FileChangeKindBadges = Record<FileChangeKind, { label: string; title: string; class: string }>;

export const KIND_BADGE = {
  added: { label: 'A', title: 'Added', class: 'is-added' },
  edited: { label: 'M', title: 'Modified', class: 'is-edited' },
  removed: { label: 'D', title: 'Removed', class: 'is-removed' },
  moved: { label: 'R', title: 'Renamed', class: 'is-moved' },
} satisfies FileChangeKindBadges;
const CHANGED_FILE_DISPLAY_LIMIT = 100;
const STEP_FILES_REFRESH_MS = 2_000;
// These remove recorded steps, so a result read before them describes history that is gone.
export const HISTORY_REMOVAL_EVENTS = [
  'message.removed',
  'message.part.removed',
  'session.next.revert.staged',
  'session.next.revert.cleared',
  'session.next.revert.committed',
] as const;

function getActiveSession() {
  return state.sessions.find((session) => session.id === state.activeSessionId);
}

function ranShell(messages: readonly MessageEntry[]) {
  return messages.some((message) =>
    message.parts.some((part) => part.type === 'tool' && getToolKind(part.tool) === 'terminal')
  );
}

/**
 * Subagent messages and shell edits never reach this transcript's edit tools, so read the files
 * OpenCode recorded for every step of the chat and its subagents. Returns null until they are known
 * or when they do not apply; the panel then counts only the chat's own edit tools.
 */
function createSessionStepFiles() {
  const [result, setResult] = createSignal<{ sessionID: string; data: SessionStepFiles } | null>(
    null,
    {
      // Most refreshes of a running chat change nothing; do not rescan its history for them.
      equals: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    }
  );
  // Advances once a result accounts for removed history, so rows cached before it are dropped.
  const [historyVersion, setHistoryVersion] = createSignal(0);
  const directory = createMemo(() => getActiveSession()?.directory);
  // V1 reports a staged rewind only as a session update.
  const stagedReverts = createMemo(() => {
    const ids = new Set(getSessionTreeIds(state.activeSessionId));
    return state.sessions
      .flatMap(({ id, revert }) => (revert && ids.has(id) ? [`${id}:${revert.messageID}`] : []))
      .toSorted()
      .join('\n');
  });
  const treeIds = createMemo(() => [...getSessionTreeIds(state.activeSessionId, state.sessions)]);
  // The session list can drop a deleted subagent before this panel sees its event.
  const knownTree = new Set<string>();
  let invalidateActive: (() => void) | undefined;
  createEffect(
    () => ({
      sessionID: showChangedFiles() ? state.activeSessionId : null,
      directory: directory(),
    }),
    ({ sessionID, directory: sessionDirectory }) => {
      if (!sessionID) return;
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let loading = false;
      let stale = false;
      let delay = STEP_FILES_REFRESH_MS;
      // Counts history removals, and the last one the shown result accounts for.
      let removals = 0;
      let settledRemovals = 0;
      const load = async () => {
        timer = undefined;
        loading = true;
        stale = false;
        const startedAt = Date.now();
        const startedRemovals = removals;
        // A read that started before a removal can still contain the removed steps.
        const current = () => !controller.signal.aborted && startedRemovals === removals;
        const settle = (next: { sessionID: string; data: SessionStepFiles } | null) => {
          if (settledRemovals !== startedRemovals) setHistoryVersion((value) => value + 1);
          settledRemovals = startedRemovals;
          setResult(next);
        };
        try {
          const data = await client.varro.session.stepFiles(sessionID, {
            directory: sessionDirectory,
            signal: controller.signal,
          });
          if (current()) settle({ sessionID, data });
        } catch {
          // Keep the last known files, or the chat's own edits, until the next step retries. After a
          // removal the last known files are wrong, so only the chat's own edits remain.
          if (current() && settledRemovals !== startedRemovals) settle(null);
        }
        loading = false;
        // Without local database access this reads whole histories; do not refresh back to back.
        delay = Math.max(STEP_FILES_REFRESH_MS, (Date.now() - startedAt) * 5);
        if (stale) refresh();
      };
      const refresh = () => {
        stale = true;
        if (loading || timer || controller.signal.aborted) return;
        const wait = settledRemovals === removals ? delay : STEP_FILES_REFRESH_MS;
        timer = setTimeout(() => void load(), wait);
      };
      const invalidate = () => {
        const first = settledRemovals === removals;
        removals += 1;
        if (first && timer) {
          // Do not keep removed files for a long wait that only throttles ordinary refreshes.
          clearTimeout(timer);
          timer = undefined;
        }
        refresh();
      };
      invalidateActive = invalidate;
      const inTree = (eventSessionID: string | undefined) =>
        !!eventSessionID &&
        (eventSessionID === sessionID || getSessionTreeIds(sessionID).includes(eventSessionID));
      const refreshTree = (eventSessionID: string | undefined) => {
        if (inTree(eventSessionID)) refresh();
      };
      const unsubscribe = [
        serverEvents.on('server.connected', refresh),
        ...(['session.next.step.ended', 'session.next.step.failed', 'session.idle'] as const).map(
          (type) => serverEvents.on(type, (event) => refreshTree(event.properties?.sessionID))
        ),
        ...HISTORY_REMOVAL_EVENTS.map((type) =>
          serverEvents.on(type, (event) => {
            if (inTree(event.properties?.sessionID)) invalidate();
          })
        ),
        serverEvents.on('session.deleted', (event) => {
          const id = event.properties?.info?.id ?? event.properties?.sessionID;
          if (id && id !== sessionID && (knownTree.has(id) || inTree(id))) invalidate();
        }),
        // V1 publishes a step's files as a patch part.
        serverEvents.on('message.part.updated', (event) => {
          const part = event.properties?.part;
          if (part?.type === 'patch') refreshTree(part.sessionID);
        }),
      ];
      void load();
      return () => {
        if (invalidateActive === invalidate) invalidateActive = undefined;
        controller.abort();
        clearTimeout(timer);
        for (const stop of unsubscribe) stop();
      };
    }
  );
  createEffect(
    () => ({ sessionID: state.activeSessionId, reverts: stagedReverts(), tree: treeIds() }),
    (next, previous) => {
      if (previous?.sessionID !== next.sessionID) knownTree.clear();
      for (const id of next.tree) knownTree.add(id);
      // Opening a chat already reads its current history.
      if (previous?.sessionID === next.sessionID && previous.reverts !== next.reverts) {
        invalidateActive?.();
      }
    }
  );
  const stepFiles = createMemo(() => {
    const current = result();
    return current?.sessionID === state.activeSessionId && current?.data.applies
      ? current.data
      : null;
  });
  // A chat that used only edit tools can have moved too.
  const placements = createMemo(() => {
    const current = result();
    return current?.sessionID === state.activeSessionId ? current?.data.placements : undefined;
  });
  return { stepFiles, placements, historyVersion };
}

export type ChangedFilesSummary = { files: number; truncated: boolean };

export function ChangedFilesList(props: {
  /** Reports the shown file count, or `null` while the list is hidden. */
  onSummaryChange?: (summary: ChangedFilesSummary | null) => void;
}) {
  let cachedSessionId: string | null = null;
  let cachedHistoryVersion = 0;
  let cachedChanges: FileChange[] = [];
  let cachedSummaryStats: ReturnType<typeof getDiffSummaryStats> = null;
  const messageSnapshots = createRecordSnapshots(() => state.messages);
  const activeMessages = createMemo(() => {
    const sessionId = state.activeSessionId;
    const boundary = getActiveSession()?.revert?.messageID;
    return sessionId
      ? messageSnapshots().filter(
          (entry) =>
            entry.info.sessionID === sessionId &&
            !isMessageBehindStagedRevert(entry.info.id, boundary)
        )
      : [];
  });

  const { stepFiles, placements, historyVersion } = createSessionStepFiles();
  const resetCacheForSession = (sessionId: string | null) => {
    const version = historyVersion();
    if (cachedSessionId === sessionId && cachedHistoryVersion === version) return;
    cachedSessionId = sessionId;
    cachedHistoryVersion = version;
    cachedChanges = [];
    cachedSummaryStats = null;
  };
  const stepScan = createMemo(() => {
    const data = stepFiles();
    // Without recorded files or snapshots, such as outside Git, the chat's own edits are all we know.
    return data && (data.files.length > 0 || data.covered || data.compared)
      ? MessageFileChangeScan.fromStepFiles(
          data,
          CHANGED_FILE_DISPLAY_LIMIT,
          state.editorContext.workspacePath
        )
      : undefined;
  });
  // A complete comparison with no files means that nothing changed, not that files are still loading.
  const hasCompleteChanges = createMemo(() => {
    const data = stepFiles();
    // Equal snapshots prove this without local access to them, so `compared` is enough.
    return !!data && !!(data.covered || data.compared) && !data.truncated;
  });
  // Settled history is scanned once; streaming updates resume from its state.
  const history = createSettledHistoryRanges(activeMessages);
  const tail = createMemo(() => activeMessages().slice(history.historyEnd()));
  const directory = createMemo(() => getActiveSession()?.directory);
  const historyRanShell = createMemo(
    () => ranShell(history.frozen()) || ranShell(history.recent())
  );
  // V1 patch parts compare the whole workspace, so they count only where recorded step files would.
  const includeWorkspaceChanges = createMemo(
    () =>
      !!stepScan() ||
      getSessionTreeIds(state.activeSessionId).length > 1 ||
      historyRanShell() ||
      ranShell(tail())
  );
  const scanOptions = createMemo(() => ({
    directory: directory(),
    includeWorkspaceChanges: includeWorkspaceChanges(),
    placements: placements(),
  }));
  const frozenScan = createMemo(() =>
    MessageFileChangeScan.scan(
      history.frozen(),
      CHANGED_FILE_DISPLAY_LIMIT,
      state.editorContext.workspacePath,
      stepScan(),
      scanOptions()
    )
  );
  const historyScan = createMemo(() =>
    MessageFileChangeScan.scan(
      history.recent(),
      CHANGED_FILE_DISPLAY_LIMIT,
      state.editorContext.workspacePath,
      frozenScan(),
      scanOptions()
    )
  );
  const messageFileChanges = createMemo(() =>
    MessageFileChangeScan.scan(
      tail(),
      CHANGED_FILE_DISPLAY_LIMIT,
      state.editorContext.workspacePath,
      historyScan(),
      scanOptions()
    ).finish()
  );

  // The file rows reflect what THIS session's agent changed - the file-changing
  // tool calls and patch parts in its own messages, plus recorded step files when
  // it used subagents or shell commands. Step files can include unrelated edits
  // made while a step ran, so other chats do not use them. The backend session summary
  // (`session.summary.diffs`) can describe workspace-wide git changes - files
  // edited by hand or by a sibling session - that a read-only session never
  // touched, so it is only used to bridge the brief gap before a running
  // session's edits stream in, never for an idle session or once the recorded
  // changes are complete.
  const changes = createMemo(() => {
    const session = getActiveSession();
    resetCacheForSession(state.activeSessionId);

    const summaryDiffs = session?.summary?.diffs;
    const messageChanges = messageFileChanges().changes;

    if (hasCompleteChanges()) {
      cachedChanges = messageChanges;
      return cachedChanges;
    }

    if (summaryDiffs && summaryDiffs.length > 0 && messageChanges.length === 0) {
      if (isActiveSessionWorking()) {
        cachedChanges = getDiffFileChanges(summaryDiffs);
        return cachedChanges;
      }
      cachedChanges = [];
      return cachedChanges;
    }

    if (isActiveSessionWorking() && cachedChanges.length > 0 && messageChanges.length === 0) {
      return cachedChanges;
    }

    cachedChanges = messageChanges;
    return cachedChanges;
  });
  // The header counter tracks the same session-scoped source as the rows.
  // Backend summary counts only stand in while a session is running and its
  // edits have not streamed in yet; otherwise counts come from the session's
  // own messages so unrelated git changes can't inflate them.
  const summaryStats = createMemo(() => {
    const session = getActiveSession();
    resetCacheForSession(state.activeSessionId);
    if (!session) return null;

    const messageResult = messageFileChanges();
    const messageStats =
      messageResult.changes.length === 0
        ? null
        : messageResult.changes.reduce(
            (stats, change) => ({
              files: stats.files + 1,
              additions: stats.additions + (change.additions ?? 0),
              deletions: stats.deletions + (change.deletions ?? 0),
              filesTruncated: messageResult.truncated ? true : undefined,
            }),
            { files: 0, additions: 0, deletions: 0 }
          );
    const summaryDiffs = session.summary?.diffs;
    const working = isActiveSessionWorking() && !hasCompleteChanges();

    if (summaryDiffs && summaryDiffs.length > 0 && messageStats === null && working) {
      const fromDiffs = getDiffSummaryStats(summaryDiffs);
      if (
        fromDiffs &&
        (fromDiffs.files > 0 || fromDiffs.additions > 0 || fromDiffs.deletions > 0)
      ) {
        cachedSummaryStats = fromDiffs;
        return fromDiffs;
      }
    }

    if (working && messageStats === null && cachedSummaryStats) return cachedSummaryStats;

    cachedSummaryStats = messageStats;
    return messageStats;
  });
  const total = () => summaryStats()?.files ?? changes().length;
  const truncated = () => {
    if (messageFileChanges().truncated || stepFiles()?.truncated) return true;
    if (total() > CHANGED_FILE_DISPLAY_LIMIT || changes().length > CHANGED_FILE_DISPLAY_LIMIT) {
      return true;
    }
    if (hasCompleteChanges()) return false;
    const sessionSummary = getActiveSession()?.summary;
    if (sessionSummary?.diffsTruncated) return true;
    return activeMessages().some((message) => {
      const summary = message.info?.summary;
      return !!summary && isObject(summary) && summary.diffsTruncated === true;
    });
  };
  const totalLabel = () => (truncated() ? 'Details omitted' : String(total()));
  const visibleChanges = () =>
    changes()
      .toSorted((a, b) => {
        const countDifference =
          (b.additions ?? 0) + (b.deletions ?? 0) - ((a.additions ?? 0) + (a.deletions ?? 0));
        if (countDifference !== 0) return countDifference;

        const aPath = formatDisplayPath(a.toPath || a.path, state.editorContext.workspacePath);
        const bPath = formatDisplayPath(b.toPath || b.path, state.editorContext.workspacePath);
        return aPath < bPath ? -1 : aPath > bPath ? 1 : 0;
      })
      .slice(0, CHANGED_FILE_DISPLAY_LIMIT);
  const additions = () =>
    summaryStats()?.additions ??
    changes().reduce((sum, change) => sum + (change.additions ?? 0), 0);
  const deletions = () =>
    summaryStats()?.deletions ??
    changes().reduce((sum, change) => sum + (change.deletions ?? 0), 0);
  // Some changes have no line counts, so a total over the others would be wrong.
  const hasUncountedFiles = () =>
    changes().some((change) => change.kindUnknown || change.countsUnknown);
  const hasLineCounts = () =>
    !truncated() && !hasUncountedFiles() && (additions() > 0 || deletions() > 0);
  // The board always starts collapsed; the user opens it on demand.
  const [collapsed, setCollapsed] = createSignal(true);
  const visible = () => showChangedFiles() && (total() > 0 || truncated());
  createEffect(
    () =>
      props.onSummaryChange
        ? {
            notify: props.onSummaryChange,
            summary: visible() ? { files: total(), truncated: truncated() } : null,
          }
        : null,
    (result) => {
      result?.notify(result.summary);
    }
  );
  onCleanup(() => props.onSummaryChange?.(null));

  return (
    <Show when={visible()}>
      <div class="todo-block changed-files-block animate-fade-in">
        <button
          type="button"
          class="todo-block-header"
          onClick={() => setCollapsed(!collapsed())}
          aria-expanded={ariaBoolean(!collapsed())}
        >
          <UiIcon
            source={navArrowDownIcon}
            class={`todo-block-chevron ${collapsed() ? 'collapsed' : ''}`}
            width={11}
            height={11}
          />
          <span class="todo-block-title">Files</span>
          <span class="todo-block-count">{totalLabel()}</span>
          <Show when={hasLineCounts()}>
            <span class="changed-files-lines">
              <span class="diff-lines-added">+{formatEditCount(additions())}</span>{' '}
              <span class="diff-lines-removed">-{formatEditCount(deletions())}</span>
            </span>
          </Show>
        </button>
        <Show when={!collapsed()}>
          <ul class="todo-block-list changed-files-list">
            <For each={visibleChanges()}>{(change) => <ChangedFileItem change={change} />}</For>
          </ul>
        </Show>
      </div>
    </Show>
  );
}

function ChangedFileItem(props: { change: FileChange }) {
  const badge = () => KIND_BADGE[props.change.kind];
  const openPath = () => props.change.toPath || props.change.path;
  const displayPath = () => formatDisplayPath(openPath(), state.editorContext.workspacePath);
  const leaf = () => getLeafPathName(openPath());
  const dir = () => {
    const path = displayPath();
    const name = leaf();
    return path.endsWith(name) ? path.slice(0, path.length - name.length) : '';
  };
  const openFile = () => {
    postMessage({
      type: 'vscode/open',
      payload: {
        path: openPath(),
        kind: 'file',
        view: 'workspace-diff',
        sessionID: state.activeSessionId ? state.activeSessionId : undefined,
        directory: getActiveSession()?.directory,
      },
    });
  };

  const content = (
    <>
      <FileTypeIcon path={openPath()} class="changed-files-file-icon" />
      <span class="changed-files-path">
        <span class="changed-files-dir">{dir()}</span>
        <span class="changed-files-name">{leaf()}</span>
      </span>
      <Show
        when={
          !props.change.countsUnknown &&
          ((props.change.additions ?? 0) > 0 || (props.change.deletions ?? 0) > 0)
        }
      >
        <span class="changed-files-item-lines">
          <Show when={(props.change.additions ?? 0) > 0}>
            <span class="diff-lines-added">+{props.change.additions}</span>
          </Show>
          <Show when={(props.change.deletions ?? 0) > 0}>
            {' '}
            <span class="diff-lines-removed">-{props.change.deletions}</span>
          </Show>
        </span>
      </Show>
      <Show when={!props.change.kindUnknown}>
        <span
          class={`changed-files-badge ${badge().class}`}
          role="img"
          aria-label={badge().title}
          title={badge().title}
        >
          {badge().label}
        </span>
      </Show>
    </>
  );

  return (
    <li class={`todo-block-item changed-files-item kind-${props.change.kind}`}>
      <button
        type="button"
        class="changed-files-row changed-files-row-button"
        onClick={openFile}
        title={`Open current Git diff or file: ${displayPath()}`}
      >
        {content}
      </button>
    </li>
  );
}
