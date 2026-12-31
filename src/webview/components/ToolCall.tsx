import {
  createEffect,
  Show,
  For,
  createMemo,
  createRenderEffect,
  createSignal,
  createUniqueId,
  onCleanup,
  onSettled,
  untrack,
} from 'solid-js';
import { type JSX, Portal } from '@solidjs/web';
import { ariaBoolean } from '../lib/aria';

import {
  isAbortedToolError,
  isPermissionRejectedToolError,
  isQuestionSkippedToolError,
} from '../../shared/error-classification';
import { asRecord } from '../../shared/type-utils';
import type { UnknownRecord } from '../../shared/type-utils';
import type { AssistantMessage, QuestionRequest, ToolPart } from '../types';
import { postMessage } from '../lib/bridge';
import { createDeferredPart } from '../lib/deferred-content';
import { getSearchResultCount, parseIntLike } from '../../shared/tool-summary';
import {
  state as appState,
  getMessageLookup,
  getPermissionGroupMembers,
  getSessionTreeIds,
  getSessionTreeRootId,
  isSessionStatusWorking,
  showFileDiffs,
} from '../lib/state';
import { formatDisplayPath, getLeafPathName, normalizePath } from '../lib/path-display';
import { createActiveCommandTitle } from '../lib/active-command-title';
import { useSecondClock } from '../lib/clock';
import { formatCommandDisplay } from '../lib/command-display';
import { formatCost, formatDuration, formatNumber, formatTokenCount } from '../lib/message-metrics';
import {
  getStepFileChanges,
  getToolFileChanges,
  getToolReadPath,
  isSameChangePath,
  isToolFileRead,
} from '../lib/tool-file-change';
import {
  getFileEditTotals,
  sameFileEditTotals,
  type FileEditTotals,
} from '../lib/file-edit-totals';
import {
  notifyInlineDiffMount,
  prepareForMessageBlockRemoval,
  trackInlineDiffLoad,
} from '../lib/message-list-layout';
import type { FileChange } from '../lib/tool-file-change';
import {
  getToolCallExpanded,
  hasObservedTaskWork,
  setToolCallExpanded,
} from '../lib/tool-call-expansion-state';
import type { ToolCallPermissionMatch } from '../lib/tool-call-matching';
import {
  getExplicitTaskSessionId,
  nextTaskLaunchStart,
  resolveTaskSessionId,
} from '../lib/task-session';
import {
  displayUsageTokens,
  followupUsage,
  resolveFollowupUsage,
  type FollowupUsageView,
} from '../lib/followup-usage';
import { observeSubagentCard } from '../lib/subagent-visibility';
import { openBackgroundProcessView } from '../lib/background-process-view';
import { getBackgroundServiceForCall, observeServiceCard } from '../lib/background-services';
import { createLineOverflow } from '../lib/line-overflow';
import {
  getToolKind,
  isApplyPatchTool,
  isStepFilesTool,
  normalizeToolName,
} from '../lib/tool-normalization';
import type { ToolKind } from '../lib/tool-normalization';
import { rememberDirectSessionReturn } from '../lib/session-navigation';
import { selectSession } from '../hooks/useOpenCode';
import { MarkdownRenderer } from './MarkdownRenderer';
import { createQuestionTitle } from './AdaptiveQuestionTitle';
import { QuestionPrompt } from './QuestionPrompt';
import { PermissionPrompt } from './PermissionPrompt';
import { DiffView } from './DiffView';
import type { DiffViewFile } from './DiffView';
import { ClampedToolText } from './ClampedToolText';
import { CopyIconButton } from './CopyIconButton';
import { terminalText, TerminalSnapshots } from '../lib/terminal-text';
import { OpenTextIconButton } from './OpenTextIconButton';
import { FileTypeIcon } from './FileTypeIcon';
import { FolderTypeIcon, hasRecognizedFolderType } from './FolderTypeIcon';
import { isBoolean, isNumber, isString } from '../lib/runtime-values';
import {
  bookIcon,
  cableTagIcon,
  checkCircleIcon,
  codeIcon,
  editPencilIcon,
  eyeIcon,
  flashIcon,
  helpCircleIcon,
  hourglassIcon,
  languageIcon,
  longArrowDownRightIcon,
  navArrowRightIcon,
  searchIcon,
  taskListIcon,
  terminalIcon,
  toolsIcon,
  triangleIcon,
} from '../lib/ui-icons';
import { createAltKeyTracker } from './alt-key-tracker';
import { UiIcon } from './UiIcon';
import { getAgentIcon } from '../lib/agent-icons';
import { ChildTaskControls } from './chat/ChildTaskControls';

export { resetToolCallExpansionState } from '../lib/tool-call-expansion-state';

const isPathKey = (key: string) => key === 'file_path' || key === 'path';
const MIN_VISIBLE_TOOL_DURATION_MS = 1000;
const DEFAULT_TASK_AGENT = 'general';
const { pressed: taskActivityAltPressed, retain: retainTaskActivityAltListener } =
  createAltKeyTracker();

export function getToolCallExpansionKey(part: ToolPart) {
  return `${part.sessionID}\u0000${part.messageID}\u0000${part.callID}`;
}

function ToolCallIcon(props: {
  toolName?: string;
  kind?: ToolKind | 'changes';
  statusClass?: string;
  statusLabel?: string;
  waiting?: boolean;
  class?: string;
  size?: number;
}) {
  const kind = () => props.kind || getToolKind(props.toolName || '');
  const classes = () =>
    ['tool-call-icon', `tool-call-icon-${kind()}`, props.statusClass, props.class]
      .filter(Boolean)
      .join(' ');
  const isWaiting = () => !!props.waiting;
  const isRunningTask = () =>
    kind() === 'task' && props.statusClass === 'tool-status-running' && !isWaiting();
  const iconSize = () => props.size ?? (isWaiting() || kind() === 'task' ? 16 : 12);
  const source = () => {
    if (isWaiting()) return hourglassIcon;
    if (!props.kind && isCodeModeTool(props.toolName || '')) return codeIcon;
    switch (kind()) {
      case 'terminal':
        return terminalIcon;
      case 'search':
        return searchIcon;
      case 'read':
        return eyeIcon;
      case 'edit':
        return editPencilIcon;
      case 'changes':
        return triangleIcon;
      case 'task':
        return props.statusClass === 'tool-status-completed' ? checkCircleIcon : cableTagIcon;
      case 'todo':
        return taskListIcon;
      case 'web':
        return languageIcon;
      case 'question':
        return helpCircleIcon;
      case 'skill':
        return bookIcon;
      case 'tools':
        return props.toolName === 'automatic_action' ? flashIcon : toolsIcon;
    }
  };

  return (
    <Show
      when={isRunningTask()}
      fallback={
        <UiIcon
          source={source()}
          class={`${classes()}${isWaiting() ? ' tool-call-wait-icon' : ''}`}
          width={iconSize()}
          height={iconSize()}
          role={props.statusLabel ? 'status' : undefined}
          aria-label={props.statusLabel}
          aria-live={props.statusLabel ? 'polite' : undefined}
          aria-atomic={props.statusLabel ? 'true' : undefined}
          aria-hidden={ariaBoolean(props.statusLabel ? undefined : 'true')}
          title={props.statusLabel}
        />
      }
    >
      <span
        class={`${classes()} tool-call-spinner`}
        role={props.statusLabel ? 'status' : undefined}
        aria-label={props.statusLabel}
        aria-live={props.statusLabel ? 'polite' : undefined}
        aria-atomic={props.statusLabel ? 'true' : undefined}
        aria-hidden={ariaBoolean(props.statusLabel ? undefined : 'true')}
        title={props.statusLabel}
      />
    </Show>
  );
}

function isQuestionToolName(toolName: string) {
  return getToolKind(toolName) === 'question';
}

type QuestionSummaryItem = {
  header: string;
  question: string;
  answers: string[];
};

function getQuestionSummaryItems(state: ToolPart['state']): QuestionSummaryItem[] {
  if (state.status !== 'completed' && !isQuestionSkippedToolError(state)) return [];

  const questions = Array.isArray(state.input.questions) ? state.input.questions : [];
  const answers =
    state.status === 'completed' && Array.isArray(state.metadata.answers)
      ? state.metadata.answers
      : [];

  return questions.flatMap((value, index) => {
    const input = asRecord(value);
    const question = input?.question;
    const header = input?.header;
    if (!isString(question) || !question.trim()) return [];

    const answer = answers[index];
    return [
      {
        header: isString(header) ? header.trim() : '',
        question: question.trim(),
        answers: Array.isArray(answer)
          ? answer.flatMap((item) => (isString(item) && item.trim() ? [item.trim()] : []))
          : [],
      },
    ];
  });
}

function getSearchPattern(input: UnknownRecord) {
  for (const key of ['pattern', 'query']) {
    const value = input[key];
    if (isString(value) && value.trim()) return value.trim();
  }
  return null;
}

function getStateTitle(state: ToolPart['state']) {
  if (state.status !== 'running' && state.status !== 'completed') return '';
  return state.title?.trim() || '';
}

function hasVisibleInputValue<T>(value: T) {
  if (value === undefined || value === null) return false;
  if (isString(value)) return value.trim().length > 0;
  return true;
}

function normalizedComparableText<T>(value: T) {
  return isString(value) ? value.trim().toLowerCase() : '';
}

/**
 * Whitespace-only output is empty output. A command that "succeeds silently"
 * usually returns a bare newline, which is truthy - treating it as content
 * renders an empty box where the "(no output)" note belongs.
 */
function isBlank(value: string) {
  return value.trim().length === 0;
}

function getRunningToolOutput(state: ToolPart['state']) {
  if (state.status !== 'running') return '';
  const metadata = state.metadata;
  const content = metadata?.content;

  if (isString(content)) return content;
  if (Array.isArray(content)) {
    const text = content
      .flatMap((item) => {
        const value = asRecord(item);
        if (!value) return [];
        return value.type === 'text' && isString(value.text) ? [value.text] : [];
      })
      .join('\n');
    if (text) return text;
  }

  for (const key of ['output', 'progress']) {
    const value = metadata?.[key];
    if (isString(value)) return value;
  }
  return '';
}

type CodeModeToolCall = {
  tool: string;
  status: 'running' | 'completed' | 'error' | 'interrupted';
  input: UnknownRecord;
};

/** Calls past this are summarized; the full list opens in an editor tab. */
const CODE_MODE_VISIBLE_CALLS = 12;
/** Results larger than this stay as raw text rather than being parsed and re-indented. */
const CODE_MODE_JSON_RESULT_MAX_CHARS = 256 * 1024;

function isCodeModeTool(toolName: string) {
  return normalizeToolName(toolName) === 'execute';
}

/** A Code Mode run is an `execute` call whose input is a script. */
function isCodeModeRun(toolName: string, state: ToolPart['state']) {
  return isCodeModeTool(toolName) && isString(asRecord(state.input)?.code);
}

function getCodeModeToolCalls(toolName: string, state: ToolPart['state']): CodeModeToolCall[] {
  if (!isCodeModeTool(toolName) || state.status === 'pending') return [];
  const calls = state.metadata?.toolCalls;
  if (!Array.isArray(calls)) return [];
  return calls.flatMap((value) => {
    const call = asRecord(value);
    if (
      !isString(call?.tool) ||
      !call.tool.trim() ||
      (call.status !== 'running' &&
        call.status !== 'completed' &&
        call.status !== 'error' &&
        call.status !== 'interrupted')
    )
      return [];
    return [{ tool: call.tool, status: call.status, input: asRecord(call.input) ?? {} }];
  });
}

function isCodeModeFailure(toolName: string, state: ToolPart['state']): boolean {
  return isCodeModeTool(toolName) && state.status === 'completed' && state.metadata.error === true;
}

/** Names each distinct nested tool once, in first-call order. */
function formatCodeModeTitle(state: ToolPart['state']) {
  const names = [...new Set(getCodeModeToolCalls('execute', state).map((call) => call.tool))];
  return names.length ? `Code Mode: ${names.join(', ')}` : 'Code Mode';
}

function formatCodeModeCallValue<T>(value: T): string {
  if (isString(value)) return value.replace(/\s+/g, ' ').trim();
  if (isNumber(value) || isBoolean(value) || value === null) return String(value);
  return JSON.stringify(value) ?? '';
}

/** One line per call, like a function signature: `node: vm, id: job-1`. */
function formatCodeModeCallArgs(input: UnknownRecord): string {
  return getVisibleInputEntries(input)
    .map(([key, value]) => `${key}: ${formatCodeModeCallValue(value)}`)
    .join(', ');
}

/** Re-indents a JSON object or array result so it reads as data, not one wrapped line. */
export function formatCodeModeResult(output: string) {
  const trimmed = output.trim();
  if (
    trimmed.length > CODE_MODE_JSON_RESULT_MAX_CHARS ||
    !/^[[{]/.test(trimmed) ||
    !/[\]}]$/.test(trimmed)
  )
    return { value: output };
  try {
    return { value: JSON.stringify(JSON.parse(trimmed), null, 2), language: 'json' as const };
  } catch {
    // Not JSON after all, e.g. a truncated payload: show it as written.
    return { value: output };
  }
}

export function getVisibleInputEntries(input: UnknownRecord) {
  return Object.entries(input).filter(([, value]) => hasVisibleInputValue(value));
}

