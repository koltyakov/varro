import type { FileChange, FileChangeKind } from '../../lib/tool-file-change';
import type { MessageEntry, ToolPart } from '../../types';
import { getAppliedFileChanges, getStepFileChanges } from '../../lib/tool-file-change';
import {
  formatDisplayPath,
  getLeafPathName,
  getWorkspaceRelativePath,
  isAbsolutePath,
  normalizePath,
} from '../../lib/path-display';
import { normalizeWorkspaceIdentity } from '../../../shared/workspace-path';
import { getToolKind, isApplyPatchTool, isStepFilesTool } from '../../../shared/tool-normalization';
import { getExplicitTaskSessionId } from '../../lib/task-session';
import { isPendingComposerMessage } from '../../lib/message-steering';
import { parseUserMessageContent } from '../../lib/user-message-content';

/** The parts of an applied change that the list merges. Previews are not kept. */
export type ChatFileChange = Pick<
  FileChange,
  'kind' | 'kindUnknown' | 'additions' | 'deletions' | 'countsUnknown' | 'written'
>;

/** One recorded use of a file in one message: an attachment or an applied change. */
export type ChatFileEvent = {
  messageId: string;
  path: string;
  /** Folder that a relative `path` was recorded against, when the message says. */
  base?: string;
  time: number;
  /** First selected line, when an attachment was a selection. */
  line?: number;
  change?: ChatFileChange;
};

/**
 * The net status of a file that this chat changed. `kind` is absent when only the path was recorded,
 * such as for files that a shell command changed. Counts are absent unless every change of the file
 * recorded them.
 */
export type ChatFileStatus = {
  kind?: FileChangeKind;
  additions?: number;
  deletions?: number;
};

export type ChatFile = {
  key: string;
  /** Exact path to open: the recorded absolute path, or a relative one joined to its folder. */
  target: string;
  displayPath: string;
  name: string;
  dir: string;
  attached: boolean;
  /** Absolute and outside the chat's project folder. Unknown folders never count as outside. */
  outside: boolean;
  /** Present when the chat changed the file. */
  status?: ChatFileStatus;
  /** Newest attachment or change. */
  time: number;
  /** First selected line of the latest attachment, when it was a selection. */
  line?: number;
};

function toolTime(state: ToolPart['state'], fallback: number) {
  if (state.status === 'pending') return fallback;
  const end = 'end' in state.time ? state.time.end : 0;
  return end || state.time.start || fallback;
}

function eventChange(change: FileChange): ChatFileChange {
  const { kind, kindUnknown, additions, deletions, countsUnknown, written } = change;
  return { kind, kindUnknown, additions, deletions, countsUnknown, written };
}

/**
 * Files attached to this session's prompts and files its own tools changed. Reads are not changes,
 * and tools of subagents run in child sessions that are not part of this transcript. Only applied
 * changes count, so rejected or failed calls do not name files that were never changed.
 */
