import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  onSettled,
  untrack,
} from 'solid-js';
import { ariaBoolean } from '../../lib/aria';
import type { MessageEntry } from '../../types';
import { openPathWithResult } from '../../lib/bridge';
import { PATH_CHECK_BATCH_SIZE, requestPathChecks } from '../../lib/citation-path-checks';
import { client } from '../../lib/client';
import { isAbsolutePath } from '../../lib/path-display';
import { state } from '../../lib/state';
import {
  getSessionHistoryCursor,
  getSessionMessageWindowStateVersion,
  MESSAGE_HISTORY_WINDOW,
} from '../../lib/message-window';
import { getSessionSearchDocuments, searchSessionDocuments } from './session-search';
import type { SessionSearchDocument } from './session-search';
import {
  filterChatFiles,
  getChatFileEvents,
  getChatFileSessionLinks,
  getChatFiles,
} from './chat-files';
import { createSubagentChatFiles } from './chat-file-subagents';
import { isMessageBehindStagedRevert } from './thread-visibility';
import type { ChatFile, ChatFileEvent, ChatFileStatus } from './chat-files';
import { KIND_BADGE } from '../ChangedFilesList';
import { FileTypeIcon } from '../FileTypeIcon';
import { Tooltip } from '../Tooltip';
import { UiIcon } from '../UiIcon';
import { ChatContentBottomFade } from './MessageListChrome';
import {
  attachmentIcon,
  chatBubbleQuestionIcon,
  editPencilIcon,
  navArrowRightIcon,
  pageIcon,
  searchIcon,
  sparksIcon,
  warningCircleIcon,
  xmarkIcon,
} from '../../lib/ui-icons';

const RESULT_PAGE_SIZE = 200;

type SearchMode = 'messages' | 'prompts' | 'files';

/** Shown when only the path of a change was recorded, such as for files a shell command changed. */
const UNKNOWN_CHANGE_BADGE = {
  label: '?',
  title: 'Changed; how it changed was not recorded',
  class: 'is-unknown',
};

function lineCount(count: number, verb: string) {
  return `${count} ${count === 1 ? 'line' : 'lines'} ${verb}`;
}

/** Counts are shown only when every change of the file recorded them and something changed. */
function getStatusCounts(status: ChatFileStatus | undefined) {
  if (!status || status.additions === undefined || status.deletions === undefined) return null;
  if (status.additions === 0 && status.deletions === 0) return null;
  return { additions: status.additions, deletions: status.deletions };
}

function getStatusLabel(status: ChatFileStatus | undefined) {
  if (!status) return '';
  const badge = status.kind ? KIND_BADGE[status.kind] : UNKNOWN_CHANGE_BADGE;
  const counts = getStatusCounts(status);
  if (!counts) return badge.title;
  return [
    badge.title,
    counts.additions ? lineCount(counts.additions, 'added') : '',
    counts.deletions ? lineCount(counts.deletions, 'removed') : '',
  ]
    .filter(Boolean)
    .join(', ');
}

function getMissingHint(file: ChatFile, reason: 'failed' | 'deleted' | 'gone') {
  if (reason === 'failed') {
    return `Could not open ${file.displayPath}. It may have been moved or deleted.`;
  }
  if (reason === 'gone') {
    return `${file.displayPath} no longer exists. It may have been moved or deleted.`;
  }
  return `Deleted in this chat. ${file.displayPath} may no longer exist.`;
}

/** Splits `text` around the first case-insensitive occurrence of `query`. */
function highlightText(text: string, query: string) {
  const needle = query.replace(/\s+/g, ' ').trim();
  const index = needle ? text.toLowerCase().indexOf(needle.toLowerCase()) : -1;
  if (index < 0) return { before: text, match: '', after: '' };
  return {
    before: text.slice(0, index),
    match: text.slice(index, index + needle.length),
    after: text.slice(index + needle.length),
  };
}

function HighlightedText(props: { text: string; query: string }) {
  const parts = createMemo(() => highlightText(props.text, props.query));
  return (
    <>
      {parts().before}
      <Show when={parts().match}>
        <mark>{parts().match}</mark>
      </Show>
      {parts().after}
    </>
  );
}