export function formatToolTitle(toolName: string, state: ToolPart['state']) {
  const input = asRecord(state.input) ?? {};
  const title = getStateTitle(state);
  const normalizedToolName = normalizeToolName(toolName);

  if (normalizedToolName === 'question' && (!title || normalizeToolName(title) === 'question')) {
    return 'Question';
  }

  if (toolName === 'automatic_action') {
    const label = title || (isString(input.description) ? input.description : 'Automatic action');
    return isString(input.command) && input.command.trim() ? `${label}: ${input.command}` : label;
  }

  if (
    isApplyPatchTool(normalizedToolName) &&
    (state.status === 'pending' || state.status === 'running')
  ) {
    return 'Editing';
  }

  if (getToolKind(normalizedToolName) === 'search') {
    const pattern = getSearchPattern(input);
    if (pattern) return `Search: ${pattern}`;
    return title || 'Search';
  }

  if (normalizedToolName === 'task') {
    const description = input.description;
    if (isString(description) && description.trim()) return description.trim();
  }

  if (normalizedToolName === 'skill') {
    for (const key of ['id', 'name']) {
      const name = input[key];
      if (isString(name) && name.trim()) return `Skill: ${name.trim()}`;
    }
  }

  if (normalizedToolName === 'webfetch') {
    const url = input.url;
    if (isString(url) && url.trim()) return url.trim();
  }

  if (isCodeModeRun(toolName, state)) {
    return title && !isCodeModeTool(title) ? title : formatCodeModeTitle(state);
  }

  // Running calls can carry the tool name as a placeholder title before output arrives.
  if (normalizedToolName === 'bash' && (!title || normalizeToolName(title) === 'bash')) {
    const command = input.command;
    if (isString(command) && command.trim()) return command.trim();
  }

  return title || toolName;
}

function formatVisibleToolDuration(ms: number | null | undefined) {
  if (ms === null || ms === undefined || ms < MIN_VISIBLE_TOOL_DURATION_MS) return null;
  return formatDuration(ms) || null;
}

function extractTaggedOutput(output: string, tagName: string): string | null {
  const match = output.match(new RegExp(`<${tagName}>\\s*([\\s\\S]*?)\\s*<\\/${tagName}>`, 'i'));
  if (!match) return null;
  const [, content = ''] = match;
  return content.trim();
}

function extractReadRange(
  input: UnknownRecord,
  metadata: UnknownRecord | undefined
): { start: number; end: number } | null {
  const source = { ...metadata, ...input };
  let start: number | null = null;
  let end: number | null = null;

  for (const key of [
    'start_line',
    'startLine',
    'line_start',
    'lineStart',
    'from_line',
    'fromLine',
  ]) {
    const value = parseIntLike(source[key]);
    if (value !== null) {
      start = value;
      break;
    }
  }

  if (start === null) {
    const offset = parseIntLike(source.offset);
    if (offset !== null) start = offset + 1;
  }

  for (const key of ['end_line', 'endLine', 'line_end', 'lineEnd', 'to_line', 'toLine']) {
    const value = parseIntLike(source[key]);
    if (value !== null) {
      end = value;
      break;
    }
  }

  const limit = parseIntLike(source.limit);
  if (start !== null && end === null && limit !== null) end = start + limit - 1;
  if (start === null && end === null && limit !== null) return { start: 1, end: limit };
  if (start === null || end === null) return null;
  if (start <= 0 || end < start) return null;
  return { start, end };
}

function isDirectoryOutput(toolState: ToolPart['state']): boolean {
  if (toolState.status !== 'completed') return false;
  const output = toolState.output || '';
  return /<type>\s*directory\s*<\/type>/i.test(output) || /<entries>/i.test(output);
}

function openFileChangePath(path: string) {
  return (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
    postMessage({
      type: 'vscode/open',
      payload: { path, kind: 'file', view: 'diff' },
    });
  };
}

function formatFileChangeDisplayName(path: string | undefined) {
  return path ? formatDisplayPath(path, appState.editorContext.workspacePath) : '';
}

function openGenericToolFile(path: string) {
  postMessage({ type: 'vscode/open', payload: { path, kind: 'file' } });
}

export function ToolCall(props: {
  part: ToolPart;
  questionRequest?: QuestionRequest | null;
  permissionMatch?: ToolCallPermissionMatch | null;
  renderPermissionPrompt?: boolean;
  lightweight?: boolean;
  compactFileChanges?: boolean;
  diffPreviewStateKey?: string;
}) {
  const expansionKey = () => getToolCallExpansionKey(props.part);
  const [expanded, setExpanded] = createSignal(untrack(() => getToolCallExpanded(expansionKey())));
  const detail = createDeferredPart(
    () => props.part,
    () =>
      expanded() ||
      (!props.compactFileChanges &&
        showFileDiffs() &&
        getToolFileChanges(props.part.tool, props.part.state).length > 0) ||
      // Recorded step files have no counts until their snapshots are compared.
      (isStepFilesTool(props.part.tool) &&
        getToolFileChanges(props.part.tool, props.part.state).length > 0),
    () => props.lightweight
  );
  // Overscan rows keep their diff geometry. Dropping details outside the core collapses
  // their height, which can move them back into the core and repeatedly reload the diff.
  createRenderEffect(
    () => ({
      loading:
        !props.compactFileChanges &&
        showFileDiffs() &&
        getToolFileChanges(props.part.tool, props.part.state).length > 0 &&
        detail.loading(),
      sessionID: props.part.sessionID,
      messageID: props.part.messageID,
    }),
    ({ loading, sessionID, messageID }) => {
      if (loading) return trackInlineDiffLoad(sessionID, messageID);
      return undefined;
    }
  );
  const tool = detail.part;
  const state = () => tool().state;
  const toolSessionRootId = createMemo(
    () => getSessionTreeRootId(tool().sessionID) || tool().sessionID
  );
  const fallbackQuestionRequest = createMemo(() => {
    const currentTool = tool();
    const sessionRootId = toolSessionRootId();
    return appState.questions.find(
      (request) =>
        (getSessionTreeRootId(request.sessionID) || request.sessionID) === sessionRootId &&
        request.tool?.messageID === currentTool.messageID &&
        request.tool?.callID === currentTool.callID
    );
  });
  const fallbackPermissionMatch = createMemo<ToolCallPermissionMatch | null>(() => {
    const currentTool = tool();
    const sessionRootId = toolSessionRootId();
    const permissions = appState.permissions
      .filter(
        (permission) =>
          (getSessionTreeRootId(permission.sessionID) || permission.sessionID) === sessionRootId
      )
      .toSorted((left, right) => left.time.created - right.time.created);
    const activePermission = permissions[0];
    if (!activePermission) return null;

    for (const permission of permissions) {
      const members = getPermissionGroupMembers(permission);
      for (const [index, member] of members.entries()) {
        if ((getSessionTreeRootId(member.sessionID) || member.sessionID) !== sessionRootId)
          continue;
        if (member.messageID !== currentTool.messageID || member.callID !== currentTool.callID) {
          continue;
        }
        return {
          permission,
          isActive: permission.id === activePermission.id,
          isPrimaryOwner: index === 0,
          queuePosition: 1,
          queueTotal: permissions.length,
        };
      }
    }

    return null;
  });
  const questionRequest = createMemo(() =>
    props.questionRequest !== undefined
      ? props.questionRequest
      : (fallbackQuestionRequest() ?? null)
  );
  const permissionMatch = createMemo(() =>
    props.permissionMatch !== undefined ? props.permissionMatch : fallbackPermissionMatch()
  );
  const permissionRequest = createMemo(() => permissionMatch()?.permission ?? null);
  const isActivePermission = createMemo(() => permissionMatch()?.isActive ?? false);
  const isPrimaryPermissionOwner = createMemo(() => permissionMatch()?.isPrimaryOwner ?? false);
  const isWaitingForPermission = createMemo(() => !!permissionRequest());

  const filePath = () => {
    return getToolReadPath(tool().tool, state());
  };

  const fileChangePreview = createMemo<{ key: string; changes: FileChange[] }>((previous) => {
    // A deduplicated edit stack passes the run's preview key while it displays each newer
    // same-file edit, so that edit keeps the painted preview until its own details arrive.
    const key = props.diffPreviewStateKey ?? expansionKey();
    const changes = getToolFileChanges(tool().tool, state());
    const previewEnabled = !props.compactFileChanges && showFileDiffs();
    // A deferred completion can contain the first few lines of a patch, with
    // workspace-relative paths instead of the running call's absolute paths.
    // Keep the painted body until the full response arrives, not the shorter excerpt.
    const retained =
      previewEnabled && detail.loading() && previous?.key === key ? previous.changes : [];
    return {
      key: previewEnabled ? key : '',
      changes: changes.map((change) => {
        if (!retained.length || change.isSummary || change.previewStatus !== undefined)
          return change;
        const hasBody =
          change.patch !== undefined || change.before !== undefined || change.after !== undefined;
        if (hasBody && state().status !== 'completed') return change;
        const prior = retained.find(
          (item) =>
            isSameChangePath(item.path, change.path) &&
            item.fromPath === change.fromPath &&
            item.toPath === change.toPath &&
            // A write is only known to be a creation once the result arrives.
            (item.kind === change.kind ||
              (item.written &&
                change.written?.existed === false &&
                item.dedupeKey === change.dedupeKey)) &&
            (item.patch !== undefined ||
              item.before !== undefined ||
              item.after !== undefined ||
              (!hasBody && item.previewStatus !== undefined))
        );
        return prior
          ? {
              ...change,
              patch: prior.patch,
              patchFormat: prior.patchFormat,
              before: prior.before,
              after: prior.after,
              previewStatus: prior.previewStatus,
              previewMessage: prior.previewMessage,
            }
          : change;
      }),
    };
  });
  const fileChanges = () => fileChangePreview().changes;
  // Per-ID lookup behind structural equality: other cards' totals never notify this one.
  const fileEditTotals = createMemo(() => getFileEditTotals(tool().id), {
    equals: sameFileEditTotals,
  });
  const isReadTool = () => isToolFileRead(tool().tool);

  const statusClass = () => {
    if (isWaitingForPermission()) return 'tool-status-pending';
    switch (state().status) {
      case 'pending':
        return isApplyPatchTool(tool().tool) ? 'tool-status-running' : 'tool-status-pending';
      case 'running':
        return 'tool-status-running';
      case 'completed':
        return isCodeModeFailure(tool().tool, state())
          ? 'tool-status-error'
          : 'tool-status-completed';
      case 'error':
        return isAbortedToolError(state()) ? 'tool-status-aborted' : 'tool-status-error';
    }
  };

  const terminal = () =>
    getToolKind(tool().tool) === 'terminal' || tool().tool === 'automatic_action';
  const title = createMemo(() => {
    const value = formatToolTitle(tool().tool, state());
    return terminal() ? terminalText(value) : value;
  });

  const inputEntries = createMemo(
    () => {
      const input = asRecord(state().input) ?? {};
      const normalizedTitle = normalizedComparableText(title());
      return getVisibleInputEntries(input).filter(([key, value]) => {
        if (key !== 'description') return true;
        return normalizedComparableText(value) !== normalizedTitle;
      });
    },
    {
      // A progress update creates fresh entry tuples. Remounting an unchanged
      // code block briefly collapses the expanded card and clamps the viewport.
      equals: (a, b) =>
        a.length === b.length &&
        a.every(([key, value], index) => key === b[index]![0] && value === b[index]![1]),
    }
  );

  const questionSummaryItems = createMemo(() =>
    isQuestionToolName(tool().tool) ? getQuestionSummaryItems(state()) : []
  );
  const questionSkipped = createMemo(
    () => isQuestionToolName(tool().tool) && isQuestionSkippedToolError(state())
  );

  // The full text. Detail views clamp what they render and open the rest in an
  // editor tab, which replaced the old head/tail excerpt - that excerpt could
  // cut a closing tag out of the middle of the output.
  const fullOutput = createMemo(() => {
    const current = state();
    if (current.status !== 'completed') return '';
    return terminal() && expanded() ? terminalText(current.output || '') : current.output || '';
  });
  let snapshots: TerminalSnapshots | undefined;
  const runningOutput = createMemo(() => {
    const output = getRunningToolOutput(state());
    if (!terminal() || !expanded() || !output) {
      snapshots = undefined;
      return output;
    }
    snapshots ??= new TerminalSnapshots();
    return snapshots.update(output);
  });

  createEffect(expansionKey, (key) => {
    setExpanded(getToolCallExpanded(key));
  });

  const toggleExpand = () => {
    const next = !expanded();
    setToolCallExpanded(expansionKey(), next);
    setExpanded(next);
  };

  const shouldHideToolCard = () => {
    if (!isQuestionToolName(tool().tool)) return false;
    if (questionRequest()) return true;
    if (appState.messagesLoading || (state().status !== 'pending' && state().status !== 'running'))
      return false;

    // Standalone surveys can arrive without a tool link. They replace waiting
    // question cards in their own session, not answered questions in history.
    return appState.questions.some(
      (request) => request.sessionID === tool().sessionID && !request.tool
    );
  };
  const showPermission = () => {
    const permission = permissionRequest();
    if (
      questionRequest() ||
      !permission ||
      props.renderPermissionPrompt === false ||
      !isActivePermission() ||
      !isPrimaryPermissionOwner()
    ) {
      return null;
    }
    return permission;
  };

  const stepFiles = createMemo(() => getStepFileChanges(tool().tool, state()));
  const toolContentKind = createMemo(() => {
    if (stepFiles()) return 'step-files';
    if (questionSkipped()) return 'skipped-question';
    if (questionSummaryItems().length > 0) return 'question';
    if (fileChanges().length > 0) return 'file-change';
    return isReadTool() ? 'read' : 'generic';
  });
  const toolContent = () => {
    const kind = toolContentKind();
    if (kind === 'question' || kind === 'skipped-question') {
      const skipped = kind === 'skipped-question';
      return (
        <QuestionToolSummary
          title={title()}
          items={questionSummaryItems()}
          sessionID={tool().sessionID}
          lightweight={props.lightweight}
          skipped={skipped}
        />
      );
    }

    if (kind === 'step-files') {
      return (
        <>
          <Show when={fileChanges().length > 0}>
            <FileChangeCard
              messageID={props.part.messageID}
              toolState={state()}
              changes={fileChanges()}
              animatePending={false}
              waitingForPermission={false}
              previewStateKey={props.diffPreviewStateKey ?? expansionKey()}
              expanded={false}
              toggleExpand={toggleExpand}
              compact={!!props.compactFileChanges}
            />
          </Show>
          <Show when={(stepFiles()?.otherCount ?? 0) > 0}>
            <StepOtherFiles
              messageID={props.part.messageID}
              toolState={state()}
              changes={stepFiles()!.others}
              count={stepFiles()!.otherCount}
              expanded={expanded()}
              toggleExpand={toggleExpand}
              compact={!!props.compactFileChanges}
              previewStateKey={`${props.diffPreviewStateKey ?? expansionKey()}:other`}
              loading={detail.loading()}
              error={detail.error()}
              retry={detail.retry}
            />
          </Show>
        </>
      );
    }

    if (kind === 'file-change') {
      return (
        <FileChangeCard
          messageID={props.part.messageID}
          toolState={state()}
          changes={fileChanges()}
          totals={fileEditTotals()}
          animatePending={isApplyPatchTool(tool().tool)}
          waitingForPermission={isWaitingForPermission()}
          previewStateKey={props.diffPreviewStateKey ?? expansionKey()}
          expanded={expanded()}
          toggleExpand={toggleExpand}
          compact={!!props.compactFileChanges}
        />
      );
    }

    if (kind === 'read') {
      return (
        <ReadToolCard
          toolState={state()}
          filePath={filePath()}
          sessionID={tool().sessionID}
          waitingForPermission={isWaitingForPermission()}
        />
      );
    }

    return (
      <GenericToolCall
        tool={tool()}
        state={state()}
        statusClass={statusClass()}
        title={title()}
        expanded={expanded()}
        toggleExpand={toggleExpand}
        inputEntries={inputEntries()}
        fullOutput={fullOutput()}
        runningOutput={runningOutput()}
        terminal={terminal()}
        waitingForPermission={isWaitingForPermission()}
        lightweight={props.lightweight && !expanded()}
        detailLoading={detail.loading()}
        detailError={detail.error()}
        retryDetails={detail.retry}
      />
    );
  };

  return (
    <>
      <Show when={!shouldHideToolCard()}>{toolContent()}</Show>
      <Show when={questionRequest()}>{(question) => <QuestionPrompt request={question()} />}</Show>
      <Show when={showPermission()}>
        {(permission) => (
          <PermissionPrompt
            permission={permission()}
            queuePosition={permissionMatch()?.queuePosition}
            queueTotal={permissionMatch()?.queueTotal}
          />
        )}
      </Show>
    </>
  );
}