export function getChatFileEvents(
  messages: readonly MessageEntry[],
  sessionId: string
): ChatFileEvent[] {
  const events: ChatFileEvent[] = [];
  for (const { info, parts } of messages) {
    if (info.sessionID !== sessionId) continue;
    const created = info.time.created;
    if (info.role === 'user') {
      if (isPendingComposerMessage(info)) continue;
      const parsed = parseUserMessageContent(parts);
      for (const attachment of parsed.attachments) {
        if (
          attachment.type === 'file-reference' &&
          !attachment.isDirectory &&
          !attachment.database
        ) {
          events.push({ messageId: info.id, path: attachment.path, time: created });
        } else if (attachment.type === 'file-selection') {
          const lines = attachment.lineRanges
            .map((range) => range.startLine)
            .filter((line) => line > 0);
          events.push({
            messageId: info.id,
            path: attachment.filename,
            time: created,
            line: lines.length ? Math.min(...lines) : undefined,
          });
        }
      }
      // Pasted text, images, and PDFs have no workspace path; mentioned files record their source.
      for (const part of parsed.fileParts) {
        if (part.source?.type !== 'file' || !part.source.path) continue;
        if (part.mime === 'application/x-directory') continue;
        events.push({ messageId: info.id, path: part.source.path, time: created });
      }
      continue;
    }

    const cwd = info.path?.cwd || undefined;
    for (const part of parts) {
      if (part.type !== 'tool') continue;
      const { tool, state } = part;
      const time = toolTime(state, created);
      if (isStepFilesTool(tool)) {
        // A shell command named these files. The step records only their paths, not how they changed.
        for (const change of getStepFileChanges(tool, state)?.matched ?? []) {
          if (change.isSummary) continue;
          events.push({
            messageId: info.id,
            path: change.toPath || change.path,
            base: cwd,
            time,
            change: { kind: 'edited', kindUnknown: true, countsUnknown: true },
          });
        }
        continue;
      }
      if (getToolKind(tool) === 'read') continue;
      // V1 reports completed patches relative to the project root, not the session directory.
      const base =
        state.status === 'completed' && isApplyPatchTool(tool) && info.path?.root
          ? info.path.root
          : cwd;
      const changes = getAppliedFileChanges(
        tool,
        state,
        (change, path) =>
          getChatFileKey(change.toPath || change.path, base) === getChatFileKey(path, base)
      );
      for (const change of changes) {
        events.push({
          messageId: info.id,
          path: change.toPath || change.path,
          base,
          time,
          change: eventChange(change),
        });
      }
    }
  }
  return events;
}

/**
 * Subagent sessions that this session's messages launched, by message. Only the session a call
 * names counts; sessions are never inferred from titles or order.
 */
export function getChatFileSessionLinks(
  messages: readonly MessageEntry[],
  sessionId: string
): Map<string, string[]> {
  const links = new Map<string, string[]>();
  for (const { info, parts } of messages) {
    if (info.sessionID !== sessionId || info.role !== 'assistant') continue;
    const ids = new Set<string>();
    for (const part of parts) {
      if (part.type !== 'tool') continue;
      const id = getExplicitTaskSessionId(part);
      if (id && id !== sessionId) ids.add(id);
    }
    if (ids.size) links.set(info.id, [...ids]);
  }
  return links;
}