export function SessionSearch(props: {
  sessionId: string | null;
  directory?: string;
  messages: readonly MessageEntry[];
  loading: boolean;
  onNavigate: (messageId: string) => Promise<void>;
  onClose: () => void;
}) {
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal('');
  const [searchQuery, setSearchQuery] = createSignal('');
  const [mode, setMode] = createSignal<SearchMode>('messages');
  const allPrompts = () => mode() === 'prompts';
  const chatFiles = () => mode() === 'files';
  const toggleMode = (next: SearchMode) => {
    setMode((value) => (value === next ? 'messages' : next));
    input?.focus({ preventScroll: true });
  };
  const [history, setHistory] = createSignal<SessionSearchDocument[]>([]);
  // File uses read from older pages, keyed by message so loaded messages can replace them.
  const [historyFiles, setHistoryFiles] = createSignal<ReadonlyMap<string, ChatFileEvent[]>>(
    new Map()
  );
  // Subagents launched by older pages, keyed the same way.
  const [historyLinks, setHistoryLinks] = createSignal<ReadonlyMap<string, string[]>>(new Map());
  // Files that the editor could not open, with why, so their rows explain it without moving the list.
  const [missingFiles, setMissingFiles] = createSignal<ReadonlyMap<string, string>>(new Map());
  // Whether listed files are still on disk, by target. Absent means unknown: not checked yet,
  // relative, or the check failed.
  const [fileExists, setFileExists] = createSignal<ReadonlyMap<string, boolean>>(new Map());
  const [announcement, setAnnouncement] = createSignal('');
  // The row whose hint is revealed without hover: keyboard selection or a failed open.
  const [hintFileKey, setHintFileKey] = createSignal<string | null>(null);
  const [openingFileKey, setOpeningFileKey] = createSignal<string | null>(null);
  const [searching, setSearching] = createSignal(false);
  const [error, setError] = createSignal('');
  const [navigationError, setNavigationError] = createSignal('');
  const visibleError = () => navigationError() || error();
  const [activeIndex, setActiveIndex] = createSignal(0);
  const [resultLimit, setResultLimit] = createSignal(RESULT_PAGE_SIZE);
  const listId = createUniqueId();
  let input: HTMLInputElement | undefined;
  let panel: HTMLElement | undefined;
  let resultsContainer: HTMLDivElement | undefined;
  let resultsScrollTop = 0;
  let lastResultPointerPosition: { x: number; y: number } | undefined;
  let previousFocus: HTMLElement | null = null;
  let navigationEpoch = 0;
  let historyCache:
    | { sessionId: string; version: number; directory?: string; cursor?: string }
    | undefined;
  const hasQuery = createMemo(() => searchQuery().trim().length > 0);
  const hasSearch = createMemo(() => hasQuery() || mode() !== 'messages');

  const documents = createMemo(() => {
    if (!open() || !hasSearch() || chatFiles() || !props.sessionId) return [];
    const merged = new Map(history().map((document) => [document.id, document]));
    // Loaded messages own the latest text, including edits and streamed responses.
    for (const message of props.messages) merged.delete(message.info.id);
    for (const document of getSessionSearchDocuments(props.messages, props.sessionId)) {
      merged.set(document.id, document);
    }
    return [...merged.values()].toSorted(
      (left, right) =>
        Number(right.role === 'user') - Number(left.role === 'user') ||
        right.created - left.created ||
        right.id.localeCompare(left.id)
    );
  });
  const results = createMemo(() => {
    const items = allPrompts()
      ? documents().filter((document) => document.role === 'user')
      : documents();
    if (hasQuery()) return searchSessionDocuments(items, searchQuery());
    return items.map((document) => ({
      ...document,
      before: `${document.text.slice(0, 165)}${document.text.length > 165 ? '…' : ''}`,
      match: '',
      after: '',
    }));
  });
  const visibleResults = createMemo(() => results().slice(0, resultLimit()));
  // Subagents the chat launched, from its loaded messages and older pages.
  // The chat's own staged rewind. Loaded messages are already filtered; older pages are not.
  const rootBoundary = () =>
    state.sessions.find((session) => session.id === props.sessionId)?.revert?.messageID;
  const rootLaunches = createMemo(() => {
    const kept = new Set<string>();
    const rewound = new Set<string>();
    const sessionId = props.sessionId;
    if (!open() || !chatFiles() || !sessionId) return { kept, rewound };
    const boundary = rootBoundary();
    const merged = new Map(historyLinks());
    for (const message of props.messages) merged.delete(message.info.id);
    for (const [messageId, ids] of getChatFileSessionLinks(props.messages, sessionId)) {
      merged.set(messageId, ids);
    }
    if (boundary) {
      // Rewound messages stay loaded but hidden; their subagents were rolled back with them.
      const hidden = state.messages.filter(
        (entry) =>
          entry.info.sessionID === sessionId && isMessageBehindStagedRevert(entry.info.id, boundary)
      );
      for (const [messageId, ids] of getChatFileSessionLinks(hidden, sessionId)) {
        merged.set(messageId, ids);
      }
    }
    for (const [messageId, ids] of merged) {
      const target = isMessageBehindStagedRevert(messageId, boundary) ? rewound : kept;
      for (const id of ids) target.add(id);
    }
    return { kept, rewound };
  });
  // Subagents run in their own sessions, so their changes are read only while files are listed.
  const subagents = createSubagentChatFiles({
    enabled: () => open() && chatFiles(),
    rootId: () => props.sessionId,
    directory: () => props.directory,
    rootLinks: () => rootLaunches().kept,
    rootRevertedLinks: () => rootLaunches().rewound,
  });
  const files = createMemo(() => {
    const sessionId = props.sessionId;
    if (!open() || !chatFiles() || !sessionId) return [];
    const boundary = rootBoundary();
    const merged = new Map(historyFiles());
    for (const message of props.messages) merged.delete(message.info.id);
    for (const messageId of merged.keys()) {
      if (isMessageBehindStagedRevert(messageId, boundary)) merged.delete(messageId);
    }
    const events = [...merged.values()].flat();
    events.push(...getChatFileEvents(props.messages, sessionId));
    events.push(...subagents.events());
    return getChatFiles(events, props.directory || state.editorContext.workspacePath);
  });
  const isFileGone = (file: ChatFile) => {
    const exists = fileExists().get(file.target);
    return exists === false || (exists === undefined && file.status?.kind === 'removed');
  };
  // Files that are gone sort last within their group, so files that can still be opened lead.
  const fileResults = createMemo(() =>
    filterChatFiles(files(), searchQuery()).toSorted(
      (left, right) =>
        Number(right.attached) - Number(left.attached) ||
        Number(isFileGone(left)) - Number(isFileGone(right))
    )
  );
  // Listed files are checked on disk right away, so moved or deleted files are marked before
  // anyone tries to open them. Closing the list forgets the results, so reopening checks again.
  let fileChecks = new AbortController();
  let fileCheckScope = '';
  let checkedFileTargets = new Set<string>();
  createEffect(
    () =>
      open() && chatFiles() && props.sessionId
        ? {
            targets: files().map((file) => file.target),
            scope: {
              directory: props.directory || state.editorContext.workspacePath || undefined,
              sessionID: props.sessionId,
            },
          }
        : null,
    (listing) => {
      const scopeKey = listing
        ? JSON.stringify([listing.scope.sessionID, listing.scope.directory])
        : '';
      if (!listing || scopeKey !== fileCheckScope) {
        fileChecks.abort();
        fileChecks = new AbortController();
        fileCheckScope = scopeKey;
        checkedFileTargets = new Set();
        if (untrack(fileExists).size) setFileExists(new Map());
      }
      if (!listing) return;
      // Relative targets have no folder to resolve against, so they stay unknown.
      const targets = [...new Set(listing.targets)].filter(
        (target) => isAbsolutePath(target) && !checkedFileTargets.has(target)
      );
      if (!targets.length) return;
      for (const target of targets) checkedFileTargets.add(target);
      const { signal } = fileChecks;
      void (async () => {
        for (let start = 0; start < targets.length; start += PATH_CHECK_BATCH_SIZE) {
          const batch = targets.slice(start, start + PATH_CHECK_BATCH_SIZE);
          let values: Array<string | null>;
          try {
            values = await requestPathChecks({ ...listing.scope, paths: batch }, signal);
          } catch {
            // Unchecked files keep their recorded state; opening one still reports a failure.
            return;
          }
          if (signal.aborted || values.length !== batch.length) return;
          setFileExists((current) => {
            const next = new Map(current);
            for (const [index, target] of batch.entries()) next.set(target, values[index] !== null);
            return next;
          });
        }
      })();
    }
  );
  const visibleFiles = createMemo(() => fileResults().slice(0, resultLimit()));
  const attachedFileCount = createMemo(() => fileResults().filter((file) => file.attached).length);
  const attachedFiles = createMemo(() => visibleFiles().filter((file) => file.attached));
  const touchedFiles = createMemo(() => visibleFiles().filter((file) => !file.attached));
  const fileGroups = [
    {
      id: 'attached',
      label: 'Attached files',
      icon: attachmentIcon,
      items: attachedFiles,
      count: attachedFileCount,
      offset: () => 0,
    },
    {
      id: 'touched',
      label: 'Touched files',
      icon: editPencilIcon,
      items: touchedFiles,
      count: () => fileResults().length - attachedFileCount(),
      offset: () => attachedFiles().length,
    },
  ] as const;
  const itemCount = () => (chatFiles() ? visibleFiles().length : visibleResults().length);
  const totalCount = () => (chatFiles() ? fileResults().length : results().length);
  const promptCount = createMemo(() => results().filter((result) => result.role === 'user').length);
  const resultSummary = createMemo(() => {
    const count = totalCount();
    const noun = chatFiles() ? 'file' : allPrompts() ? 'prompt' : 'message';
    const qualifier = hasQuery() ? 'matching ' : '';
    if (count > resultLimit()) return `Showing ${resultLimit()} of ${count} ${qualifier}${noun}s`;
    return `${count} ${qualifier}${noun}${count === 1 ? '' : 's'}`;
  });
  const promptResults = createMemo(() =>
    visibleResults().filter((result) => result.role === 'user')
  );
  const responseResults = createMemo(() =>
    visibleResults().filter((result) => result.role === 'assistant')
  );
  const resultGroups = [
    {
      role: 'user',
      label: 'Your prompts',
      icon: chatBubbleQuestionIcon,
      items: promptResults,
      count: promptCount,
      offset: () => 0,
    },
    {
      role: 'assistant',
      label: 'Assistant responses',
      icon: sparksIcon,
      items: responseResults,
      count: () => results().length - promptCount(),
      offset: () => promptResults().length,
    },
  ] as const;
  const selectedIndex = () => Math.min(activeIndex(), Math.max(0, itemCount() - 1));

  const selectResultWithPointer = (event: PointerEvent, index: number) => {
    if (event.pointerType === 'touch') return;
    // Scrolling can retarget events beneath a stationary pointer. Only real movement
    // should replace the keyboard destination.
    if (
      lastResultPointerPosition?.x === event.clientX &&
      lastResultPointerPosition.y === event.clientY
    )
      return;
    lastResultPointerPosition = { x: event.clientX, y: event.clientY };
    // The pointer can hover the icon itself, so a hint revealed for another row steps aside.
    if (index !== selectedIndex()) setHintFileKey(null);
    setActiveIndex(index);
  };

  createEffect(query, (value) => {
    const cleanups: Array<() => void> = [];

    const timer = setTimeout(() => setSearchQuery(value), 120);
    cleanups.push(() => clearTimeout(timer));

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });
  createEffect(
    () => [searchQuery(), mode()] as const,
    () => {
      setActiveIndex(0);
      setHintFileKey(null);
      setResultLimit(RESULT_PAGE_SIZE);
      resultsScrollTop = 0;
      if (resultsContainer) resultsContainer.scrollTop = 0;
    }
  );
  createEffect(
    () => props.sessionId,
    () => {
      setOpen(false);
      setQuery('');
      setSearchQuery('');
      setMode('messages');
      setError('');
      setNavigationError('');
      setMissingFiles(new Map<string, string>());
      setAnnouncement('');
      setHintFileKey(null);
      setOpeningFileKey(null);
      navigationEpoch += 1;
      resultsScrollTop = 0;
      previousFocus = null;
    },
    { defer: true }
  );

  // Searching never prepends transcript rows or changes its pagination cursor.
  createEffect(
    () => ({
      sessionId: props.sessionId,
      version: props.sessionId ? getSessionMessageWindowStateVersion(props.sessionId) : 0,
      directory: props.directory,
      isOpen: open(),
      searchEnabled: hasSearch(),
      loading: props.loading,
    }),
    ({ sessionId, version, directory, isOpen, searchEnabled, loading }) => {
      const cleanups: Array<() => void> = [];

      if (
        historyCache &&
        (historyCache.sessionId !== sessionId ||
          historyCache.version !== version ||
          historyCache.directory !== directory)
      ) {
        historyCache = undefined;
        setHistory([]);
        setHistoryFiles(new Map());
        setHistoryLinks(new Map());
      }
      if (!isOpen || !searchEnabled || !sessionId || loading) {
        setSearching(false);
        if (!searchEnabled || !sessionId) setError('');
        return () => {
          for (const cleanup of cleanups.toReversed()) cleanup();
        };
      }
      const controller = new AbortController();
      cleanups.push(() => controller.abort());
      setError('');
      historyCache ??= {
        sessionId,
        version,
        directory,
        cursor: untrack(() => getSessionHistoryCursor(sessionId)),
      };
      const cache = historyCache;
      if (!cache.cursor) {
        setSearching(false);
        return () => {
          for (const cleanup of cleanups.toReversed()) cleanup();
        };
      }
      setSearching(true);
      // A liveness check for async pagination: it compares against the latest values on purpose.
      const isCurrent = () =>
        !controller.signal.aborted &&
        untrack(
          () =>
            props.sessionId === sessionId &&
            getSessionMessageWindowStateVersion(sessionId) === version
        );
      void (async () => {
        const seen = new Set<string>();
        const collected = new Map(untrack(history).map((document) => [document.id, document]));
        const collectedFiles = new Map(untrack(historyFiles));
        const collectedLinks = new Map(untrack(historyLinks));
        try {
          while (cache.cursor && isCurrent()) {
            if (seen.has(cache.cursor))
              throw new Error('History pagination did not advance. Reopen search to retry.');
            seen.add(cache.cursor);
            const page = await client.session.messages(sessionId, {
              limit: MESSAGE_HISTORY_WINDOW,
              before: cache.cursor,
              directory,
              signal: controller.signal,
            });
            if (!isCurrent()) return;
            for (const document of getSessionSearchDocuments(page, sessionId))
              collected.set(document.id, document);
            setHistory([...collected.values()]);
            for (const message of page) collectedFiles.set(message.info.id, []);
            for (const event of getChatFileEvents(page, sessionId))
              collectedFiles.get(event.messageId)?.push(event);
            setHistoryFiles(new Map(collectedFiles));
            for (const message of page) collectedLinks.delete(message.info.id);
            for (const [messageId, ids] of getChatFileSessionLinks(page, sessionId))
              collectedLinks.set(messageId, ids);
            setHistoryLinks(new Map(collectedLinks));
            cache.cursor = page.nextCursor;
          }
        } catch (cause: unknown) {
          if (isCurrent())
            setError(
              `History search incomplete: ${cause instanceof Error ? cause.message : String(cause)}`
            );
        } finally {
          if (isCurrent()) setSearching(false);
        }
      })();

      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    }
  );

  const show = () => {
    if (!props.sessionId) return;
    setNavigationError('');
    if (!open())
      previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setOpen(true);
    queueMicrotask(() => {
      if (!open()) return;
      if (resultsContainer) resultsContainer.scrollTop = resultsScrollTop;
      input?.focus({ preventScroll: true });
      input?.select();
    });
  };
  const close = (restoreFocus = true) => {
    props.onClose();
    resultsScrollTop = resultsContainer?.scrollTop ?? resultsScrollTop;
    setOpen(false);
    navigationEpoch += 1;
    if (restoreFocus && previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    previousFocus = null;
  };
  const navigate = async (id: string) => {
    close();
    const epoch = ++navigationEpoch;
    setError('');
    setNavigationError('');
    try {
      // Publish the closed panel before a route loader can replace its rows.
      await Promise.resolve();
      if (epoch !== navigationEpoch) return;
      await props.onNavigate(id);
    } catch (cause: unknown) {
      if (epoch === navigationEpoch) {
        show();
        setNavigationError(cause instanceof Error ? cause.message : String(cause));
      }
    }
  };
  const markMissing = (file: ChatFile, hint: string | null) => {
    setMissingFiles((current) => {
      const next = new Map(current);
      if (hint === null) next.delete(file.key);
      else next.set(file.key, hint);
      return next;
    });
  };
  /**
   * The panel stays open until the editor answers, so a file that is gone only gains its row's
   * warning icon instead of closing and reopening the panel.
   */
  const openFile = async (file: ChatFile) => {
    if (openingFileKey()) return;
    const epoch = ++navigationEpoch;
    setError('');
    setNavigationError('');
    setAnnouncement('');
    setOpeningFileKey(file.key);
    let failure: string | null = null;
    try {
      // `exact` opens this file or nothing, never a namesake found by searching. The session and
      // folder route a relative path to this chat's own workspace.
      const status = await openPathWithResult({
        path: file.target,
        kind: 'file',
        line: file.line,
        sessionID: props.sessionId ?? undefined,
        directory: props.directory,
        exact: true,
      });
      if (epoch !== navigationEpoch) return;
      if (status === 'opened') {
        markMissing(file, null);
        close();
        return;
      }
      if (status === 'unavailable') failure = getMissingHint(file, 'failed');
    } catch (cause: unknown) {
      if (epoch !== navigationEpoch) return;
      failure = `Could not open ${file.displayPath}: ${cause instanceof Error ? cause.message : String(cause)}`;
    } finally {
      if (openingFileKey() === file.key) setOpeningFileKey(null);
    }
    if (!failure) return;
    markMissing(file, failure);
    setHintFileKey(file.key);
    setAnnouncement(failure);
  };
  const activate = (index: number) => {
    if (chatFiles()) {
      const file = visibleFiles()[index];
      if (file) void openFile(file);
      return;
    }
    const result = visibleResults()[index];
    if (result) void navigate(result.id);
  };
  onSettled(() => {
    const cleanups: Array<() => void> = [];

    const handleKeydown = (event: KeyboardEvent) => {
      if (
        !event.isComposing &&
        event.key.toLowerCase() === 'f' &&
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        props.sessionId
      ) {
        event.preventDefault();
        event.stopPropagation();
        show();
      } else if (open() && event.key === 'Escape' && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    };
    const handleOutsidePointerDown = (event: PointerEvent) => {
      if (open() && event.target instanceof Node && !panel?.contains(event.target)) close(false);
    };
    window.addEventListener('keydown', handleKeydown, true);
    document.addEventListener('pointerdown', handleOutsidePointerDown);
    cleanups.push(() => {
      window.removeEventListener('keydown', handleKeydown, true);
      document.removeEventListener('pointerdown', handleOutsidePointerDown);
      navigationEpoch += 1;
      fileChecks.abort();
    });

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  return (
    <Show when={open()}>
      <div class="session-search-layer">
        <section
          ref={(element) => {
            panel = element;
          }}
          class="session-search"
          role="search"
          aria-label="Search this session"
        >
          <div class="session-search-heading">
            <span>Search this session</span>
            <div class="session-search-modes">
              <button
                type="button"
                class="session-search-mode-toggle session-search-files-toggle"
                aria-pressed={ariaBoolean(chatFiles())}
                aria-controls={listId}
                title="Browse files attached to or touched in this session"
                onClick={() => toggleMode('files')}
              >
                <UiIcon source={pageIcon} width={14} height={14} />
                Chat files
              </button>
              <button
                type="button"
                class="session-search-mode-toggle session-search-prompts-toggle"
                aria-pressed={ariaBoolean(allPrompts())}
                aria-controls={listId}
                title="Browse all prompts in this session"
                onClick={() => toggleMode('prompts')}
              >
                <UiIcon source={chatBubbleQuestionIcon} width={14} height={14} />
                All prompts
              </button>
            </div>
          </div>
          <div class="session-search-controls">
            <UiIcon source={searchIcon} width={16} height={16} />
            <input
              ref={(element) => {
                input = element;
              }}
              type="text"
              spellcheck={false}
              role="combobox"
              aria-expanded="true"
              aria-autocomplete="list"
              aria-label={
                chatFiles()
                  ? 'Filter chat files'
                  : allPrompts()
                    ? 'Search prompts'
                    : 'Search prompts and responses'
              }
              placeholder={
                chatFiles()
                  ? 'Filter files by name or path'
                  : allPrompts()
                    ? 'Search prompts'
                    : 'Search this session'
              }
              value={query()}
              aria-controls={listId}
              aria-activedescendant={itemCount() ? `${listId}-${selectedIndex()}` : undefined}
              onInput={(event) => setQuery(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.isComposing) return;
                const count = itemCount();
                if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && count) {
                  event.preventDefault();
                  const index =
                    (selectedIndex() + (event.key === 'ArrowDown' ? 1 : -1) + count) % count;
                  setActiveIndex(index);
                  // Keyboard selection reveals the row's hint, the keyboard form of hovering its icon.
                  setHintFileKey(chatFiles() ? (visibleFiles()[index]?.key ?? null) : null);
                  document
                    .getElementById(`${listId}-${index}`)
                    ?.scrollIntoView({ block: 'nearest' });
                } else if (event.key === 'Enter' && count) {
                  event.preventDefault();
                  activate(selectedIndex());
                }
              }}
            />
            <Show when={query().length > 0}>
              <button
                type="button"
                class="session-list-search-clear"
                aria-label="Clear search"
                title="Clear search"
                onClick={() => {
                  setQuery('');
                  setSearchQuery('');
                  setError('');
                  input?.focus({ preventScroll: true });
                }}
              >
                <UiIcon
                  source={xmarkIcon}
                  class="session-list-search-clear-icon"
                  width={10}
                  height={10}
                />
              </button>
            </Show>
          </div>
          <div
            class="session-search-status"
            role="status"
            title={
              chatFiles() && subagents.missing().length ? subagents.missing().join('\n') : undefined
            }
          >
            <Show
              when={hasSearch()}
              fallback="Search this conversation, or browse chat files or all prompts."
            >
              {resultSummary()}
              {searching() || props.loading
                ? hasQuery()
                  ? ' · Searching history…'
                  : ' · Loading history…'
                : ''}
              {chatFiles()
                ? subagents.loading()
                  ? ' · Loading subagent files…'
                  : subagents.missing().length
                    ? ' · Some subagent files could not be loaded'
                    : ''
                : ''}
            </Show>
          </div>
          <Show when={visibleError()}>
            <div class="session-search-error" role="alert">
              {visibleError()}
            </div>
          </Show>
          {/* Failed opens are announced here and shown on their rows, never as a banner. */}
          <div class="session-search-announcement" aria-live="polite">
            {announcement()}
          </div>
          <div
            class="session-search-results"
            ref={(element) => {
              resultsContainer = element;
            }}
            id={listId}
            role="listbox"
            aria-label={
              chatFiles() ? 'Chat files' : allPrompts() ? 'Session prompts' : 'Matching messages'
            }
          >
            <For each={resultGroups}>
              {(group) => (
                <Show when={group.items().length > 0}>
                  <div class="session-search-result-group" role="group" aria-label={group.label}>
                    <div
                      class={['session-search-group', { 'is-prompt-group': group.role === 'user' }]}
                      role="presentation"
                    >
                      <span class="session-search-group-label">
                        <UiIcon source={group.icon} width={14} height={14} />
                        {group.label}
                      </span>
                      <span class="session-search-group-count">{group.count()}</span>
                    </div>
                    <For each={group.items()}>
                      {(result, index) => {
                        const resultIndex = () => group.offset() + index();
                        return (
                          <button
                            id={`${listId}-${resultIndex()}`}
                            type="button"
                            role="option"

                            class={[
                              'session-search-result',
                              {
                                'is-selected': selectedIndex() === resultIndex(),
                                'is-prompt': result.role === 'user',
                              },
                            ]}
                            aria-selected={ariaBoolean(selectedIndex() === resultIndex())}
                            aria-label={`${result.role === 'user' ? 'Prompt' : 'Response'}: ${result.before}${result.match}${result.after}`}
                            onPointerMove={(event) => selectResultWithPointer(event, resultIndex())}
                            onClick={() => {
                              setActiveIndex(resultIndex());
                              void navigate(result.id);
                            }}
                          >
                            <span class="session-search-snippet">
                              {result.before}
                              <Show when={result.match}>
                                <mark>{result.match}</mark>
                              </Show>
                              {result.after}
                            </span>
                            <span class="session-search-open-icon">
                              <UiIcon source={navArrowRightIcon} width={14} height={14} />
                            </span>
                          </button>
                        );
                      }}
                    </For>
                  </div>
                </Show>
              )}
            </For>
            <For each={fileGroups}>
              {(group) => (
                <Show when={group.items().length > 0}>
                  <div class="session-search-result-group" role="group" aria-label={group.label}>
                    <div class="session-search-group" role="presentation">
                      <span class="session-search-group-label">
                        <UiIcon source={group.icon} width={14} height={14} />
                        {group.label}
                      </span>
                      <span class="session-search-group-count">{group.count()}</span>
                    </div>
                    <For each={group.items()}>
                      {(file, index) => {
                        const resultIndex = () => group.offset() + index();
                        const selected = () => selectedIndex() === resultIndex();
                        const failure = () => missingFiles().get(file.key);
                        const exists = () => fileExists().get(file.target);
                        // A file deleted in this chat that exists again is no longer marked.
                        const deleted = () => file.status?.kind === 'removed' && exists() !== true;
                        const gone = () => exists() === false && !deleted();
                        const hint = () =>
                          failure() ??
                          (deleted()
                            ? getMissingHint(file, 'deleted')
                            : gone()
                              ? getMissingHint(file, 'gone')
                              : null);
                        const badge = () =>
                          file.status
                            ? file.status.kind
                              ? KIND_BADGE[file.status.kind]
                              : UNKNOWN_CHANGE_BADGE
                            : null;
                        const counts = () => getStatusCounts(file.status);
                        const revealed = () => selected() && hintFileKey() === file.key;
                        const label = () =>
                          [
                            `File: ${file.displayPath}`,
                            file.outside ? `outside project: ${file.target}` : '',
                            getStatusLabel(file.status),
                          ]
                            .filter(Boolean)
                            .join(', ') + (hint() ? `. ${hint()}` : '');
                        return (
                          <button
                            id={`${listId}-${resultIndex()}`}
                            type="button"
                            role="option"
                            class={[
                              'session-search-result',
                              'session-search-file',
                              {
                                'is-selected': selected(),
                                'is-deleted': deleted(),
                                'is-missing': !!failure() || gone(),
                              },
                            ]}
                            aria-selected={ariaBoolean(selected())}
                            aria-busy={ariaBoolean(openingFileKey() === file.key)}
                            aria-label={label()}
                            onPointerMove={(event) => selectResultWithPointer(event, resultIndex())}
                            // The panel can stay open after a click, so keep keyboard focus in the filter.
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => {
                              setActiveIndex(resultIndex());
                              void openFile(file);
                            }}
                          >
                            {/* The warning takes the file icon's fixed slot, so rows never shift. */}
                            <span class="session-search-file-slot">
                              <Show
                                when={hint()}
                                fallback={
                                  <FileTypeIcon
                                    path={file.target}
                                    class="session-search-file-icon"
                                  />
                                }
                              >
                                {(text) => (
                                  <Tooltip content={text()} open={revealed()} delay={400}>
                                    <span
                                      class="session-search-file-alert"
                                      role="img"
                                      aria-label={
                                        failure()
                                          ? 'Could not open'
                                          : deleted()
                                            ? 'Deleted'
                                            : 'Missing'
                                      }
                                    >
                                      <UiIcon source={warningCircleIcon} width={16} height={16} />
                                    </span>
                                  </Tooltip>
                                )}
                              </Show>
                            </span>
                            <span
                              class="session-search-file-path"
                              title={file.outside ? undefined : file.target}
                            >
                              <span class="session-search-file-name">
                                <HighlightedText text={file.name} query={searchQuery()} />
                              </span>
                              <Show when={file.dir}>
                                <span class="session-search-file-dir">
                                  <HighlightedText text={file.dir} query={searchQuery()} />
                                </span>
                              </Show>
                            </span>
                            <Show when={file.outside}>
                              <Tooltip
                                content={file.target}
                                open={revealed() && !hint()}
                                delay={400}
                              >
                                <span class="session-search-file-chip">Outside project</span>
                              </Tooltip>
                            </Show>
                            <span class="session-search-file-status">
                              <Show when={counts()}>
                                {(value) => (
                                  <span
                                    class="session-search-file-lines"
                                    title={getStatusLabel(file.status)}
                                  >
                                    <Show when={value().additions > 0}>
                                      <span class="diff-lines-added">+{value().additions}</span>
                                    </Show>
                                    <Show when={value().deletions > 0}>
                                      <span class="diff-lines-removed">-{value().deletions}</span>
                                    </Show>
                                  </span>
                                )}
                              </Show>
                              <Show when={badge()}>
                                {(value) => (
                                  <span
                                    class={`changed-files-badge ${value().class}`}
                                    title={value().title}
                                  >
                                    {value().label}
                                  </span>
                                )}
                              </Show>
                            </span>
                          </button>
                        );
                      }}
                    </For>
                  </div>
                </Show>
              )}
            </For>
          </div>
          <Show when={totalCount() > resultLimit()}>
            <button
              class="session-search-more"
              type="button"
              onClick={() => setResultLimit((limit) => limit + RESULT_PAGE_SIZE)}
            >
              Show more results
            </button>
          </Show>
          <div class="session-search-footer" aria-hidden="true">
            <span>
              <kbd>↑</kbd>
              <kbd>↓</kbd> Select
            </span>
            <span>
              <kbd>Enter</kbd> {chatFiles() ? 'Open file' : 'Open message'}
            </span>
            <span>
              <kbd>Esc</kbd> Close
            </span>
          </div>
          <ChatContentBottomFade belowContent />
        </section>
      </div>
    </Show>
  );
}