/** Changes recorded during a shell step that its commands do not name. */
function StepOtherFiles(props: {
  messageID: string;
  toolState: ToolPart['state'];
  changes: FileChange[];
  count: number;
  expanded: boolean;
  toggleExpand: () => void;
  compact: boolean;
  previewStateKey: string;
  loading: boolean;
  error: string;
  retry: () => void;
}) {
  const bodyId = createUniqueId();
  const title = () =>
    `${props.count} other ${props.count === 1 ? 'file' : 'files'} changed during this step`;
  const unlisted = () => props.count - props.changes.length;
  return (
    <div class="chat-tool-invocation-part step-other-files">
      <div class="tool-invocation-header-shell">
        <button
          type="button"
          class="tool-invocation-header"
          onClick={props.toggleExpand}
          aria-expanded={ariaBoolean(props.expanded)}
          aria-controls={bodyId}
          title="OpenCode recorded these changes while the step ran. Its commands do not name them, so another chat, a script, or you may have made them."
        >
          <ToolCallIcon kind="changes" statusClass="tool-status-completed" />
          <span class="tool-invocation-title">{title()}</span>
          <UiIcon
            source={navArrowRightIcon}
            class={`tool-invocation-chevron ${props.expanded ? 'expanded' : ''}`}
          />
        </button>
      </div>
      <Show when={props.expanded}>
        <div
          id={bodyId}
          class="tool-invocation-detail step-other-files-detail animate-fade-in"
          aria-busy={ariaBoolean(props.loading)}
        >
          <Show when={props.loading}>
            <span role="status">Loading changed files…</span>
          </Show>
          <Show when={props.error}>
            <div role="alert">
              {props.error}{' '}
              <button type="button" onClick={props.retry}>
                Retry
              </button>
            </div>
          </Show>
          <Show when={!props.loading && props.changes.length > 0}>
            <FileChangeCard
              messageID={props.messageID}
              toolState={props.toolState}
              changes={props.changes}
              animatePending={false}
              waitingForPermission={false}
              previewStateKey={props.previewStateKey}
              expanded={false}
              toggleExpand={() => {}}
              compact={props.compact}
            />
          </Show>
          <Show when={!props.loading && unlisted() > 0}>
            <div class="step-other-files-unlisted">
              {unlisted()} more {unlisted() === 1 ? 'file is' : 'files are'} not listed.
            </div>
          </Show>
        </div>
      </Show>
    </div>
  );
}

function QuestionToolSummary(props: {
  title: string;
  items: QuestionSummaryItem[];
  sessionID: string;
  lightweight?: boolean;
  skipped: boolean;
}) {
  const { Title, promoted } = createQuestionTitle(() =>
    !props.skipped && props.items.length === 1 ? props.items[0]?.header : undefined
  );
  const fallback = () => {
    const plural = props.items.length > 1;
    if (props.skipped) return plural ? 'Questions skipped' : 'Question skipped';
    if (!props.items.some((item) => item.header) && props.title !== 'Question') return props.title;
    return plural ? 'Questions' : 'Question';
  };
  return (
    <div
      class={`chat-tool-invocation-part question-summary-card${props.skipped ? ' is-skipped' : ''}`}
    >
      <div class="question-summary-header">
        <ToolCallIcon
          kind="question"
          statusClass={props.skipped ? 'tool-status-aborted' : 'tool-status-completed'}
          class="question-summary-icon"
          size={16}
        />
        <Title class="question-summary-title" fallback={fallback()} />
      </div>
      <div class="question-summary-list">
        <For each={props.items}>
          {(item) => (
            <div class="question-summary-item">
              <Show when={!promoted() && item.header}>
                <div class="question-summary-label">{item.header}</div>
              </Show>
              <div class="question-summary-question">
                <MarkdownRenderer
                  content={item.question}
                  sessionID={props.sessionID}
                  lightweight={props.lightweight}
                  cacheByContent
                  escapeHtml
                />
              </div>
              <span
                class={`question-summary-answer ${props.skipped ? 'is-skipped' : item.answers.length === 0 ? 'is-unanswered' : ''}`}
              >
                <Show
                  when={!props.skipped && item.answers.length > 0}
                  fallback={props.skipped ? 'Skipped' : 'Unanswered'}
                >
                  <UiIcon
                    source={longArrowDownRightIcon}
                    class="question-summary-reply-icon"
                    width={18}
                    height={18}
                  />
                  {item.answers.join(', ')}
                </Show>
              </span>
            </div>
          )}
        </For>
      </div>
    </div>
  );
}

function ReadToolCard(props: {
  toolState: ToolPart['state'];
  filePath: string | null;
  sessionID: string;
  waitingForPermission: boolean;
}) {
  const s = () => props.toolState;
  const isError = () => s().status === 'error';
  const isAborted = () => isAbortedToolError(s());
  const isPermissionRejected = () => isPermissionRejectedToolError(s());
  const statusClass = () => {
    if (props.waitingForPermission) return 'tool-status-pending';
    switch (s().status) {
      case 'pending':
        return 'tool-status-pending';
      case 'running':
        return 'tool-status-running';
      case 'completed':
        return 'tool-status-completed';
      case 'error':
        return isAborted() ? 'tool-status-aborted' : 'tool-status-error';
    }
  };
  const metadata = () => {
    const state = s();
    if (state.status === 'completed' || state.status === 'running' || state.status === 'error') {
      return state.metadata;
    }
    return undefined;
  };

  const sessionDirectory = () =>
    appState.sessions.find((session) => session.id === props.sessionID)?.directory ||
    appState.editorContext.workspacePath;

  const hasFilePath = () => !!props.filePath;
  const normalizedPath = () => (props.filePath ? normalizePath(props.filePath) : '');
  const normalizedSessionDirectory = () =>
    sessionDirectory() ? normalizePath(sessionDirectory() || '') : null;

  const isCurrentDirectory = () =>
    props.filePath === '.' ||
    props.filePath === './' ||
    (!!props.filePath &&
      normalizedSessionDirectory() !== null &&
      normalizedPath() === normalizedSessionDirectory());

  const isDirectory = () =>
    hasFilePath() &&
    (isCurrentDirectory() || isDirectoryOutput(s()) || hasRecognizedFolderType(props.filePath!));
  const lineRange = () => extractReadRange(asRecord(s().input) ?? {}, metadata());

  const openFile = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
    if (!props.filePath) return;
    const range = lineRange();
    const directory = isDirectory();
    const payload =
      !directory && range
        ? { path: props.filePath, kind: 'file' as const, line: range.start }
        : { path: props.filePath, kind: directory ? ('directory' as const) : ('file' as const) };
    postMessage({
      type: 'vscode/open',
      payload,
    });
  };

  const displayName = () => {
    if (!props.filePath) return null;
    if (isCurrentDirectory()) return 'current directory';
    if (isDirectory())
      return formatDisplayPath(props.filePath, appState.editorContext.workspacePath);
    return getLeafPathName(formatDisplayPath(props.filePath, appState.editorContext.workspacePath));
  };
  const completedDurationLabel = () => {
    const state = s();
    return state.status === 'completed'
      ? formatVisibleToolDuration(state.time.end - state.time.start)
      : null;
  };

  return (
    <div class="chat-tool-invocation-part file-read-card">
      <div class="file-read-card-header">
        <ToolCallIcon
          kind="read"
          statusClass={statusClass()}
          statusLabel={
            props.waitingForPermission
              ? 'Waiting for permission'
              : isPermissionRejected()
                ? 'Rejected'
                : undefined
          }
          waiting={props.waitingForPermission}
        />
        <span
          class={`file-read-action-label${s().status === 'running' && !props.waitingForPermission ? ' shimmer-progress' : ''}`}
        >
          {displayName() ? 'Read:' : 'Read'}
        </span>
        <Show when={displayName()}>
          {(name) => (
            <Show
              when={!isCurrentDirectory()}
              fallback={<span class="file-read-target file-read-target-text">{name()}</span>}
            >
              <a href="#" class="file-path-link file-read-target" onClick={openFile}>
                <Show
                  when={isDirectory()}
                  fallback={
                    <FileTypeIcon path={props.filePath ?? undefined} class="file-read-file-icon" />
                  }
                >
                  <FolderTypeIcon path={props.filePath!} class="file-read-folder-icon" />
                </Show>
                {name()}
              </a>
            </Show>
          )}
        </Show>
        <Show when={hasFilePath() && !isDirectory() && lineRange()}>
          <span class="file-read-range">
            (L{lineRange()!.start}-{lineRange()!.end})
          </span>
        </Show>
        <Show when={isDirectory() && !isCurrentDirectory()}>
          <span class="file-read-meta">directory</span>
        </Show>
        <Show when={completedDurationLabel()}>
          <span class="tool-invocation-duration file-read-duration">
            {completedDurationLabel()}
          </span>
        </Show>
        <Show when={isError()}>
          <span class={`file-read-error-label${isAborted() ? ' is-aborted' : ''}`}>
            {isPermissionRejected() ? 'rejected' : isAborted() ? 'aborted' : 'failed'}
          </span>
        </Show>
      </div>
    </div>
  );
}