/** Removes `.` and `..` segments so a relative path cannot hide that it leaves its folder. */
function collapseDotSegments(path: string) {
  const root = /^(?:[A-Za-z]:)?\/*/.exec(path)?.[0] ?? '';
  const segments: string[] = [];
  for (const segment of path.slice(root.length).split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..' && segments.length && segments.at(-1) !== '..') segments.pop();
    else if (segment !== '..' || !root) segments.push(segment);
  }
  return `${root}${segments.join('/')}`;
}

/**
 * The exact path to open. A recorded absolute path is kept as written; a relative one is joined to
 * the folder it was recorded against.
 */
export function resolveChatFileTarget(path: string, base: string | null | undefined): string {
  const trimmed = path.trim();
  if (!trimmed || isAbsolutePath(trimmed)) return trimmed;
  const relative = normalizePath(trimmed).replace(/^(?:\.\/)+/, '');
  if (!base) return relative;
  return collapseDotSegments(`${normalizePath(base).replace(/\/+$/, '')}/${relative}`);
}

function getChatFileKey(path: string, base: string | null | undefined) {
  const resolved = collapseDotSegments(normalizePath(resolveChatFileTarget(path, base)));
  return normalizeWorkspaceIdentity(resolved) ?? resolved;
}

/**
 * Merges one more change into a file's status, like the changed-files list does: a file that is new
 * to the chat stays new, a deletion wins until the file is changed again, and counts add up only
 * while every change recorded them.
 */
function mergeStatus(existing: ChatFileStatus | undefined, change: ChatFileChange): ChatFileStatus {
  const countsUnknown =
    change.countsUnknown || (change.additions === undefined && change.deletions === undefined);
  const counts = (status: ChatFileStatus): ChatFileStatus => {
    if (change.written && status.kind === 'added') {
      // Nothing of the file predates this chat, so its latest whole content is the net change.
      return { ...status, additions: change.written.lines, deletions: 0 };
    }
    if (countsUnknown || (existing && existing.additions === undefined)) {
      const { additions: _additions, deletions: _deletions, ...rest } = status;
      return rest;
    }
    return {
      ...status,
      additions: (existing?.additions ?? 0) + (change.additions ?? 0),
      deletions: (existing?.deletions ?? 0) + (change.deletions ?? 0),
    };
  };
  if (!existing) return counts({ kind: change.kindUnknown ? undefined : change.kind });
  let kind = existing.kind;
  if (kind === undefined) {
    if (!change.kindUnknown) kind = change.kind;
  } else if (kind === 'removed') {
    // The file existed before the chat. Only a known change shows that it exists again.
    if (change.kind !== 'removed' && (!change.kindUnknown || change.written)) kind = 'edited';
  } else if (change.kind === 'removed' && !change.kindUnknown) {
    kind = 'removed';
  } else if (kind !== 'added' && !change.kindUnknown) {
    kind = change.kind;
  }
  return counts({ kind });
}

/**
 * One row per file, attached files first and then files that the chat changed, each newest first.
 * A changed attachment stays with the attached files and shows how it changed.
 */
export function getChatFiles(
  events: readonly ChatFileEvent[],
  directory: string | null | undefined
): ChatFile[] {
  const files = new Map<
    string,
    {
      target: string;
      attached: boolean;
      status?: ChatFileStatus;
      time: number;
      attachedTime: number;
      line?: number;
    }
  >();
  // Statuses merge oldest first; history pages arrive newest first.
  const ordered = events
    .map((event, index) => ({ event, index }))
    .toSorted((left, right) => left.event.time - right.event.time || left.index - right.index);
  for (const { event } of ordered) {
    const target = resolveChatFileTarget(event.path, event.base || directory);
    if (!target || /[\\/]$/.test(target)) continue;
    const key = getChatFileKey(target, null);
    let file = files.get(key);
    if (!file) {
      file = { target, attached: false, time: -Infinity, attachedTime: -Infinity };
      files.set(key, file);
    }
    // The newest recording names the file to open.
    file.target = target;
    file.time = Math.max(file.time, event.time);
    if (event.change) {
      file.status = mergeStatus(file.status, event.change);
    } else {
      file.attached = true;
      if (event.time >= file.attachedTime) {
        file.attachedTime = event.time;
        file.line = event.line;
      }
    }
  }
  const project = directory ? normalizePath(directory) : null;
  return [...files.entries()]
    .map(([key, file]): ChatFile => {
      const normalized = collapseDotSegments(normalizePath(file.target));
      // Decide from the path itself: the shown path hides the folders of files outside the project.
      const outside =
        !!project &&
        isAbsolutePath(normalized) &&
        getWorkspaceRelativePath(normalized, project) === null;
      const displayPath = formatDisplayPath(normalized, directory);
      const name = getLeafPathName(displayPath);
      return {
        key,
        target: file.target,
        displayPath,
        name,
        dir: displayPath.endsWith(name)
          ? displayPath.slice(0, displayPath.length - name.length)
          : '',
        attached: file.attached,
        outside,
        status: file.status,
        time: file.time,
        line: file.line,
      };
    })
    .toSorted(
      (left, right) =>
        Number(right.attached) - Number(left.attached) ||
        right.time - left.time ||
        left.displayPath.localeCompare(right.displayPath)
    );
}

export function filterChatFiles(files: readonly ChatFile[], query: string): ChatFile[] {
  const needle = query.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!needle) return [...files];
  return files.filter(
    (file) =>
      file.displayPath.toLowerCase().includes(needle) || file.target.toLowerCase().includes(needle)
  );
}