function FileChangeCard(props: {
  messageID: string;
  toolState: ToolPart['state'];
  changes: FileChange[];
  /** Combined counts for consecutive edits merged into this card; header only. */
  totals?: FileEditTotals | undefined;
  animatePending: boolean;
  waitingForPermission: boolean;
  previewStateKey: string;
  expanded: boolean;
  toggleExpand: () => void;
  compact: boolean;
}) {
  let moreButtonRef: HTMLButtonElement | undefined;
  let moreMenuRef: HTMLDivElement | undefined;
  let inlinePreviewRef: HTMLDivElement | undefined;
  const [moreMenuOpen, setMoreMenuOpen] = createSignal(false);
  const [moreMenuPosition, setMoreMenuPosition] = createSignal({
    left: 8,
    top: 8,
    maxHeight: 220,
    positioned: false,
  });
  const moreMenuId = createUniqueId();
  const s = () => props.toolState;
  const isCompleted = () => s().status === 'completed';
  const isPending = () => s().status === 'pending';
  const isRunning = () => s().status === 'running';
  const isError = () => s().status === 'error';
  const isAborted = () => isAbortedToolError(s());
  const isPermissionRejected = () => isPermissionRejectedToolError(s());
  const summaries = () => props.changes.filter((item) => item.isSummary);
  const changes = () => props.changes.filter((item) => !item.isSummary);
  const change = () => changes()[0];
  const hasTruncatedSummary = () => summaries().length > 0;
  const isMultiFile = () => changes().length > 1 || hasTruncatedSummary();
  const effectiveKind = () => (isMultiFile() ? 'edited' : (change()?.kind ?? 'edited'));
  const visibleMultiFileCount = () => (changes().length > 2 ? 1 : changes().length);
  const visibleMultiFileChanges = () => changes().slice(0, visibleMultiFileCount());
  const hiddenMultiFileChanges = () => changes().slice(visibleMultiFileCount());
  const hiddenMultiFileCount = () => hiddenMultiFileChanges().length;
  const hasInlinePreviewContent = () =>
    changes().some(
      (item) =>
        item.patch !== undefined ||
        item.before !== undefined ||
        item.after !== undefined ||
        item.previewStatus !== undefined
    );
  const showInlinePreview = () => !props.compact && showFileDiffs() && hasInlinePreviewContent();
  const showCompactCard = () => !isCompleted() || !showInlinePreview();
  const splitCompletedChanges = () => isCompleted() && changes().length > 1;
  const inlineDiffs = createMemo<DiffViewFile[]>(() =>
    changes().map((item) => ({
      file: item.toPath || item.path,
      fromFile: item.kind === 'moved' ? item.fromPath : undefined,
      changeKind: item.kind,
      status: item.kind === 'added' ? 'added' : item.kind === 'removed' ? 'deleted' : 'modified',
      before: item.before,
      after: item.after,
      patch: item.patch,
      patchFormat: item.patchFormat,
      previewStatus: item.previewStatus,
      previewMessage: item.previewMessage,
      additions: item.additions ?? (item.kind === 'added' ? countContentLines(item.after) : 0),
      deletions: item.deletions ?? (item.kind === 'removed' ? countContentLines(item.before) : 0),
    }))
  );

  createEffect(
    () => !showCompactCard() || hiddenMultiFileCount() === 0,
    (hidden) => {
      if (hidden) setMoreMenuOpen(false);
    }
  );

  createEffect(moreMenuOpen, (open) => {
    const cleanups: Array<() => void> = [];

    if (!open)
      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };

    const positionMenu = () => {
      if (!moreButtonRef || !moreMenuRef) return;

      const margin = 8;
      const gap = 6;
      const buttonRect = moreButtonRef.getBoundingClientRect();
      const menuRect = moreMenuRef.getBoundingClientRect();
      const spaceBelow = Math.max(0, window.innerHeight - margin - buttonRect.bottom - gap);
      const spaceAbove = Math.max(0, buttonRect.top - margin - gap);
      const openBelow = menuRect.height <= spaceBelow || spaceBelow >= spaceAbove;
      const maxHeight = Math.min(220, openBelow ? spaceBelow : spaceAbove);
      const top = openBelow
        ? buttonRect.bottom + gap
        : Math.max(margin, buttonRect.top - gap - Math.min(menuRect.height, maxHeight));
      const left = Math.max(
        margin,
        Math.min(window.innerWidth - menuRect.width - margin, buttonRect.right - menuRect.width)
      );

      setMoreMenuPosition({ left, top, maxHeight, positioned: true });
    };

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && (moreButtonRef?.contains(target) || moreMenuRef?.contains(target))) return;
      setMoreMenuOpen(false);
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && (moreButtonRef?.contains(target) || moreMenuRef?.contains(target))) return;
      setMoreMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      Object.assign(event, { varroHandled: true });
      setMoreMenuOpen(false);
      moreButtonRef?.focus();
    };

    queueMicrotask(() => {
      if (!moreMenuOpen()) return;
      positionMenu();
      moreMenuRef?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    });
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('focusin', onFocusIn);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', positionMenu);
    window.addEventListener('scroll', positionMenu, true);
    cleanups.push(() => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('focusin', onFocusIn);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', positionMenu);
      window.removeEventListener('scroll', positionMenu, true);
    });

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  const action = () => {
    const completed = isCompleted();
    switch (effectiveKind()) {
      case 'added':
        return completed ? 'Added' : 'Add';
      case 'removed':
        return completed ? 'Removed' : 'Remove';
      case 'moved':
        return completed ? 'Moved' : 'Move';
      default:
        return completed ? 'Edited' : 'Edit';
    }
  };

  const statusClass = () => {
    if (props.waitingForPermission) return 'tool-status-pending';
    if (isPending()) return props.animatePending ? 'tool-status-running' : 'tool-status-pending';
    if (isRunning()) return 'tool-status-running';
    if (isError()) return isAborted() ? 'tool-status-aborted' : 'tool-status-error';
    return 'tool-status-completed';
  };

  const statusLabel = () => {
    if (props.waitingForPermission) return 'Pending';
    if (isPending()) return props.animatePending ? 'Running' : 'Pending';
    if (isRunning()) return 'Running';
    if (isError()) return isPermissionRejected() ? 'Rejected' : isAborted() ? 'Aborted' : 'Failed';
    return 'Completed';
  };

  // Combined counts replace only the header's numbers; inline previews keep each edit's own.
  const headerChanges = () => {
    const totals = props.totals;
    if (!totals) return changes();
    return changes().map((item) => {
      const combined = totals.files.get(item.dedupeKey);
      return combined ? { ...item, ...combined } : item;
    });
  };
  const diffStats = () => {
    if (!isCompleted()) return null;
    const fromChanges = headerChanges().reduce(
      (acc, item) => {
        acc.additions += item.additions || 0;
        acc.deletions += item.deletions || 0;
        acc.hasStats = acc.hasStats || item.additions !== undefined || item.deletions !== undefined;
        return acc;
      },
      { additions: 0, deletions: 0, hasStats: false }
    );
    if (fromChanges.hasStats) {
      return { additions: fromChanges.additions, deletions: fromChanges.deletions };
    }
    const state = s();
    if (state.status !== 'completed') return null;
    const meta = state.metadata || {};
    const additions = isNumber(meta.additions)
      ? meta.additions
      : isNumber(meta.linesAdded)
        ? meta.linesAdded
        : undefined;
    const deletions = isNumber(meta.deletions)
      ? meta.deletions
      : isNumber(meta.linesRemoved)
        ? meta.linesRemoved
        : undefined;
    if (additions !== undefined || deletions !== undefined) {
      return { additions: additions || 0, deletions: deletions || 0 };
    }
    return null;
  };
  const errorMessage = () => {
    const state = s();
    if (state.status !== 'error') return null;
    const message = state.error.trim();
    return message || null;
  };
  const canExpandError = () => !props.compact && Boolean(errorMessage());
  const errorBodyId = createUniqueId();
  const isErrorExpanded = () => canExpandError() && props.expanded;
  const isFailed = () => isError() && !isAborted();
  const editedGradientStyle = () => {
    if (props.compact || effectiveKind() !== 'edited' || !isCompleted()) return undefined;
    const stats = diffStats();
    if (!stats) return undefined;

    const total = stats.additions + stats.deletions;
    const additionShare = total > 0 ? (stats.additions / total) * 100 : 50;
    const blendHalfWidth = 8;
    return {
      '--file-edit-gradient-start': `${Math.max(0, additionShare - blendHalfWidth)}%`,
      '--file-edit-gradient-end': `${Math.min(100, additionShare + blendHalfWidth)}%`,
    };
  };
  const statusContent = (showIcon: boolean) => (
    <>
      <Show when={showIcon}>
        <ToolCallIcon
          kind="edit"
          statusClass={statusClass()}
          statusLabel={statusLabel()}
          waiting={props.waitingForPermission}
          class="file-edit-icon"
        />
      </Show>
      <span
        class={`file-edit-action-label is-${effectiveKind()}${editedGradientStyle() ? ' has-edit-gradient' : ''}${!props.waitingForPermission && (isRunning() || (isPending() && props.animatePending)) ? ' shimmer-progress' : ''}`}
        style={editedGradientStyle()}
      >
        {props.compact ? `${action()}:` : `(${action().toLowerCase()})`}
      </span>
    </>
  );
  const reservePreviewBeforeRemoval = () => {
    let element: HTMLDivElement | undefined;
    onCleanup(() => {
      // Removing a running card above an existing preview shrinks the row. Replacing
      // a deferred summary with its first preview grows it instead, so let the diff
      // position the new bottom without a competing collapse reserve.
      if (
        element?.isConnected &&
        inlinePreviewRef?.isConnected &&
        isCompleted() &&
        showInlinePreview()
      )
        prepareForMessageBlockRemoval(element);
    });
    return (target: HTMLDivElement) => {
      element = target;
    };
  };
  const trackInlinePreview = () => {
    onCleanup(() => {
      inlinePreviewRef = undefined;
    });
    return (element: HTMLDivElement) => {
      inlinePreviewRef = element;
      untrack(() => notifyInlineDiffMount(element, props.messageID));
    };
  };
  const fileContent = () => (
    <>
      <Show when={!isMultiFile() && change()}>
        <Show
          when={effectiveKind() !== 'moved'}
          fallback={
            <span class="file-edit-move-paths">
              <a
                href="#"
                class="file-path-link file-edit-path-link"
                onClick={(event) => openFileChangePath(change()!.fromPath || change()!.path)(event)}
              >
                <FileTypeIcon
                  path={change()!.fromPath || change()!.path}
                  class="file-edit-file-icon"
                />
                <span class="file-edit-path-text">
                  {formatFileChangeDisplayName(change()!.fromPath || change()!.path)}
                </span>
              </a>
              <span class="file-edit-move-arrow">→</span>
              <a
                href="#"
                class="file-path-link file-edit-path-link"
                onClick={(event) => openFileChangePath(change()!.toPath || change()!.path)(event)}
              >
                <FileTypeIcon
                  path={change()!.toPath || change()!.path}
                  class="file-edit-file-icon"
                />
                <span class="file-edit-path-text">
                  {formatFileChangeDisplayName(change()!.toPath || change()!.path)}
                </span>
              </a>
            </span>
          }
        >
          <Show
            when={effectiveKind() === 'removed'}
            fallback={
              <a
                href="#"
                class="file-path-link file-edit-path-link"
                onClick={(event) => openFileChangePath(change()!.path)(event)}
              >
                <FileTypeIcon path={change()!.path} class="file-edit-file-icon" />
                <span class="file-edit-path-text">
                  {formatFileChangeDisplayName(change()!.path)}
                </span>
              </a>
            }
          >
            <span class="file-edit-path-label is-removed">
              <FileTypeIcon path={change()!.path} class="file-edit-file-icon" />
              <span class="file-edit-path-text file-edit-removed-path">
                {formatFileChangeDisplayName(change()!.path)}
              </span>
            </span>
          </Show>
        </Show>
      </Show>
    </>
  );

  return (
    <>
      <Show when={showCompactCard() && !splitCompletedChanges()}>
        <div class="chat-tool-invocation-part file-change-card" ref={reservePreviewBeforeRemoval()}>
          <div
            class={`file-change-card-header${props.compact ? '' : ' is-standalone'}${canExpandError() ? ' is-expandable' : ''}`}
            onClick={() => {
              if (canExpandError()) props.toggleExpand();
            }}
          >
            <Show when={props.compact}>{statusContent(true)}</Show>
            {fileContent()}
            <Show when={isMultiFile() && changes().length > 0}>
              <span class="file-edit-multi-list">
                <For each={visibleMultiFileChanges()}>
                  {(item) => {
                    const displayName = () => formatFileChangeDisplayName(item.toPath || item.path);
                    return (
                      <a
                        href="#"
                        class="file-path-link file-edit-path-link"
                        title={displayName()}
                        onClick={openFileChangePath(item.toPath || item.path)}
                      >
                        <FileTypeIcon path={item.toPath || item.path} class="file-edit-file-icon" />
                        <span class="file-edit-path-text">{displayName()}</span>
                      </a>
                    );
                  }}
                </For>
                <Show when={hiddenMultiFileCount() > 0}>
                  <span class="file-edit-more-wrap">
                    <button
                      ref={(el) => (moreButtonRef = el)}
                      type="button"
                      class="file-edit-more-count"
                      aria-haspopup="menu"
                      aria-expanded={ariaBoolean(moreMenuOpen())}
                      aria-controls={moreMenuId}
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        setMoreMenuPosition((position) => ({
                          ...position,
                          maxHeight: 220,
                          positioned: false,
                        }));
                        setMoreMenuOpen((open) => !open);
                      }}
                    >
                      +{hiddenMultiFileCount()} more
                    </button>
                    <Show when={moreMenuOpen()}>
                      <Portal mount={document.body}>
                        <div
                          id={moreMenuId}
                          ref={(el) => (moreMenuRef = el)}
                          class="file-edit-more-menu"
                          role="menu"
                          style={{
                            left: `${moreMenuPosition().left}px`,
                            top: `${moreMenuPosition().top}px`,
                            'max-height': `${moreMenuPosition().maxHeight}px`,
                            visibility: moreMenuPosition().positioned ? 'visible' : 'hidden',
                          }}
                          onClick={(event) => event.stopPropagation()}
                          onKeyDown={(event) => {
                            if (event.key === ' ') {
                              const activeItem =
                                document.activeElement instanceof HTMLElement &&
                                document.activeElement.getAttribute('role') === 'menuitem'
                                  ? document.activeElement
                                  : null;
                              if (activeItem && moreMenuRef?.contains(activeItem)) {
                                event.preventDefault();
                                event.stopPropagation();
                                activeItem.click();
                              }
                              return;
                            }
                            if (
                              event.key !== 'ArrowDown' &&
                              event.key !== 'ArrowUp' &&
                              event.key !== 'Home' &&
                              event.key !== 'End'
                            ) {
                              return;
                            }
                            const items = Array.from(
                              moreMenuRef?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []
                            );
                            if (items.length === 0) return;
                            event.preventDefault();
                            event.stopPropagation();
                            const currentIndex = items.findIndex(
                              (item) => item === document.activeElement
                            );
                            const nextIndex =
                              event.key === 'Home'
                                ? 0
                                : event.key === 'End'
                                  ? items.length - 1
                                  : event.key === 'ArrowDown'
                                    ? (Math.max(currentIndex, -1) + 1) % items.length
                                    : (currentIndex <= 0 ? items.length : currentIndex) - 1;
                            items[nextIndex]?.focus();
                          }}
                        >
                          <For each={hiddenMultiFileChanges()}>
                            {(item) => {
                              const path = () => item.toPath || item.path;
                              const displayName = () => formatFileChangeDisplayName(path());
                              return (
                                <a
                                  href="#"
                                  class="file-edit-more-menu-item"
                                  role="menuitem"
                                  title={displayName()}
                                  onClick={(event) => {
                                    setMoreMenuOpen(false);
                                    openFileChangePath(path())(event);
                                  }}
                                >
                                  <FileTypeIcon path={path()} class="file-edit-file-icon" />
                                  <span class="file-edit-more-menu-path">{displayName()}</span>
                                </a>
                              );
                            }}
                          </For>
                        </div>
                      </Portal>
                    </Show>
                  </span>
                </Show>
              </span>
            </Show>
            <Show when={!props.compact && !isFailed()}>{statusContent(!isCompleted())}</Show>
            <Show when={isCompleted() && diffStats()}>
              <span
                class="file-edit-diff-stats"
                title={props.totals ? `Combined from ${props.totals.edits} edits` : undefined}
              >
                <span class="diff-lines-added">+{diffStats()!.additions}</span>
                <span class="diff-lines-removed">-{diffStats()!.deletions}</span>
              </span>
            </Show>
            <Show when={isError()}>
              <span class={`file-edit-error-label${isAborted() ? ' is-aborted' : ''}`}>
                {isPermissionRejected()
                  ? 'rejected'
                  : isAborted()
                    ? 'aborted'
                    : props.compact
                      ? 'failed'
                      : `${action().toLowerCase()} failed`}
              </span>
            </Show>
            <Show when={canExpandError()}>
              <button
                type="button"
                class="file-edit-error-toggle"
                onClick={(event) => {
                  event.stopPropagation();
                  props.toggleExpand();
                }}
                aria-expanded={ariaBoolean(isErrorExpanded())}
                aria-controls={errorBodyId}
                aria-label={
                  isErrorExpanded() ? 'Collapse file change error' : 'Expand file change error'
                }
              >
                <UiIcon
                  source={navArrowRightIcon}
                  class={`tool-invocation-chevron ${isErrorExpanded() ? 'expanded' : ''}`}
                  aria-hidden="true"
                />
              </button>
            </Show>
          </div>
          <Show when={isErrorExpanded() && errorMessage()}>
            {(message) => (
              <ClampedToolText
                id={errorBodyId}
                content={message()}
                title={`${action()} error`}
                language="plaintext"
                class="file-edit-error-detail"
                role="alert"
                aria-label="File change error"
              />
            )}
          </Show>
        </div>
      </Show>
      <Show when={showCompactCard() && splitCompletedChanges()}>
        <div class="file-change-card-list">
          <For each={changes()}>
            {(item) => (
              <FileChangeCard
                messageID={props.messageID}
                toolState={props.toolState}
                changes={[item]}
                totals={props.totals}
                animatePending={props.animatePending}
                waitingForPermission={props.waitingForPermission}
                previewStateKey={props.previewStateKey}
                expanded={props.expanded}
                toggleExpand={props.toggleExpand}
                compact={props.compact}
              />
            )}
          </For>
        </div>
      </Show>
      <For each={summaries()}>
        {(summary) => (
          <div class="file-change-truncated-summary" role="note">
            {summary.previewMessage}
          </div>
        )}
      </For>
      <Show when={showInlinePreview()}>
        <div
          class="file-change-inline-diffs file-change-inline-diffs-unwrapped"
          ref={trackInlinePreview()}
        >
          <DiffView diffs={inlineDiffs()} showChanges stateKey={props.previewStateKey} />
        </div>
      </Show>
    </>
  );
}

function countContentLines(content: string | undefined) {
  if (!content) return 0;
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  return lines.length - (lines.at(-1) === '' ? 1 : 0);
}

type StructuredToolResult = {
  label: string;
  value: string;
  status?: 'error' | 'aborted';
  /** Highlights the value and names the editor language when it is opened. */
  language?: string;
};

type TaskUsageDisplay = {
  tokens?: { input: number; output: number };
  label?: string;
  title: string;
};

// Usage views are small plain records rebuilt on every shared cache write.
// Mirrors OpenCode's Model.Ref.parse for subagent `model` input: "providerID/modelID#variant".
function parseTaskModelRef(value: string) {
  const input = value.trim();
  const providerEnd = input.indexOf('/');
  if (providerEnd <= 0) return null;
  const variantStart = input.indexOf('#', providerEnd + 1);
  const modelID = input.slice(providerEnd + 1, variantStart === -1 ? undefined : variantStart);
  const variant = variantStart === -1 ? undefined : input.slice(variantStart + 1);
  if (!modelID || (variant !== undefined && (!variant || variant.includes('#')))) return null;
  return { providerID: input.slice(0, providerEnd), modelID, variant };
}

function sameJson<T extends FollowupUsageView | TaskUsageDisplay | null>(a: T, b: T) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function GenericToolCall(props: {
  detailLoading?: boolean;
  detailError?: string;
  retryDetails?: () => void;
  tool: ToolPart;
  state: ToolPart['state'];
  statusClass: string;
  title: string;
  expanded: boolean;
  toggleExpand: () => void;
  inputEntries: Array<[string, unknown]>;
  fullOutput: string;
  runningOutput: string;
  terminal: boolean;
  waitingForPermission: boolean;
  lightweight?: boolean;
}) {
  const toolName = () => normalizeToolName(props.tool.tool);
  const codeModeCalls = createMemo(() => getCodeModeToolCalls(props.tool.tool, props.state));
  const codeModeFailure = () => isCodeModeFailure(props.tool.tool, props.state);
  const isCodeMode = () => isCodeModeRun(props.tool.tool, props.state);
  // The script is what a running call is doing, so it reads in full until the result lands.
  const isCodeModeActive = () =>
    isCodeMode() && (props.state.status === 'pending' || props.state.status === 'running');
  const codeModeResult = createMemo(() =>
    isCodeMode() && props.state.status === 'completed'
      ? formatCodeModeResult(props.fullOutput)
      : { value: props.fullOutput }
  );
  const isFailed = () => props.state.status === 'error' || codeModeFailure();
  const isAborted = () => isAbortedToolError(props.state);
  const isPermissionRejected = () => isPermissionRejectedToolError(props.state);
  const isQuestionSkipped = () => isQuestionSkippedToolError(props.state);
  const isBash = () => toolName() === 'bash';
  const isTask = () => toolName() === 'task';
  const isSearchTool = () => getToolKind(toolName()) === 'search';
  const taskAgent = () => props.state.input?.agent ?? props.state.input?.subagent_type;
  const taskAgentLabel = () => {
    const type = taskAgent();
    if (!isString(type) || !type.trim()) return 'Subagent';
    const label = type.trim();
    return `${label.charAt(0).toUpperCase()}${label.slice(1)} subagent`;
  };
  // The default `general` subagent stays unlabeled; any other type is named in the header.
  const taskAgentBadge = createMemo(() => {
    if (!isTask()) return null;
    const type = taskAgent();
    const name = isString(type) ? type.trim() : '';
    if (!name || name.toLowerCase() === DEFAULT_TASK_AGENT) return null;
    const agent = appState.allAgents.find((candidate) => candidate.name === name);
    return { name, icon: getAgentIcon(agent ?? { name, options: {} }) };
  });
  const taskSessionId = createMemo(() => {
    if (!isTask()) return null;
    if (
      props.state.status !== 'running' &&
      props.state.status !== 'completed' &&
      props.state.status !== 'error'
    ) {
      return null;
    }

    // Only the tool's first matching parent message is read from the transcript.
    const parent = getMessageLookup().byId.get(props.tool.messageID);
    return resolveTaskSessionId(props.tool, parent ? [parent] : [], appState.sessions);
  });
  const taskChildStatus = () => {
    const sessionId = taskSessionId();
    return sessionId ? appState.sessionStatus[sessionId] : undefined;
  };
  const isBackgroundLaunch = createMemo(() => {
    const state = props.state;
    return (
      isTask() &&
      state.status === 'completed' &&
      (state.metadata.status === 'running' ||
        state.input.background === true ||
        props.fullOutput.startsWith('The subagent is working in the background'))
    );
  });
  const isNativeBackgroundLaunch = () => {
    const state = props.state;
    return (
      isBackgroundLaunch() && state.status === 'completed' && state.metadata.status === 'running'
    );
  };
  const nextLaunch = createMemo(() => {
    const childID = taskSessionId();
    if (!childID || props.state.status !== 'completed') return Infinity;
    return nextTaskLaunchStart(
      props.tool,
      childID,
      getMessageLookup().bySessionId.get(props.tool.sessionID) ?? []
    );
  });
  const childWorking = createMemo(() => {
    if (nextLaunch() !== Infinity) return false;
    if (isSessionStatusWorking(taskChildStatus())) return true;
    const sessionId = taskSessionId();
    return (
      isBackgroundLaunch() &&
      !!sessionId &&
      getSessionTreeIds(sessionId).some((id) => isSessionStatusWorking(appState.sessionStatus[id]))
    );
  });
  const observedChildWork = createMemo(() => {
    const sessionId = taskSessionId();
    const state = props.state;
    if (!sessionId || (state.status !== 'running' && state.status !== 'completed')) return null;
    const server = appState.serverStatus;
    const run = `${server.state === 'running' ? server.url : ''}\u0000${getToolCallExpansionKey(props.tool)}\u0000${sessionId}:${state.time.start}`;
    return hasObservedTaskWork(run, childWorking());
  });
  const taskResultNotice = createMemo(() => {
    if (!isBackgroundLaunch() || childWorking()) return undefined;
    const state = props.state;
    if (state.status !== 'completed') return undefined;
    const sessionId = taskSessionId();
    if (!sessionId) return undefined;
    const entries = getMessageLookup().bySessionId.get(props.tool.sessionID) ?? [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const { info, parts } = entries[i]!;
      if (
        info.role !== 'user' ||
        info.time.created < state.time.start ||
        info.time.created >= nextLaunch()
      )
        continue;
      for (const part of parts) {
        if (part.type === 'text' && part.synthetic && part.subagentResult?.sessionID === sessionId)
          return part.subagentResult;
      }
    }
    return undefined;
  });
  const isRunning = createMemo(() => {
    if (props.state.status === 'running') return true;
    if (!isTask() || props.state.status !== 'completed') return false;
    // Follow-ups can arrive before a result. Only the newest launch owns the
    // child's remaining work, even when an older launch has no final notice.
    if (nextLaunch() !== Infinity) return false;
    if (childWorking()) return true;
    const notice = taskResultNotice();
    // Native idle only ends an execution period. Wait for the child result,
    // which can itself report that background work is still pending.
    return (
      !!notice?.backgroundPending ||
      (isBackgroundLaunch() &&
        !notice &&
        (isNativeBackgroundLaunch() || taskChildStatus()?.type !== 'idle' || !observedChildWork()))
    );
  });
  const taskExecutionEntries = createMemo<Array<[string, unknown]>>(() => {
    const sessionId = taskSessionId();
    const state = props.state;
    const launchStart = 'time' in state ? state.time.start : undefined;
    const launchEnd = nextLaunch();
    let latest: AssistantMessage | null = null;
    let launchLatest: AssistantMessage | null = null;
    if (sessionId) {
      for (const entry of getMessageLookup().bySessionId.get(sessionId) ?? []) {
        const info = entry.info;
        if (
          info.role !== 'assistant' ||
          info.sessionID !== sessionId ||
          !info.providerID ||
          !info.modelID
        )
          continue;
        if (!latest || info.time.created >= latest.time.created) latest = info;
        if (
          launchStart !== undefined &&
          info.time.created >= launchStart &&
          info.time.created < launchEnd &&
          (!launchLatest || info.time.created >= launchLatest.time.created)
        )
          launchLatest = info;
      }
    }
    // A follow-up can switch the child's model. Its earlier messages describe the previous
    // launch, so an explicit model input wins until this launch produces its own message.
    const requestedModel = state.input?.model;
    const requested =
      !launchLatest && isString(requestedModel) ? parseTaskModelRef(requestedModel) : null;
    if (requested) {
      return [
        ['model', `${requested.providerID}/${requested.modelID}`],
        ['reasoning', requested.variant || 'default'],
      ];
    }
    if (launchLatest) latest = launchLatest;

    const type = taskAgent();
    const agent =
      isString(type) && type.trim()
        ? appState.allAgents.find((candidate) => candidate.name === type.trim())
        : null;
    const parentEntry = getMessageLookup().byId.get(props.tool.messageID);
    const parent = parentEntry?.info.role === 'assistant' ? parentEntry.info : null;
    const metadata = 'metadata' in props.state ? props.state.metadata : undefined;
    const metadataModel = asRecord(asRecord(metadata)?.model);
    const metadataProviderID = isString(metadataModel?.providerID) ? metadataModel.providerID : '';
    const metadataModelID = isString(metadataModel?.modelID) ? metadataModel.modelID : '';
    const resolvedMetadataModel =
      metadataProviderID && metadataModelID
        ? { providerID: metadataProviderID, modelID: metadataModelID }
        : null;
    const childModel = appState.sessions.find((session) => session.id === sessionId)?.model;
    const resolvedChildModel =
      childModel?.providerID && childModel.id
        ? { providerID: childModel.providerID, modelID: childModel.id, variant: childModel.variant }
        : null;
    const model = latest || resolvedMetadataModel || resolvedChildModel || agent?.model || parent;
    if (!model) return [];
    const metadataInheritsParent =
      !!resolvedMetadataModel &&
      resolvedMetadataModel.providerID === parent?.providerID &&
      resolvedMetadataModel.modelID === parent.modelID;
    const reasoning = latest
      ? latest.variant
      : resolvedMetadataModel
        ? metadataInheritsParent
          ? parent?.variant
          : undefined
        : resolvedChildModel
          ? resolvedChildModel.variant
          : agent?.variant ||
            agent?.model?.variant ||
            (!agent?.model ? parent?.variant : undefined);

    return [
      ['model', `${model.providerID}/${model.modelID}`],
      ['reasoning', reasoning || 'default'],
    ];
  });
  // Session totals need an explicit child link: a title- or position-inferred child is not
  // authoritative enough to attribute usage to this call.
  const explicitTaskSessionId = createMemo(() =>
    isTask() && taskSessionId() ? getExplicitTaskSessionId(props.tool) : null
  );
  const taskSessionIndex = createMemo(() => {
    const sessionId = explicitTaskSessionId();
    const session = appState.sessions.find((candidate) => candidate.id === sessionId);
    if (!session) return null;
    // Index child sessions, not calls: follow-ups keep their child's number regardless of
    // transcript pagination, card mounting order, or session-list activity sorting.
    let index = 1;
    for (const sibling of appState.sessions) {
      if (sibling.parentID !== session.parentID || sibling.id === session.id) continue;
      if (
        sibling.time.created < session.time.created ||
        (sibling.time.created === session.time.created && sibling.id < session.id)
      )
        index += 1;
    }
    return index;
  });
  // Only the server's session aggregate is a session total. Loaded messages can be a partial
  // window, and projected rows report missing usage as zero.
  const taskSessionAggregate = createMemo(() => {
    const sessionId = explicitTaskSessionId();
    if (!sessionId) return null;
    const session = appState.sessions.find((candidate) => candidate.id === sessionId);
    return session?.tokens ? { tokens: session.tokens, cost: session.cost } : null;
  });
  const taskTokenUsage = createMemo(() => {
    const tokens = taskSessionAggregate()?.tokens;
    if (!tokens) return null;
    return {
      input: (tokens.input || 0) + (tokens.cache.write || 0),
      output: (tokens.output || 0) + (tokens.reasoning || 0),
    };
  });
  const taskCost = createMemo(() => {
    const cost = taskSessionAggregate()?.cost;
    return cost !== undefined && Number.isFinite(cost) ? formatCost(cost) : '';
  });
  // Native calls name the child prompt they admitted; its interval is this call's usage.
  const taskChildPromptID = createMemo(() => {
    if (!explicitTaskSessionId()) return null;
    const state = props.state;
    if (state.status === 'pending') return null;
    const promptID = asRecord(state.metadata)?.childPromptID;
    return isString(promptID) && promptID ? promptID : null;
  });
  // The child's own directory scopes the read; children share their parent's directory.
  const followupUsageDirectory = createMemo(() => {
    const sessionId = explicitTaskSessionId();
    if (!sessionId) return undefined;
    const sessions = appState.sessions;
    return (
      sessions.find((session) => session.id === sessionId)?.directory ??
      sessions.find((session) => session.id === props.tool.sessionID)?.directory
    );
  });
  const followupUsageKey = createMemo(() => {
    const sessionId = explicitTaskSessionId();
    if (!sessionId || !taskChildPromptID()) return null;
    const server = appState.serverStatus;
    return `${server.state === 'running' ? server.url : ''}\u0000${followupUsageDirectory() ?? ''}\u0000${sessionId}`;
  });
  createEffect(
    () => ({ key: followupUsageKey(), sessionID: explicitTaskSessionId() }),
    (next) => {
      if (!next.key || !next.sessionID) return;
      return followupUsage.subscribe(next.key, next.sessionID);
    }
  );
  // Child delivery and step events, totals, and status changes can each move intervals.
  // A reconnect advances the connection even when all of them look unchanged.
  const followupUsageRevision = createMemo(() => {
    const sessionId = explicitTaskSessionId();
    if (!sessionId || !taskChildPromptID()) return '';
    const session = appState.sessions.find((candidate) => candidate.id === sessionId);
    const tokens = session?.tokens;
    const status = appState.sessionStatus[sessionId];
    return [
      followupUsage.connection(),
      followupUsage.eventRevision(sessionId),
      tokens
        ? [tokens.input, tokens.output, tokens.reasoning, tokens.cache.read, tokens.cache.write]
        : '',
      session?.cost ?? '',
      status?.type ?? '',
      status?.type === 'retry' ? status.attempt : '',
    ].join(':');
  });
  createEffect(
    () => ({
      key: followupUsageKey(),
      sessionID: explicitTaskSessionId(),
      directory: followupUsageDirectory(),
      promptID: taskChildPromptID(),
      revision: followupUsageRevision(),
    }),
    (next) => {
      if (!next.key || !next.sessionID || !next.promptID) return;
      followupUsage.request({
        key: next.key,
        sessionID: next.sessionID,
        directory: next.directory,
        promptID: next.promptID,
        revision: next.revision,
      });
    }
  );
  const followupUsageView = createMemo(
    () => {
      const key = followupUsageKey();
      const promptID = taskChildPromptID();
      if (!key || !promptID) return null;
      return resolveFollowupUsage(followupUsage.cache()[key], promptID);
    },
    { equals: sameJson }
  );
  const taskUsageDisplay = createMemo(
    (): TaskUsageDisplay | null => {
      const view = followupUsageView();
      if (!view) {
        if (!explicitTaskSessionId()) return null;
        const tokens = taskTokenUsage();
        return tokens
          ? {
              tokens,
              label: `Σ${taskSessionIndex() ?? ''}`,
              title: `Session ${taskSessionIndex()} total: all recorded usage in this subagent session, including work after later follow-ups. Session ID: ${explicitTaskSessionId()}. Input includes cache writes; output includes reasoning.`,
            }
          : null;
      }
      if (view.kind === 'loading')
        return { label: 'Loading usage', title: 'Loading usage for this subagent prompt.' };
      if (view.kind === 'pending')
        return {
          label: 'Usage pending',
          title: 'This prompt has not been delivered to the subagent yet.',
        };
      if (view.kind === 'unavailable') return null;
      const usage = view.interval.usage;
      // Without a recorded step the counters are unknown, so never show them as zero.
      if (!view.recorded) {
        const missingOnly = usage.missing > 0 && usage.active === 0;
        return {
          label: missingOnly
            ? view.shared
              ? 'Shared, partial usage'
              : 'Partial usage'
            : 'Usage pending',
          title: [
            missingOnly
              ? 'No model step after this prompt recorded usage.'
              : 'No model step after this prompt has recorded usage yet.',
            ...view.reasons,
          ].join(' '),
        };
      }
      const label =
        view.shared && view.partial
          ? 'Shared, partial usage'
          : view.shared
            ? 'Shared usage'
            : view.partial
              ? 'Partial usage'
              : undefined;
      return {
        tokens: displayUsageTokens(usage),
        label,
        title: [
          view.shared
            ? `Shared response usage: ${view.interval.promptIDs.length} prompts were delivered before the same model step, so this usage is not split between them.`
            : 'Usage after this prompt until the next prompt was delivered to the subagent.',
          ...view.reasons,
          view.running ? 'Still running; usage so far.' : '',
          'Later steps continue earlier context, so this is not the cost of the instruction alone. Input includes cache writes; output includes reasoning.',
          usage.cacheRead > 0 ? `Cache reads: ${formatNumber(usage.cacheRead)}.` : '',
        ]
          .filter(Boolean)
          .join(' '),
      };
    },
    { equals: sameJson }
  );
  // Detail usage rows use the same scope as the header.
  const taskUsageEntries = createMemo((): Array<[string, unknown]> => {
    const view = followupUsageView();
    if (!view) {
      const cost = taskCost();
      return cost ? [['cost', cost]] : [];
    }
    if (view.kind !== 'interval') return [];
    const usage = view.interval.usage;
    const entries: Array<[string, unknown]> = [];
    const cost = view.recorded ? formatCost(usage.cost) : '';
    if (cost) entries.push(['cost', cost]);
    if (view.recorded && usage.cacheRead > 0)
      entries.push(['cache read', formatNumber(usage.cacheRead)]);
    const totals = taskTokenUsage();
    if (totals) {
      const sessionCost = taskCost();
      entries.push([
        'session total',
        `↑ ${formatNumber(totals.input)} ↓ ${formatNumber(totals.output)}${sessionCost ? ` · ${sessionCost}` : ''}`,
      ]);
    }
    return entries;
  });
  const detailInputEntries = createMemo(() => {
    if (!isTask()) return props.inputEntries;
    const visibleEntries = props.inputEntries.filter(
      ([key]) => key !== 'task_id' && key !== 'cost'
    );
    const keys = new Set(visibleEntries.map(([key]) => key));
    const entries = [
      ...visibleEntries,
      ...taskExecutionEntries().filter(([key]) => !keys.has(key)),
    ];
    const usageEntries = taskUsageEntries();
    if (usageEntries.length) {
      const reasoningIndex = entries.findIndex(([key]) => key === 'reasoning');
      entries.splice(reasoningIndex < 0 ? entries.length : reasoningIndex + 1, 0, ...usageEntries);
    }
    return entries;
  });
  const taskRetryStatus = () => {
    if (!isRunning() || nextLaunch() !== Infinity) return null;
    const sessionId = taskSessionId();
    if (!sessionId) return null;
    const status = appState.sessionStatus[sessionId];
    return status?.type === 'retry' ? status : null;
  };
  const taskPermissionPending = createMemo(() => {
    if (!isRunning() || nextLaunch() !== Infinity) return false;
    const sessionId = taskSessionId();
    if (!sessionId) return false;
    const sessionIds = new Set(getSessionTreeIds(sessionId));
    sessionIds.add(sessionId);
    return appState.permissions.some((permission) => sessionIds.has(permission.sessionID));
  });
  const waitingForPermission = () => props.waitingForPermission || taskPermissionPending();
  const statusClass = () =>
    waitingForPermission()
      ? 'tool-status-pending'
      : isRunning()
        ? 'tool-status-running'
        : taskResultNotice()?.state === 'error'
          ? 'tool-status-error'
          : taskResultNotice()?.state === 'cancelled'
            ? 'tool-status-aborted'
            : props.statusClass;
  const openTaskSession = () => {
    const sessionId = taskSessionId();
    if (!sessionId) return;
    rememberDirectSessionReturn(sessionId, appState.activeSessionId || props.tool.sessionID);
    void selectSession(sessionId);
  };
  const bashCommand = () => {
    const command = props.state.input?.command;
    return isString(command)
      ? formatCommandDisplay(command, appState.editorContext.workspacePath)
      : '';
  };
  const bashOutput = () => {
    if (props.state.status !== 'completed') return '';
    return isBlank(props.fullOutput) ? '(no output)' : props.fullOutput;
  };
  const bashOutputIsEmpty = () => props.state.status === 'completed' && isBlank(props.fullOutput);
  // These read the full output rather than the head/tail excerpt: the excerpt
  // can drop a closing </task_result> from the middle, and the clamped view
  // needs the real text so "show all" opens the whole thing.
  const taskResult = () => {
    if (props.state.status !== 'completed') return { label: 'result', value: '' };
    const extracted = extractTaggedOutput(props.fullOutput, 'task_result');
    if (extracted !== null) {
      return { label: 'task_result', value: isBlank(extracted) ? '(no output)' : extracted };
    }
    return { label: 'result', value: isBlank(props.fullOutput) ? '(no output)' : props.fullOutput };
  };
  const errorText = createMemo(() => {
    if (props.state.status !== 'error') return '';
    return props.terminal ? terminalText(props.state.error) : props.state.error;
  });
  const structuredResult = (): StructuredToolResult | null => {
    if (props.state.status === 'error') {
      return {
        label: 'error',
        value: errorText(),
        status: isAborted() ? 'aborted' : 'error',
      };
    }
    if (props.state.status !== 'completed') return null;
    if (codeModeFailure()) {
      return {
        label: 'error',
        value: isBlank(props.fullOutput) ? '(no output)' : props.fullOutput,
        status: 'error',
      };
    }
    if (isTask()) return taskResult();
    if (isCodeMode()) {
      if (isBlank(props.fullOutput)) return { label: 'result', value: '(no output)' };
      return { label: 'result', ...codeModeResult() };
    }
    if (isSearchTool()) {
      return {
        label: 'results',
        value: isBlank(props.fullOutput) ? '(no matches)' : props.fullOutput,
      };
    }
    return { label: 'result', value: isBlank(props.fullOutput) ? '(no output)' : props.fullOutput };
  };
  const completedDurationMs = () => {
    const state = props.state;
    if (state.status !== 'completed' || isRunning()) return null;
    return Math.max(0, state.time.end - state.time.start);
  };
  const completedDurationLabel = () => formatVisibleToolDuration(completedDurationMs());
  const searchResultCount = () => getSearchResultCount(props.tool.tool, props.state);
  const pendingStartedAt = Date.now();
  const hasRunningDuration = () =>
    isTask() || isBash() || isCodeMode() || isApplyPatchTool(props.tool.tool);
  const durationStartedAt = () => {
    if (!hasRunningDuration()) return null;
    if (props.state.status === 'running' || (props.state.status === 'completed' && isRunning()))
      return props.state.time.start;
    if (props.state.status === 'pending' && isApplyPatchTool(props.tool.tool)) {
      return pendingStartedAt;
    }
    return null;
  };
  onSettled(() => {
    const cleanups: Array<() => void> = [];

    if (isTask()) cleanups.push(retainTaskActivityAltListener());

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });
  const now = useSecondClock(() => durationStartedAt() !== null);
  const runningDurationLabel = () => {
    const startedAt = durationStartedAt();
    if (startedAt === null) return null;
    return formatDuration(Math.max(0, now() - startedAt)) || '0ms';
  };
  const taskActivityAgeDuration = () => {
    if (!taskActivityAltPressed() || !isTask() || !isRunning()) return null;
    const sessionId = taskSessionId();
    if (!sessionId) return null;
    const updated = appState.sessions.find((session) => session.id === sessionId)?.time.updated;
    if (updated === undefined) return null;
    return formatDuration(Math.max(0, now() - updated)) || '0ms';
  };
  const visibleTaskUsage = () => (taskActivityAgeDuration() ? null : taskUsageDisplay());
  const visibleRunningDurationLabel = () =>
    taskActivityAgeDuration() ? null : runningDurationLabel();
  const commandMatchesTitle = () =>
    normalizedComparableText(bashCommand()) === normalizedComparableText(props.title);
  // A running command always has a result row: live output once it streams,
  // and a waiting placeholder before then.
  const isAwaitingBashOutput = () =>
    isBash() && !!bashCommand() && props.state.status === 'running' && isBlank(props.runningOutput);
  const hasBashResultRow = () =>
    props.state.status === 'completed' ||
    props.state.status === 'error' ||
    (props.state.status === 'running' && (isAwaitingBashOutput() || !isBlank(props.runningOutput)));
  const hasOnlyHeaderCommand = () => isBash() && commandMatchesTitle() && !hasBashResultRow();
  const hasExpandableContent = () => {
    if (props.lightweight) return false;
    if (props.tool.deferred) return true;
    if (isFailed() || codeModeCalls().length > 0) return true;
    if (taskSessionId()) return true;
    if (isAwaitingBashOutput()) return true;
    if (hasOnlyHeaderCommand()) return false;
    if (detailInputEntries().length > 0) return true;
    // Whitespace-only output is not expandable content: offering a chevron that
    // opens onto an empty box is worse than no chevron.
    return props.state.status === 'completed' && !isBlank(props.fullOutput);
  };
  const isExpanded = () => hasExpandableContent() && props.expanded;

  // Never hide the command while it is the card's only content. Completed,
  // failed, and running calls have a result row; pending calls do not.
  const showBashCommandRow = () => !hasBashResultRow() || !commandMatchesTitle();
  // Keep the header command actions while the collapsed row has nothing else
  // to reveal yet, so the full command stays reachable before output arrives.
  const showHeaderCommandCopy = () =>
    isBash() &&
    !props.tool.deferred &&
    !props.lightweight &&
    commandMatchesTitle() &&
    (isExpanded() || !hasBashResultRow() || isAwaitingBashOutput());
  const headerCommandLine = createLineOverflow(() =>
    showHeaderCommandCopy() ? bashCommand() : undefined
  );

  // A command still running as a background service opens the same details as its composer row.
  const backgroundService = createMemo(() =>
    isBash() ? getBackgroundServiceForCall(props.tool.sessionID, props.tool.callID) : undefined
  );
  const opensServiceDetails = () => !!backgroundService() && !isExpanded();
  let taskHeader: HTMLButtonElement | undefined;
  const activeCommandTitle = createActiveCommandTitle(
    () => {
      const { state } = props;
      // An open card shows its command, so a late title cannot move its content.
      if (!isBash() || isExpanded()) return null;
      if (state.status !== 'running' && !backgroundService()) return null;
      const command = state.input?.command;
      if (!isString(command)) return null;
      const ownTitle = getStateTitle(state);
      if (
        ownTitle &&
        normalizeToolName(ownTitle) !== 'bash' &&
        normalizedComparableText(ownTitle) !== normalizedComparableText(command)
      )
        return null;
      const background = !!backgroundService() || state.input?.background === true;
      return {
        command,
        sessionID: props.tool.sessionID,
        startedAt: background || state.status !== 'running' ? undefined : state.time.start,
        waitingForPermission: props.waitingForPermission,
      };
    },
    () => taskHeader
  );
  const headerTitle = () => activeCommandTitle() ?? props.title;
  const activateHeader = () => {
    const service = backgroundService();
    // Details opened before the command became a service still close in place.
    if (!service || isExpanded()) {
      props.toggleExpand();
      return;
    }
    const sessionID = props.tool.sessionID;
    openBackgroundProcessView(
      sessionID,
      appState.sessions.find((session) => session.id === sessionID)?.directory,
      service.id
    );
  };

  const bodyId = createUniqueId();
  const backgroundServiceID = createMemo(() => backgroundService()?.id);
  createEffect(
    () => ({
      processID: backgroundServiceID(),
      callID: props.tool.callID,
      messageID: props.tool.messageID,
      status: props.state.status,
    }),
    ({ processID, callID, messageID }) =>
      processID && taskHeader
        ? observeServiceCard(processID, { callID, messageID, element: taskHeader })
        : undefined
  );
  const observedTaskSessionId = createMemo(() => (isRunning() ? taskSessionId() : null));
  createEffect(observedTaskSessionId, (sessionId) => {
    const cleanups: Array<() => void> = [];

    if (sessionId && taskHeader) cleanups.push(observeSubagentCard(taskHeader, sessionId));

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });
  return (
    <div class={`chat-tool-invocation-part${isTask() ? ' tool-invocation-task' : ''}`}>
      <div
        class={`tool-invocation-header-shell${showHeaderCommandCopy() ? ' has-command-copy' : ''}${hasOnlyHeaderCommand() ? ' has-command-only-copy' : ''}`}
      >
        <button
          type="button"
          class="tool-invocation-header"
          ref={(element) => {
            taskHeader = element;
          }}
          onClick={activateHeader}
          disabled={!hasExpandableContent() && !opensServiceDetails()}
          aria-haspopup={opensServiceDetails() ? 'dialog' : undefined}
          aria-expanded={ariaBoolean(
            hasExpandableContent() && !opensServiceDetails() ? isExpanded() : undefined
          )}
          aria-controls={hasExpandableContent() && !opensServiceDetails() ? bodyId : undefined}
        >
          <ToolCallIcon
            toolName={props.tool.tool}
            statusClass={statusClass()}
            statusLabel={
              waitingForPermission()
                ? 'Waiting for permission'
                : isBackgroundLaunch() && isRunning() && !taskRetryStatus()
                  ? 'Running'
                  : isBackgroundLaunch() && statusClass() === 'tool-status-completed'
                    ? 'Completed'
                    : undefined
            }
            waiting={waitingForPermission()}
          />
          <span
            ref={headerCommandLine.ref}
            title={headerTitle() === props.title ? undefined : bashCommand()}
            class={`tool-invocation-title${taskAgentBadge() ? ' has-agent' : ''}${statusClass() === 'tool-status-running' && !isTask() ? ' shimmer-progress' : ''}`}
          >
            {/* The agent name truncates with its own ellipsis. When not even one letter
                would fit, the badge wraps onto the title's clipped second line, so the icon
                never shows alone and the title keeps its own ellipsis. */}
            <Show when={taskAgentBadge()} fallback={headerTitle()}>
              <span class="tool-invocation-title-text">{props.title}</span>
            </Show>
            <Show when={taskAgentBadge()}>
              {(badge) => (
                <span class="tool-invocation-agent" title={taskAgentLabel()}>
                  <UiIcon
                    source={badge().icon}
                    class="tool-invocation-agent-icon"
                    width={12}
                    height={12}
                  />
                  <span class="tool-invocation-agent-name">{badge().name}</span>
                </span>
              )}
            </Show>
          </span>
          <Show when={isBackgroundLaunch() && waitingForPermission() && !taskRetryStatus()}>
            <span class="tool-invocation-task-status" role="status">
              Waiting for permission
            </span>
          </Show>
          <Show when={visibleTaskUsage()}>
            {(usage) => (
              <>
                <Show when={usage().label}>
                  {(label) => (
                    <span class="tool-invocation-token-label" title={usage().title}>
                      {label()}
                    </span>
                  )}
                </Show>
                <Show when={usage().tokens}>
                  {(tokens) => (
                    <span class="tool-invocation-token-stats" title={usage().title}>
                      ↑ {formatTokenCount(tokens().input)} ↓ {formatTokenCount(tokens().output)}
                    </span>
                  )}
                </Show>
              </>
            )}
          </Show>
          <Show when={searchResultCount()}>
            {(result) => {
              const unit = () =>
                result().count === 1 && !result().truncated ? 'result' : 'results';
              const label = () =>
                `${result().count}${result().truncated ? ' or more' : ''} search ${unit()}`;
              return (
                <span class="tool-invocation-search-count" title={label()} aria-label={label()}>
                  {result().count}
                  {result().truncated ? '+' : ''} {unit()}
                </span>
              );
            }}
          </Show>
          <Show when={backgroundService()}>
            <span class="chat-background-service-status">Running</span>
          </Show>
          <Show when={!backgroundService() && completedDurationLabel()}>
            <span class="tool-invocation-duration">{completedDurationLabel()}</span>
          </Show>
          <Show when={visibleRunningDurationLabel()}>
            <span class="tool-invocation-duration" title="Elapsed time">
              {visibleRunningDurationLabel()}
            </span>
          </Show>
          <Show when={taskActivityAgeDuration()}>
            {(duration) => (
              <span class="tool-invocation-activity-age" title="Last session activity">
                last active <span class="tool-invocation-activity-time">{duration()}</span> ago
              </span>
            )}
          </Show>
          <Show when={taskRetryStatus()}>
            {(retry) => (
              <span class="tool-invocation-retry-label" role="status">
                retrying #{retry().attempt}
              </span>
            )}
          </Show>
          <Show when={isFailed() && !isExpanded()}>
            <span
              class={`tool-invocation-error-label${isAborted() ? ' is-aborted' : ''}${isPermissionRejected() || isQuestionSkipped() ? ' is-rejected' : ''}`}
            >
              {isPermissionRejected()
                ? 'rejected'
                : isQuestionSkipped()
                  ? 'skipped'
                  : isAborted()
                    ? 'aborted'
                    : 'failed'}
            </span>
          </Show>
          <Show when={hasExpandableContent() || opensServiceDetails()}>
            <UiIcon
              source={navArrowRightIcon}
              class={`tool-invocation-chevron ${isExpanded() ? 'expanded' : ''}`}
            />
          </Show>
        </button>
        <Show when={showHeaderCommandCopy()}>
          <Show when={headerCommandLine.clipped()}>
            <OpenTextIconButton
              content={bashCommand()}
              title={`${props.title} (command)`}
              label="command"
              language="shellscript"
            />
          </Show>
          <CopyIconButton text={bashCommand()} label="command" />
        </Show>
      </div>
      <Show when={isExpanded()}>
        <div
          id={bodyId}
          class="tool-invocation-detail animate-fade-in"
          aria-busy={ariaBoolean(props.detailLoading)}
        >
          <Show when={props.detailLoading}>
            <span role="status">Loading tool details…</span>
          </Show>
          <Show when={props.detailError}>
            <div role="alert">
              {props.detailError}{' '}
              <button type="button" onClick={props.retryDetails}>
                Retry
              </button>
            </div>
          </Show>
          <Show when={!props.detailLoading && !props.detailError}>
            <Show
              when={isBash() && bashCommand()}
              fallback={
                <StructuredToolCard
                  actions={
                    <Show
                      keyed
                      when={
                        isTask() &&
                        props.state.status === 'running' &&
                        props.tool.sessionID === appState.activeSessionId &&
                        !appState.sessions.find(
                          (session) => session.id === appState.activeSessionId
                        )?.parentID &&
                        taskSessionId()
                      }
                    >
                      {(sessionId) => <ChildTaskControls sessionId={sessionId} />}
                    </Show>
                  }
                  inputEntries={detailInputEntries()}
                  valueLanguages={isCodeMode() ? CODE_MODE_VALUE_LANGUAGES : undefined}
                  unclampCode={isCodeModeActive()}
                  details={
                    <Show when={codeModeCalls().length > 0}>
                      <CodeModeToolCalls calls={codeModeCalls()} toolTitle={props.title} />
                    </Show>
                  }
                  result={structuredResult()}
                  onOpenPath={openGenericToolFile}
                  toolTitle={props.title}
                  previewMarkdown={isTask()}
                />
              }
            >
              <div class="terminal-command-card">
                <Show when={showBashCommandRow()}>
                  <TerminalCommandRow command={bashCommand()} title={props.title} />
                </Show>
                <Show when={props.state.status === 'completed'}>
                  <div class="terminal-command-row terminal-command-row-output">
                    <Show
                      when={!bashOutputIsEmpty()}
                      fallback={
                        <pre class="terminal-command-text terminal-command-output terminal-command-output-empty">
                          {bashOutput()}
                        </pre>
                      }
                    >
                      <ClampedToolText
                        content={props.fullOutput}
                        title={`${props.title} (output)`}
                        class="terminal-command-text terminal-command-output"
                      />
                    </Show>
                  </div>
                </Show>
                <Show when={props.state.status === 'running' && !isBlank(props.runningOutput)}>
                  <div class="terminal-command-row terminal-command-row-output">
                    <LiveTerminalOutput content={props.runningOutput} />
                  </div>
                </Show>
                <Show when={isAwaitingBashOutput()}>
                  <div class="terminal-command-row terminal-command-row-output">
                    <pre
                      class="terminal-command-text terminal-command-output terminal-command-output-empty terminal-command-output-waiting"
                      role="status"
                    >
                      Waiting for output…
                    </pre>
                  </div>
                </Show>
                <Show when={props.state.status === 'error'}>
                  <div
                    class={`terminal-command-row terminal-command-row-output terminal-command-row-error${isAborted() ? ' is-aborted' : ''}`}
                  >
                    <ClampedToolText
                      content={errorText()}
                      title={`${props.title} (error)`}
                      language="plaintext"
                      class={`terminal-command-text terminal-command-output tool-invocation-error${isAborted() ? ' is-aborted' : ''}`}
                      role="alert"
                    />
                  </div>
                </Show>
              </div>
            </Show>
            <Show when={isRunning() && !isBash()}>
              <Show when={isTask()} fallback={<div class="tool-invocation-running">Running…</div>}>
                <button
                  type="button"
                  class={`tool-invocation-running tool-invocation-subagent-running${taskRetryStatus() ? ' is-retrying' : ''}`}
                  onClick={openTaskSession}
                  disabled={!taskSessionId()}
                  aria-live="polite"
                  title={taskSessionId() ? 'Open subagent session' : undefined}
                >
                  <UiIcon
                    source={hourglassIcon}
                    class="tool-invocation-working-icon"
                    width="12"
                    height="12"
                    aria-hidden="true"
                  />
                  <span class="tool-invocation-running-copy">
                    <strong class="tool-invocation-running-label">
                      {taskRetryStatus()
                        ? `${taskAgentLabel()} is retrying`
                        : `${taskAgentLabel()} is working`}
                    </strong>
                    <span class="tool-invocation-running-detail">
                      <Show
                        when={taskRetryStatus()}
                        fallback="Results will appear here when ready."
                      >
                        {(retry) => (
                          <>
                            Attempt {retry().attempt} · {retry().message}
                          </>
                        )}
                      </Show>
                    </span>
                  </span>
                </button>
              </Show>
            </Show>
            <Show when={taskSessionId() && !isRunning()}>
              <button
                type="button"
                class="tool-invocation-running tool-invocation-subagent-running tool-invocation-subagent-link"
                onClick={openTaskSession}
                title="Open subagent session"
              >
                <UiIcon source={navArrowRightIcon} width="12" height="12" aria-hidden="true" />
                <span class="tool-invocation-running-copy">
                  <strong class="tool-invocation-running-label">Open subagent session</strong>
                </span>
              </button>
            </Show>
          </Show>
        </div>
      </Show>
    </div>
  );
}

/**
 * The command always occupies exactly one row - it is a label for the output
 * below it, not something to read in full here. Copy is the escape hatch, so
 * an ellipsized command is still recoverable in one click.
 */
function TerminalCommandRow(props: { command: string; title: string }) {
  const line = createLineOverflow(() => props.command);
  return (
    <div class="terminal-command-row terminal-command-row-input">
      <span class="terminal-command-prompt" aria-hidden="true">
        $
      </span>
      <pre ref={line.ref} class="terminal-command-text terminal-command-single-line">
        {props.command}
      </pre>
      <Show when={line.clipped()}>
        <OpenTextIconButton
          content={props.command}
          title={`${props.title} (command)`}
          label="command"
          language="shellscript"
        />
      </Show>
      <CopyIconButton text={props.command} label="command" />
    </div>
  );
}

function LiveTerminalOutput(props: { content: string }) {
  let viewportRef: HTMLDivElement | undefined;
  let contentRef: HTMLPreElement | undefined;

  const scrollToBottom = () => {
    if (!viewportRef) return;
    const bottom = Math.max(0, viewportRef.scrollHeight - viewportRef.clientHeight);
    if (Math.abs(viewportRef.scrollTop - bottom) <= 1) return;
    viewportRef.scrollTop = bottom;
  };

  createEffect(
    () => props.content,
    () => {
      queueMicrotask(scrollToBottom);
    }
  );

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    if (!contentRef || globalThis.ResizeObserver === undefined)
      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    const observer = new ResizeObserver(scrollToBottom);
    observer.observe(contentRef);
    cleanups.push(() => observer.disconnect());

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  return (
    <div
      ref={(el) => (viewportRef = el)}
      class="terminal-command-output-viewport"
      role="log"
      aria-label="Live command output"
      aria-live="polite"
    >
      <pre ref={(el) => (contentRef = el)} class="terminal-command-text terminal-command-output">
        {props.content}
      </pre>
    </div>
  );
}

const CODE_MODE_VALUE_LANGUAGES = { code: 'javascript' } as const;

const CODE_MODE_CALL_STATUS_LABELS: Record<CodeModeToolCall['status'], string> = {
  running: 'Running',
  completed: 'Completed',
  error: 'Failed',
  interrupted: 'Interrupted',
};

/**
 * Nested calls read like a call log: one line each, `tool(args)`, so a script
 * that makes several calls stays scannable. Arguments that do not fit open in
 * an editor tab rather than expanding in place.
 */
function CodeModeToolCalls(props: { calls: CodeModeToolCall[]; toolTitle: string }) {
  const visibleCalls = () => props.calls.slice(0, CODE_MODE_VISIBLE_CALLS);
  const hiddenCount = () => Math.max(0, props.calls.length - CODE_MODE_VISIBLE_CALLS);
  const allCallsJson = () =>
    JSON.stringify(
      props.calls.map((call) => ({ tool: call.tool, status: call.status, input: call.input })),
      null,
      2
    );

  return (
    <div class="structured-tool-row code-mode-tool-calls-row">
      <span class="structured-tool-label">calls</span>
      <ol class="code-mode-tool-calls" aria-label="Code Mode tool calls">
        {/* Calls have no IDs; OpenCode reports them in start order. Keep rows mounted by position. */}
        <For keyed={false} each={visibleCalls()}>
          {(call) => {
            const args = () => formatCodeModeCallArgs(call().input);
            const argsJson = () => JSON.stringify(call().input, null, 2);
            // Unlike the signature, this keeps line breaks, which one line hides.
            const line = createLineOverflow(() =>
              getVisibleInputEntries(call().input)
                .map(([, value]) => (isString(value) ? value.trim() : JSON.stringify(value)))
                .join(' ')
            );
            return (
              <li class="code-mode-tool-call" data-status={call().status}>
                <ToolCallIcon
                  toolName={call().tool}
                  statusClass={
                    call().status === 'interrupted'
                      ? 'tool-status-aborted'
                      : `tool-status-${call().status}`
                  }
                  statusLabel={CODE_MODE_CALL_STATUS_LABELS[call().status]}
                />
                <span
                  ref={line.ref}
                  class="code-mode-tool-call-signature"
                  title={`${call().tool}(${args()})`}
                >
                  <span
                    class={`code-mode-tool-call-name${call().status === 'running' ? ' shimmer-progress' : ''}`}
                  >
                    {call().tool}
                  </span>
                  <span class="code-mode-tool-call-args">({args()})</span>
                </span>
                <Show when={args()}>
                  <Show when={line.clipped()}>
                    <OpenTextIconButton
                      content={argsJson()}
                      title={`${call().tool} (input)`}
                      label={`${call().tool} input`}
                      language="json"
                    />
                  </Show>
                  <CopyIconButton text={argsJson()} label={`${call().tool} input`} />
                </Show>
              </li>
            );
          }}
        </For>
        <Show when={hiddenCount() > 0}>
          <li class="code-mode-tool-call code-mode-tool-call-more">
            <span class="code-mode-tool-call-signature">
              {`+${hiddenCount()} more ${hiddenCount() === 1 ? 'call' : 'calls'}`}
            </span>
            <OpenTextIconButton
              content={allCallsJson()}
              title={`${props.toolTitle} (calls)`}
              label="all calls"
              language="json"
            />
          </li>
        </Show>
      </ol>
    </div>
  );
}

function StructuredToolCard(props: {
  actions?: JSX.Element;
  details?: JSX.Element;
  inputEntries: Array<[string, unknown]>;
  /** Input keys whose block values are code, mapped to their highlight language. */
  valueLanguages?: Readonly<Record<string, string>>;
  /** Shows `valueLanguages` code in full instead of clamped. */
  unclampCode?: boolean;
  result: StructuredToolResult | null;
  onOpenPath: (path: string) => void;
  /** Prefixes editor-tab titles so an opened value says which tool it came from. */
  toolTitle: string;
  previewMarkdown?: boolean;
}) {
  const promptEntry = () => props.inputEntries.find(([key]) => key === 'prompt') || null;
  const nonPromptEntries = () => props.inputEntries.filter(([key]) => key !== 'prompt');

  return (
    <div class="structured-tool-card">
      {props.actions}
      <For each={nonPromptEntries()}>
        {([key, value]) => {
          // valueLanguages derives from deferred detail state, so read it in JSX.
          const codeLanguage = () => (isString(value) ? props.valueLanguages?.[key] : undefined);
          const blockValue = shouldShowStructuredToolValueAsBlock(key, value);
          return (
            <div class="structured-tool-row">
              <span class="structured-tool-label">{key}</span>
              {codeLanguage() ? (
                <ClampedToolText
                  content={formatExpandedValue(key, value)}
                  title={`${props.toolTitle} (${key})`}
                  language={codeLanguage()}
                  highlight
                  unclamped={props.unclampCode}
                  class="structured-tool-value structured-tool-value-code"
                />
              ) : isPathKey(key) && isString(value) ? (
                <a
                  href="#"
                  class="file-path-link structured-tool-value"
                  onClick={(e) => {
                    e.preventDefault();
                    props.onOpenPath(String(value));
                  }}
                >
                  {formatDisplayPath(String(value), appState.editorContext.workspacePath)}
                </a>
              ) : blockValue ? (
                <ClampedToolText
                  content={formatExpandedValue(key, value)}
                  title={`${props.toolTitle} (${key})`}
                  class="structured-tool-value"
                />
              ) : (
                <StructuredToolValueLine
                  content={formatExpandedValue(key, value)}
                  title={`${props.toolTitle} (${key})`}
                  label={key}
                />
              )}
            </div>
          );
        }}
      </For>
      <Show when={promptEntry()}>
        {(entry) => (
          <div class="structured-tool-row">
            <span class="structured-tool-label">{entry()[0]}</span>
            <ClampedToolText
              content={formatExpandedValue(entry()[0], entry()[1])}
              title={`${props.toolTitle} (${entry()[0]})`}
              view={props.previewMarkdown ? 'markdown-preview' : undefined}
              class="structured-tool-value"
            />
          </div>
        )}
      </Show>
      {props.details}
      <Show when={props.result}>
        {(result) => (
          <div
            class={`structured-tool-row structured-tool-row-result${result().status ? ` structured-tool-row-${result().status}` : ''}`}
          >
            <span class="structured-tool-label">{result().label}</span>
            <ClampedToolText
              content={result().value}
              title={`${props.toolTitle} (${result().label})`}
              language={result().status ? 'plaintext' : result().language}
              highlight={!result().status && !!result().language}
              view={props.previewMarkdown && !result().status ? 'markdown-preview' : undefined}
              class={`structured-tool-value structured-tool-value-result${
                result().status
                  ? ` tool-invocation-error${result().status === 'aborted' ? ' is-aborted' : ''}`
                  : ''
              }`}
            />
          </div>
        )}
      </Show>
    </div>
  );
}

/**
 * Scalar inputs are identifiers, not prose: one line each, with copy so an
 * ellipsized tail is still recoverable.
 */
function StructuredToolValueLine(props: { content: string; title: string; label: string }) {
  const line = createLineOverflow(() => props.content);
  return (
    <div class="structured-tool-value-line">
      <pre ref={line.ref} class="structured-tool-value structured-tool-value-single">
        {props.content}
      </pre>
      <Show when={line.clipped()}>
        <OpenTextIconButton
          content={props.content}
          title={props.title}
          label={props.label}
          language="plaintext"
        />
      </Show>
      <CopyIconButton text={props.content} label={props.label} />
    </div>
  );
}

function shouldShowStructuredToolValueAsBlock<T>(key: string, value: T): boolean {
  if (isPathKey(key)) return false;
  if (isString(value)) {
    if (key === 'pattern' && !value.includes('\n')) return false;
    return value.includes('\n') || value.length > 100;
  }
  return asRecord(value) !== null || Array.isArray(value);
}

function formatExpandedValue<T>(key: string, value: T): string {
  if (isString(value)) {
    return key === 'command'
      ? formatCommandDisplay(value, appState.editorContext.workspacePath)
      : value;
  }
  if (isNumber(value) || isBoolean(value)) return String(value);
  return JSON.stringify(value, null, 2);
}
