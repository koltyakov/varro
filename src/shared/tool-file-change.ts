import type { FileDiff, Part, ToolPart, ToolState } from './opencode-types';
import type { SessionStepComparison, SessionStepCoverage, SessionStepFiles } from './protocol';
import { getWorkspaceRelativePath, isAbsolutePath, normalizePath } from './path-display';
import { normalizeWorkspaceIdentity } from './workspace-path';
import {
  getToolKind,
  isApplyPatchTool,
  isStepFilesTool,
  normalizeToolName,
  type ToolKind,
} from './tool-normalization';
import { asRecord, isNumber, isObject, isRecord, isString, type UnknownRecord } from './type-utils';

export type FileChangeKind = 'added' | 'edited' | 'removed' | 'moved';

export type FileChange = {
  kind: FileChangeKind;
  path: string;
  fromPath?: string;
  toPath?: string;
  before?: string;
  after?: string;
  patch?: string;
  patchFormat?: 'headerless' | 'unified';
  additions?: number;
  deletions?: number;
  previewStatus?: 'unavailable' | 'truncated';
  previewMessage?: string;
  isSummary?: boolean;
  /** Only the path was recorded, so `kind` is a placeholder. */
  kindUnknown?: boolean;
  /** An applied change has no line counts, so any total that includes this file is incomplete. */
  countsUnknown?: boolean;
  /**
   * Set when a tool replaced the whole file, which reports neither a status nor line counts.
   * `existed` is absent until the tool's result says whether the file was there before.
   */
  written?: { lines: number; existed?: boolean };
  dedupeKey: string;
};

type MetadataFileChange = {
  change: FileChange;
  fallbackKind: boolean;
};

type PatchSection = {
  operation: 'add' | 'update' | 'delete';
  path: string;
  movePath?: string;
  lines: string[];
  bytes: number;
  lineCount: number;
  additions: number;
  deletions: number;
  previewMessage?: string;
};

type BoundedTextMeasurement = {
  bytes: number;
  lines: number;
  exceeded: 'bytes' | 'lines' | null;
};

const PRIMARY_PATH_KEYS = [
  'file_path',
  'filePath',
  'filepath',
  'relativePath',
  'path',
  'file',
  'filename',
];
const SOURCE_PATH_KEYS = [
  'from_path',
  'fromPath',
  'old_path',
  'oldPath',
  'source_path',
  'sourcePath',
  'source',
  'src',
];
const TARGET_PATH_KEYS = [
  'to_path',
  'toPath',
  'new_path',
  'newPath',
  'movePath',
  'move_path',
  'target_path',
  'targetPath',
  'destination_path',
  'destinationPath',
  'destination',
  'dest',
];
const OPERATION_KEYS = ['operation', 'action', 'changeType', 'change_type', 'status', 'type'];
const WHOLE_FILE_WRITE_TOOLS = new Set(['write', 'file_write']);
// These reject folders, so an applied change names a file even without an extension or line counts.
// A step that used only these changed files only through its reported edits.
const REPORTED_CHANGE_TOOL_KINDS: ReadonlySet<ToolKind> = new Set([
  'edit',
  'read',
  'search',
  'todo',
  'question',
  'skill',
]);
const FILE_CONTENT_TOOLS = new Set([
  ...WHOLE_FILE_WRITE_TOOLS,
  'edit',
  'file_edit',
  'apply_patch',
  'patch',
]);
const MAX_LAYOUT_CONTENT_SCAN_CHARS = 256 * 1024;
const MAX_PATCH_FILE_CHANGES = 64;
const FILE_EDITS_OMITTED_MESSAGE = `Additional file edits were omitted after ${MAX_PATCH_FILE_CHANGES} files`;
const MAX_MODEL_PATCH_BYTES = 1024 * 1024;
const MAX_MODEL_PATCH_LINES = 10_000;
const MAX_PATCH_SECTION_BYTES = 256 * 1024;
const MAX_PATCH_SECTION_LINES = 2_000;
const MAX_STORED_PATCH_BYTES = 512 * 1024;
const MAX_STORED_PATCH_LINES = 4_000;

function looksLikePath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return false;
  if (/^[^\s/\\]+\.[^\s/\\]+$/.test(trimmed) && !trimmed.startsWith('.')) return false;
  return (
    /[\\/]/.test(trimmed) ||
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    /^\.\.?(?:[\\/]|$)/.test(trimmed) ||
    /\.[A-Za-z0-9]{1,12}$/.test(trimmed)
  );
}

function stripPathWrapping(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('`') && trimmed.endsWith('`')) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseTitleFileChange(title: string): Omit<FileChange, 'dedupeKey'> | null {
  const trimmed = title.trim();
  if (!trimmed) return null;

  const movedMatch = trimmed.match(/^(moved|renamed)\s+(.+?)\s*(?:->|→)\s*(.+)$/i);
  if (movedMatch) {
    const fromPath = stripPathWrapping(movedMatch[2]!);
    const toPath = stripPathWrapping(movedMatch[3]!);
    if (!looksLikePath(fromPath) || !looksLikePath(toPath)) return null;
    return { kind: 'moved', path: toPath, fromPath, toPath };
  }

  const basicMatch = trimmed.match(
    /^(added|created|edited|updated|modified|removed|deleted)\s+(.+)$/i
  );
  if (!basicMatch) return null;

  const action = basicMatch[1]!.toLowerCase();
  const path = stripPathWrapping(basicMatch[2]!);
  if (!looksLikePath(path)) return null;

  return {
    kind:
      action === 'added' || action === 'created'
        ? 'added'
        : action === 'removed' || action === 'deleted'
          ? 'removed'
          : 'edited',
    path,
  };
}

function firstString(source: UnknownRecord, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = source[key];
    if (isString(value) && value.length > 0) return value;
  }
  return undefined;
}

function numberValue(source: UnknownRecord, key: string): number | undefined {
  const value = source[key];
  return isNumber(value) && Number.isFinite(value) ? value : undefined;
}

function stringValue(source: UnknownRecord, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = source[key];
    if (isString(value)) return value;
  }
  return undefined;
}

function withDedupeKey(change: Omit<FileChange, 'dedupeKey'>): FileChange {
  const result: FileChange = {
    kind: change.kind,
    path: change.path,
    dedupeKey: change.isSummary
      ? `summary:${change.previewMessage || 'truncated'}`
      : change.kind === 'moved'
        ? `moved:${normalizePath(change.fromPath || '')}->${normalizePath(change.toPath || change.path)}`
        : `${change.kind}:${normalizePath(change.path)}`,
  };
  if (change.fromPath !== undefined) result.fromPath = change.fromPath;
  if (change.toPath !== undefined) result.toPath = change.toPath;
  if (change.before !== undefined) result.before = change.before;
  if (change.after !== undefined) result.after = change.after;
  if (change.patch !== undefined) result.patch = change.patch;
  if (change.patchFormat !== undefined) result.patchFormat = change.patchFormat;
  if (change.additions !== undefined) result.additions = change.additions;
  if (change.deletions !== undefined) result.deletions = change.deletions;
  if (change.previewStatus !== undefined) result.previewStatus = change.previewStatus;
  if (change.previewMessage !== undefined) result.previewMessage = change.previewMessage;
  if (change.isSummary !== undefined) result.isSummary = change.isSummary;
  if (change.written !== undefined) result.written = change.written;
  return result;
}

export function isToolFileRead(toolName: string): boolean {
  return getToolKind(toolName) === 'read';
}

export function getToolReadPath(toolName: string, toolState: ToolState): string | null {
  if (!isToolFileRead(toolName)) return null;
  // SAFETY: The surrounding shape or discriminator check establishes the UnknownRecord contract used below.
  const input = (toolState.input || {}) as UnknownRecord;
  return firstString(input, PRIMARY_PATH_KEYS) || null;
}

function getToolMetadata(toolState: ToolState): UnknownRecord | undefined {
  if (
    toolState.status === 'completed' ||
    toolState.status === 'running' ||
    toolState.status === 'error'
  ) {
    return toolState.metadata;
  }
  return undefined;
}

function kindFromText(value: string | undefined): FileChangeKind | null {
  if (!value) return null;
  const normalized = value.toLowerCase();
  if (/(?:^|\b)(move|moved|rename|renamed)(?:\b|$)/.test(normalized)) return 'moved';
  if (/(?:^|\b)(delete|deleted|remove|removed|unlink)(?:\b|$)/.test(normalized)) return 'removed';
  if (/(?:^|\b)(create|created|add|added)(?:\b|$)/.test(normalized)) return 'added';
  if (
    /(?:^|\b)(edit|edited|update|updated|modify|modified|write|wrote|replace|insert|patch)(?:\b|$)/.test(
      normalized
    )
  ) {
    return 'edited';
  }
  return null;
}

const toolFileChangeCache = new WeakMap<ToolState, FileChange | null>();
const toolFileChangesCache = new WeakMap<ToolState, FileChange[]>();

/** The files of a `STEP_FILES_TOOL` part. Snapshot content is present only in its loaded details. */
export type StepFileChanges = {
  /** Files that one of the step's shell commands names. */
  matched: FileChange[];
  /** Files that changed during the step for an unknown reason, up to the display limit. */
  others: FileChange[];
  otherCount: number;
};

const stepFileChangesCache = new WeakMap<ToolState, StepFileChanges>();

export function getStepFileChanges(toolName: string, toolState: ToolState): StepFileChanges | null {
  if (!isStepFilesTool(toolName)) return null;
  const cached = stepFileChangesCache.get(toolState);
  if (cached) return cached;
  const record = asRecord(getToolMetadata(toolState)?.stepFiles) ?? {};
  const read = (key: 'matched' | 'others') =>
    limitFileChanges(
      fileChangesFromMetadataFiles({ files: record[key] }, 'edited').map((entry) => entry.change)
    );
  const others = read('others').filter((change) => !change.isSummary);
  const result = {
    matched: read('matched'),
    others,
    otherCount: Math.max(others.length, numberValue(record, 'otherCount') ?? 0),
  };
  stepFileChangesCache.set(toolState, result);
  return result;
}

export function getToolFileChange(toolName: string, toolState: ToolState): FileChange | null {
  const cached = toolFileChangeCache.get(toolState);
  if (cached !== undefined) return cached;

  const result =
    getToolFileChanges(toolName, toolState).find((change) => !change.isSummary) || null;
  toolFileChangeCache.set(toolState, result);
  return result;
}

export function getToolFileChanges(toolName: string, toolState: ToolState): FileChange[] {
  const cached = toolFileChangesCache.get(toolState);
  if (cached !== undefined) return cached;

  let result = computeToolFileChanges(toolName, toolState);
  // A deferred summary may predate the write result. Resolve the kind for
  // previews and totals, but keep the running card's dedupe key.
  const change = result[0];
  if (result.length === 1 && change?.written && toolState.status === 'completed') {
    const existed = change.written.existed ?? getWriteTargetExisted(toolState);
    if (existed === false) {
      result = [
        {
          ...change,
          kind: 'added',
          written: { ...change.written, existed },
          additions: change.additions ?? change.written.lines,
          deletions: change.deletions ?? 0,
        },
      ];
    } else if (existed && change.written.existed === undefined) {
      result = [{ ...change, written: { ...change.written, existed } }];
    }
  }
  toolFileChangesCache.set(toolState, result);
  toolFileChangeCache.set(toolState, result.find((item) => !item.isSummary) || null);
  return result;
}

export function getToolFileChangeSignature(toolName: string, toolState: ToolState): string | null {
  const changes = getToolFileChanges(toolName, toolState);
  if (changes.length === 0) return null;
  return changes.map((change) => change.dedupeKey).join('|');
}

export function getToolInlineFileChangesLayoutSignature(
  toolName: string,
  toolState: ToolState
): string | null {
  const changes = getToolFileChanges(toolName, toolState);
  const hasPreviewContent = changes.some(
    (change) =>
      change.patch !== undefined ||
      change.before !== undefined ||
      change.after !== undefined ||
      change.previewStatus !== undefined
  );
  if (!hasPreviewContent) return null;

  return changes
    .map((change) => {
      const contentSignature =
        change.previewStatus !== undefined
          ? `preview:${change.previewStatus}:${change.previewMessage ?? ''}`
          : change.patch !== undefined
            ? `patch:${getLayoutContentSignature(change.patch)}`
            : change.before !== undefined || change.after !== undefined
              ? `snapshots:${getLayoutContentSignature(change.before ?? '')}:${getLayoutContentSignature(change.after ?? '')}`
              : `metadata:${change.kind}:${change.fromPath ?? ''}:${change.toPath ?? ''}:${change.additions ?? ''}:${change.deletions ?? ''}`;
      return `${change.dedupeKey}:${contentSignature}`;
    })
    .join('|');
}

function getLayoutContentSignature(content: string) {
  let hash = 2_166_136_261;
  let lineCount = 1;
  const length = content.length;

  const fold = (code: number) => {
    if (code === 10) lineCount += 1;
    hash ^= code;
    hash = Math.imul(hash, 16_777_619);
  };

  if (length <= MAX_LAYOUT_CONTENT_SCAN_CHARS) {
    for (let index = 0; index < length; index += 1) fold(content.charCodeAt(index));
    return `${length}:${lineCount}:${hash >>> 0}`;
  }

  // Sample evenly across the whole content so a change anywhere - including the
  // middle - still perturbs the signature, at a bounded cost.
  const step = length / MAX_LAYOUT_CONTENT_SCAN_CHARS;
  for (let sample = 0; sample < MAX_LAYOUT_CONTENT_SCAN_CHARS; sample += 1) {
    const index = Math.floor(sample * step);
    hash ^= index;
    hash = Math.imul(hash, 16_777_619);
    fold(content.charCodeAt(index));
  }
  return `${length}:sampled:${hash >>> 0}`;
}

function computeToolFileChanges(toolName: string, toolState: ToolState): FileChange[] {
  const stepFiles = getStepFileChanges(toolName, toolState);
  if (stepFiles) return stepFiles.matched;
  if ('deferredFiles' in toolState && toolState.deferredFiles) return toolState.deferredFiles;
  const metadata = getToolMetadata(toolState) || {};
  const normalizedToolName = normalizeToolName(toolName);
  const metadataChanges = fileChangesFromMetadataFiles(
    metadata,
    isApplyPatchTool(normalizedToolName) ? 'edited' : null
  );
  if (isApplyPatchTool(normalizedToolName)) {
    const inputChanges = fileChangesFromPatchInput(
      // SAFETY: The surrounding shape or discriminator check establishes the UnknownRecord contract used below.
      (toolState.input || {}) as UnknownRecord
    );
    if (metadataChanges.length > 0 || inputChanges.length > 0) {
      return mergeFileChanges(metadataChanges, inputChanges);
    }
  }
  if (metadataChanges.length > 0) {
    return limitFileChanges(metadataChanges.map((entry) => entry.change));
  }

  const single = computeToolFileChange(toolName, toolState);
  return single ? [single] : [];
}

function fileChangesFromMetadataFiles(
  metadata: UnknownRecord,
  fallbackKind: FileChangeKind | null
): MetadataFileChange[] {
  const files = metadata.files;
  if (!Array.isArray(files)) return [];

  const changes: MetadataFileChange[] = [];
  let previewBytesRemaining = MAX_STORED_PATCH_BYTES;
  let previewLinesRemaining = MAX_STORED_PATCH_LINES;
  const count = Math.min(files.length, MAX_PATCH_FILE_CHANGES);
  for (let index = 0; index < count; index += 1) {
    const item = files[index];
    if (!isRecord(item)) continue;
    const primaryPath = firstString(item, ['relativePath', ...PRIMARY_PATH_KEYS]);
    const explicitFromPath = firstString(item, SOURCE_PATH_KEYS);
    const explicitToPath = firstString(item, TARGET_PATH_KEYS);
    const fromPath = explicitFromPath || firstString(item, ['filePath', 'filepath']);
    const explicitKind =
      kindFromText(firstString(item, OPERATION_KEYS)) ||
      (fromPath && explicitToPath ? 'moved' : null);
    const kind = explicitKind || fallbackKind;
    const toPath =
      kind === 'moved'
        ? explicitToPath || firstString(item, ['relativePath']) || primaryPath
        : undefined;
    const additions = numberValue(item, 'additions');
    const deletions = numberValue(item, 'deletions');
    let before = stringValue(item, ['before', 'oldContent', 'old_content']);
    let after = stringValue(item, ['after', 'newContent', 'new_content']);
    let patch = firstString(item, ['patch', 'diff']);
    let previewMessage: string | undefined;
    for (const content of [patch, before, after]) {
      if (content === undefined) continue;
      if (previewBytesRemaining <= 0 || previewLinesRemaining <= 0) {
        previewMessage = 'Preview truncated: total inline patch content limit reached.';
        break;
      }
      const byteLimit = Math.min(MAX_PATCH_SECTION_BYTES, previewBytesRemaining);
      const lineLimit = Math.min(MAX_PATCH_SECTION_LINES, previewLinesRemaining);
      const measured = measureBoundedText(content, byteLimit, lineLimit);
      previewBytesRemaining = Math.max(0, previewBytesRemaining - measured.bytes);
      previewLinesRemaining = Math.max(0, previewLinesRemaining - measured.lines);
      if (!measured.exceeded) continue;
      previewMessage =
        byteLimit < MAX_PATCH_SECTION_BYTES || lineLimit < MAX_PATCH_SECTION_LINES
          ? 'Preview truncated: total inline patch content limit reached.'
          : 'Preview truncated: file patch section exceeds 2,000 lines or 256 KB.';
      break;
    }
    if (previewMessage) {
      before = undefined;
      after = undefined;
      patch = undefined;
    }

    if (kind === 'moved') {
      const path = toPath || primaryPath || fromPath;
      if (!path) continue;
      changes.push({
        fallbackKind: explicitKind === null,
        change: withDedupeKey({
          kind,
          path,
          fromPath,
          toPath,
          before,
          after,
          patch,
          additions,
          deletions,
          previewStatus: previewMessage ? 'truncated' : undefined,
          previewMessage,
        }),
      });
      continue;
    }

    const path = primaryPath || toPath || fromPath;
    if (!path || !kind) continue;
    changes.push({
      fallbackKind: explicitKind === null,
      change: withDedupeKey({
        kind,
        path,
        before,
        after,
        patch,
        additions,
        deletions,
        previewStatus: previewMessage ? 'truncated' : undefined,
        previewMessage,
      }),
    });
  }

  if (files.length > MAX_PATCH_FILE_CHANGES) {
    changes.push({
      fallbackKind: false,
      change: createTruncatedSummary(FILE_EDITS_OMITTED_MESSAGE),
    });
  }
  return changes;
}

function fileChangesFromPatchInput(input: UnknownRecord): FileChange[] {
  const patchText = firstString(input, ['patchText', 'patch_text', 'patch']);
  if (!patchText) return [];

  const changes: FileChange[] = [];
  let current: PatchSection | null = null;
  let fileCount = 0;
  let storedBytes = 0;
  let storedLines = 0;
  let stopMessage: string | null = null;
  let reachedEndPatch = false;

  const finishSection = () => {
    if (!current) return;
    const section = current;
    current = null;
    const patch = section.lines.length > 0 ? section.lines.join('\n') : undefined;
    const previewStatus = section.previewMessage ? 'truncated' : undefined;
    const additions = previewStatus ? undefined : section.additions;
    const deletions = previewStatus ? undefined : section.deletions;

    if (section.operation === 'update' && section.movePath) {
      const toPath = stripPathWrapping(section.movePath);
      if (toPath) {
        changes.push(
          withDedupeKey({
            kind: 'moved',
            path: toPath,
            fromPath: section.path,
            toPath,
            patch,
            patchFormat: patch ? 'headerless' : undefined,
            additions,
            deletions,
            previewStatus,
            previewMessage: section.previewMessage,
          })
        );
        return;
      }
    }

    const kind =
      section.operation === 'add' ? 'added' : section.operation === 'delete' ? 'removed' : 'edited';
    changes.push(
      withDedupeKey({
        kind,
        path: section.path,
        patch,
        patchFormat: patch ? 'headerless' : undefined,
        additions,
        deletions,
        previewStatus,
        previewMessage: section.previewMessage,
      })
    );
  };

  const processLine = (line: string, lineBytes: number): 'continue' | 'complete' | 'limit' => {
    const header = /^\*\*\* (Add|Update|Delete) File:\s*(.+?)\s*$/.exec(line);
    if (header) {
      finishSection();
      if (fileCount >= MAX_PATCH_FILE_CHANGES) {
        stopMessage = FILE_EDITS_OMITTED_MESSAGE;
        return 'limit';
      }
      const path = stripPathWrapping(header[2] || '');
      if (!path) return 'continue';
      current = {
        // SAFETY: The surrounding shape or discriminator check establishes the PatchSection contract used below.
        operation: header[1]!.toLowerCase() as PatchSection['operation'],
        path,
        lines: [],
        bytes: 0,
        lineCount: 0,
        additions: 0,
        deletions: 0,
      };
      fileCount += 1;
      return 'continue';
    }

    if (/^\*\*\* End Patch\s*$/.test(line)) {
      finishSection();
      reachedEndPatch = true;
      return 'complete';
    }
    if (!current) return 'continue';

    const move = /^\*\*\* Move to:\s*(.+?)\s*$/.exec(line);
    if (current.operation === 'update' && move) {
      current.movePath = move[1];
      return 'continue';
    }

    const nextSectionBytes = current.bytes + lineBytes + (current.lines.length > 0 ? 1 : 0);
    const nextStoredBytes = storedBytes + lineBytes + (current.lines.length > 0 ? 1 : 0);
    if (
      nextSectionBytes > MAX_PATCH_SECTION_BYTES ||
      current.lineCount + 1 > MAX_PATCH_SECTION_LINES
    ) {
      current.previewMessage ||=
        'Preview truncated: file patch section exceeds 2,000 lines or 256 KB.';
      return 'continue';
    }
    if (nextStoredBytes > MAX_STORED_PATCH_BYTES || storedLines + 1 > MAX_STORED_PATCH_LINES) {
      current.previewMessage ||= 'Preview truncated: total inline patch content limit reached.';
      return 'continue';
    }

    current.lines.push(line);
    current.bytes = nextSectionBytes;
    current.lineCount += 1;
    storedBytes = nextStoredBytes;
    storedLines += 1;
    if (line.startsWith('+')) current.additions += 1;
    else if (line.startsWith('-')) current.deletions += 1;
    return 'continue';
  };

  let scannedBytes = 0;
  let scannedLines = 0;
  let lineStart = 0;
  let lineBytes = 0;
  let index = 0;
  for (; index < patchText.length; index += 1) {
    const { bytes, codeUnits } = getUtf8Width(patchText, index);
    if (scannedBytes + bytes > MAX_MODEL_PATCH_BYTES) {
      stopMessage = 'Additional patch content was omitted after the 1 MB input limit.';
      break;
    }
    scannedBytes += bytes;

    if (patchText.charCodeAt(index) !== 10) {
      lineBytes += bytes;
      index += codeUnits - 1;
      continue;
    }
    if (scannedLines >= MAX_MODEL_PATCH_LINES) {
      stopMessage = `Additional patch content was omitted after ${MAX_MODEL_PATCH_LINES.toLocaleString()} input lines.`;
      break;
    }

    const lineEnd = index > lineStart && patchText.charCodeAt(index - 1) === 13 ? index - 1 : index;
    scannedLines += 1;
    const result = processLine(patchText.slice(lineStart, lineEnd), lineBytes);
    lineStart = index + 1;
    lineBytes = 0;
    if (result !== 'continue') break;
  }

  if (
    !stopMessage &&
    !reachedEndPatch &&
    index >= patchText.length &&
    lineStart < patchText.length
  ) {
    if (scannedLines >= MAX_MODEL_PATCH_LINES) {
      stopMessage = `Additional patch content was omitted after ${MAX_MODEL_PATCH_LINES.toLocaleString()} input lines.`;
    } else {
      processLine(patchText.slice(lineStart), lineBytes);
    }
  }
  // SAFETY: The surrounding shape or discriminator check establishes the PatchSection contract used below.
  const unfinishedSection = current as PatchSection | null;
  if (stopMessage && unfinishedSection) {
    unfinishedSection.previewMessage ||=
      'Preview truncated because the model patch input limit was reached.';
  }
  finishSection();
  if (stopMessage) changes.push(createTruncatedSummary(stopMessage));
  return limitFileChanges(changes);
}

function getUtf8Width(value: string, index: number) {
  const code = value.charCodeAt(index);
  if (code <= 0x7f) return { bytes: 1, codeUnits: 1 };
  if (code <= 0x7ff) return { bytes: 2, codeUnits: 1 };
  if (code >= 0xd800 && code <= 0xdbff) {
    const next = value.charCodeAt(index + 1);
    if (next >= 0xdc00 && next <= 0xdfff) return { bytes: 4, codeUnits: 2 };
  }
  return { bytes: 3, codeUnits: 1 };
}

function measureBoundedText(
  content: string,
  maxBytes: number,
  maxLines: number
): BoundedTextMeasurement {
  let bytes = 0;
  let lines = content.length > 0 ? 1 : 0;
  if (lines > maxLines) return { bytes, lines, exceeded: 'lines' };

  for (let index = 0; index < content.length; index += 1) {
    const code = content.charCodeAt(index);
    const width = getUtf8Width(content, index);
    bytes += width.bytes;
    if (bytes > maxBytes) return { bytes, lines, exceeded: 'bytes' };
    // Count LF and lone CR as line breaks (matching DiffView's measureText), so a
    // CRLF pair counts once while old-Mac CR line endings still advance the count.
    if (code === 10 || (code === 13 && content.charCodeAt(index + 1) !== 10)) {
      lines += 1;
      if (lines > maxLines) return { bytes, lines, exceeded: 'lines' };
    }
    index += width.codeUnits - 1;
  }
  return { bytes, lines, exceeded: null };
}

function createTruncatedSummary(message: string): FileChange {
  return withDedupeKey({
    kind: 'edited',
    path: '',
    previewStatus: 'truncated',
    previewMessage: message,
    isSummary: true,
  });
}

function limitFileChanges(changes: readonly FileChange[]): FileChange[] {
  const files = changes.filter((change) => !change.isSummary);
  const messages = changes
    .filter((change) => change.isSummary && change.previewMessage)
    .map((change) => change.previewMessage!);
  if (files.length > MAX_PATCH_FILE_CHANGES) {
    messages.push(FILE_EDITS_OMITTED_MESSAGE);
  }
  const result = files.slice(0, MAX_PATCH_FILE_CHANGES);
  if (messages.length > 0) result.push(createTruncatedSummary([...new Set(messages)].join(' ')));
  return result;
}

function mergeFileChanges(
  metadataChanges: readonly MetadataFileChange[],
  inputChanges: readonly FileChange[]
): FileChange[] {
  const result: FileChange[] = [];
  const matchedInputs = new Set<number>();

  for (const metadataEntry of metadataChanges) {
    if (metadataEntry.change.isSummary) {
      result.push({ ...metadataEntry.change });
      continue;
    }

    let bestInputIndex = -1;
    let bestScore = 0;
    for (let index = 0; index < inputChanges.length; index += 1) {
      if (matchedInputs.has(index) || inputChanges[index]!.isSummary) continue;
      const score = getMergeScore(metadataEntry, inputChanges[index]!);
      if (score <= bestScore) continue;
      bestScore = score;
      bestInputIndex = index;
    }

    if (bestInputIndex < 0) {
      result.push({ ...metadataEntry.change });
      continue;
    }
    matchedInputs.add(bestInputIndex);
    result.push(
      mergeFileChange(
        metadataEntry.change,
        inputChanges[bestInputIndex]!,
        metadataEntry.fallbackKind
      )
    );
  }

  for (let index = 0; index < inputChanges.length; index += 1) {
    if (!matchedInputs.has(index)) result.push({ ...inputChanges[index]! });
  }
  return limitFileChanges(result);
}

function getMergeScore(metadataEntry: MetadataFileChange, inputChange: FileChange) {
  const metadataChange = metadataEntry.change;
  const metadataTarget = metadataChange.toPath || metadataChange.path;
  const inputTarget = inputChange.toPath || inputChange.path;

  if (metadataChange.kind === 'moved' && inputChange.kind === 'moved') {
    const sameTarget = isSameChangePath(metadataTarget, inputTarget);
    const sameSource =
      !!metadataChange.fromPath &&
      !!inputChange.fromPath &&
      isSameChangePath(metadataChange.fromPath, inputChange.fromPath);
    if (sameTarget && sameSource) return 140;
    if (sameTarget) return 120;
    if (sameSource) return 110;
    return 0;
  }

  if (inputChange.kind === 'moved') {
    if (isSameChangePath(metadataTarget, inputTarget)) return 80;
    if (inputChange.fromPath && isSameChangePath(metadataTarget, inputChange.fromPath)) return 70;
    return 0;
  }
  if (metadataChange.kind === 'moved') return 0;
  if (!isSameChangePath(metadataTarget, inputTarget)) return 0;
  if (metadataChange.kind === inputChange.kind) return 140;
  return metadataEntry.fallbackKind ? 120 : 0;
}

export function isSameChangePath(a: string, b: string) {
  return isSameFileKey(normalizeChangePath(a), normalizeChangePath(b));
}

function normalizeChangePath(path: string) {
  return normalizePath(path).replace(/^\.\//, '');
}

function mergeFileChange(
  metadataChange: FileChange,
  inputChange: FileChange,
  metadataKindIsFallback: boolean
): FileChange {
  const kind = metadataKindIsFallback
    ? inputChange.kind
    : metadataChange.kind === 'moved' || inputChange.kind === 'moved'
      ? 'moved'
      : metadataChange.kind;
  const fromPath = metadataChange.fromPath ?? inputChange.fromPath;
  const toPath = metadataChange.toPath ?? inputChange.toPath;
  const path =
    kind === 'moved' ? toPath || metadataChange.path || inputChange.path : metadataChange.path;
  const metadataHasPreview =
    metadataChange.patch !== undefined ||
    metadataChange.before !== undefined ||
    metadataChange.after !== undefined;
  const inputHasPreview =
    inputChange.patch !== undefined ||
    inputChange.before !== undefined ||
    inputChange.after !== undefined;
  const preferredPatch = getPreferredPatch(metadataChange.patch, inputChange.patch);
  const patch = preferredPatch.patch;
  const previewStateSource =
    preferredPatch.source === 'metadata'
      ? metadataChange
      : preferredPatch.source === 'input'
        ? inputChange
        : metadataHasPreview && !metadataChange.previewStatus
          ? metadataChange
          : inputHasPreview
            ? inputChange
            : metadataChange.previewStatus
              ? metadataChange
              : inputChange;
  const patchFormat =
    preferredPatch.source === 'input' && inputChange.patchFormat
      ? inputChange.patchFormat
      : metadataChange.patchFormat;

  return withDedupeKey({
    kind,
    path,
    fromPath,
    toPath,
    before: metadataChange.before ?? inputChange.before,
    after: metadataChange.after ?? inputChange.after,
    patch,
    patchFormat,
    additions: metadataChange.additions ?? inputChange.additions,
    deletions: metadataChange.deletions ?? inputChange.deletions,
    previewStatus: previewStateSource.previewStatus,
    previewMessage: previewStateSource.previewMessage,
  });
}

function getPreferredPatch(metadataPatch: string | undefined, inputPatch: string | undefined) {
  if (metadataPatch === undefined) {
    return { patch: inputPatch, source: inputPatch === undefined ? undefined : ('input' as const) };
  }
  if (inputPatch === undefined) return { patch: metadataPatch, source: 'metadata' as const };
  if (!hasChangedPatchLine(metadataPatch) && hasChangedPatchLine(inputPatch)) {
    return { patch: inputPatch, source: 'input' as const };
  }
  return { patch: metadataPatch, source: 'metadata' as const };
}

function hasChangedPatchLine(patch: string) {
  const end = Math.min(patch.length, MAX_LAYOUT_CONTENT_SCAN_CHARS);
  let atLineStart = true;
  for (let index = 0; index < end; index += 1) {
    if (atLineStart) {
      const marker = patch[index];
      if (
        (marker === '+' || marker === '-') &&
        !patch.startsWith('+++ ', index) &&
        !patch.startsWith('--- ', index)
      ) {
        return true;
      }
    }
    atLineStart = patch.charCodeAt(index) === 10;
  }
  return false;
}

function computeToolFileChange(toolName: string, toolState: ToolState): FileChange | null {
  // SAFETY: The surrounding shape or discriminator check establishes the UnknownRecord contract used below.
  const input = (toolState.input || {}) as UnknownRecord;
  const metadata = getToolMetadata(toolState) || {};
  const fileDiff = isRecord(metadata.filediff) ? metadata.filediff : {};
  const title =
    (toolState.status === 'completed' || toolState.status === 'running' ? toolState.title : '') ||
    '';
  const source = { ...fileDiff, ...metadata, ...input };
  const primaryPath = firstString(source, PRIMARY_PATH_KEYS);
  const fromPath = firstString(source, SOURCE_PATH_KEYS);
  const toPath = firstString(source, TARGET_PATH_KEYS);
  const additions = numberValue(source, 'additions') ?? numberValue(source, 'linesAdded');
  const deletions = numberValue(source, 'deletions') ?? numberValue(source, 'linesRemoved');
  const before = stringValue(source, ['oldString', 'old_string', 'before', 'oldContent']);
  const after = stringValue(source, ['newString', 'new_string', 'after', 'newContent', 'content']);
  const patch = firstString(source, ['patch', 'diff']);
  const normalizedToolName = normalizeToolName(toolName);
  // A command's title describes the command. Its card must keep the command and output.
  const titleChange =
    getToolKind(normalizedToolName) === 'terminal' ? null : parseTitleFileChange(title);
  const reportedKind =
    (fromPath && toPath && normalizePath(fromPath) !== normalizePath(toPath) ? 'moved' : null) ||
    kindFromText(firstString(source, OPERATION_KEYS)) ||
    titleChange?.kind;
  const inferredKind =
    reportedKind ||
    kindFromText(normalizedToolName) ||
    (getToolKind(normalizedToolName) === 'edit' ? 'edited' : null);

  if (!inferredKind) return null;

  if (inferredKind === 'moved') {
    const from = fromPath || primaryPath;
    const to = toPath || primaryPath;
    const path = to || from;
    if (!path) {
      if (!titleChange || titleChange.kind !== 'moved') return null;
      return withDedupeKey({ ...titleChange, additions, deletions });
    }
    return withDedupeKey({
      kind: 'moved',
      path,
      fromPath: from,
      toPath: to,
      additions,
      deletions,
      before,
      after,
      patch,
    });
  }

  const path = primaryPath || toPath || fromPath;
  if (!path) {
    if (!titleChange || titleChange.kind === 'moved') return null;
    return withDedupeKey({ ...titleChange, additions, deletions });
  }
  const content = stringValue(source, ['content']);
  return withDedupeKey({
    kind: inferredKind,
    path,
    additions,
    deletions,
    before,
    after,
    patch,
    written:
      !reportedKind && content !== undefined && WHOLE_FILE_WRITE_TOOLS.has(normalizedToolName)
        ? { lines: countLines(content), existed: getWriteTargetExisted(toolState) }
        : undefined,
  });
}

/** Counts lines like Git: a final newline ends the last line. */
function countLines(content: string) {
  let lines = content === '' || content.endsWith('\n') ? 0 : 1;
  for (let index = content.indexOf('\n'); index !== -1; index = content.indexOf('\n', index + 1)) {
    lines += 1;
  }
  return lines;
}

/** V1 records `exists`; v2 reports it only in the result text. Undefined when neither says. */
function getWriteTargetExisted(state: ToolState): boolean | undefined {
  if (state.status !== 'completed') return undefined;
  const exists = state.metadata?.exists;
  if (exists === true || exists === false) return exists;
  // V1's `Wrote file successfully.` covers new files too, so the colon matters.
  const result = /^(Created|Wrote) file successfully: /.exec(state.output ?? '')?.[1];
  return result === undefined ? undefined : result === 'Wrote';
}

/**
 * Narrows a tool's file changes to what its result shows was applied. Transcript cards also show
 * requested edits, so they read `getToolFileChanges` directly.
 */
export function getAppliedFileChanges(
  tool: string,
  state: ToolState,
  isSameFile: (change: FileChange, path: string) => boolean
): FileChange[] {
  if (state.status === 'error') {
    // A patch changes files one by one and names the finished ones when a later one fails.
    const finished = isApplyPatchTool(tool)
      ? /\. Completed before failure: (.+)$/s.exec(state.error ?? '')?.[1]?.split(', ')
      : undefined;
    if (!finished) return [];
    return getToolFileChanges(tool, state).filter(
      (change) => !change.isSummary && finished.some((path) => isSameFile(change, path))
    );
  }
  // A pending or running edit can still wait for approval, be rejected, or fail.
  if (state.status !== 'completed') return [];
  return getToolFileChanges(tool, state).flatMap((change) => {
    if (change.isSummary) return [];
    const applied = { ...change };
    if (change.written && change.written.existed === undefined) applied.kindUnknown = true;
    if (applied.additions === undefined && applied.deletions === undefined) {
      applied.countsUnknown = true;
    }
    return [applied];
  });
}

export function getToolChangePath(part: ToolPart): string | null {
  return (
    getToolFileChanges(part.tool, part.state).find((change) => !change.isSummary)?.path || null
  );
}

function diffCount(diff: FileDiff, primary: 'additions' | 'deletions', alias: string): number {
  const record = asRecord(diff) ?? {};
  const value = record[primary];
  if (isNumber(value)) return value;
  const aliased = record[alias];
  return isNumber(aliased) ? aliased : 0;
}

function diffKind(diff: FileDiff): FileChangeKind {
  const record = asRecord(diff);
  const before = record?.before;
  const after = record?.after;
  if (record?.status === 'added') return 'added';
  if (record?.status === 'deleted') return 'removed';
  if (before === '' && isString(after) && after !== '') return 'added';
  if (after === '' && isString(before) && before !== '') return 'removed';
  return 'edited';
}

/**
 * Build file changes from a session/message diff summary, deduplicated per file.
 * This is the authoritative source the session list counts from, so anything
 * derived from it stays in sync.
 */
export function getDiffFileChanges(diffs: readonly FileDiff[]): FileChange[] {
  const byFile = new Map<string, FileChange>();
  for (const diff of diffs) {
    const change = getDiffFileChange(diff);
    if (!change) continue;
    const key = normalizePath(change.path);
    const existing = byFile.get(key);
    if (!existing) {
      byFile.set(key, change);
      continue;
    }
    existing.kind = change.kind;
    existing.additions = (existing.additions ?? 0) + (change.additions ?? 0);
    existing.deletions = (existing.deletions ?? 0) + (change.deletions ?? 0);
  }
  return [...byFile.values()];
}

function getDiffFileChange(diff: FileDiff): FileChange | null {
  if (!diff || !isString(diff.file) || diff.file === '') return null;
  return withDedupeKey({
    kind: diffKind(diff),
    path: diff.file,
    additions: diffCount(diff, 'additions', 'added'),
    deletions: diffCount(diff, 'deletions', 'removed'),
  });
}

// The same file is often reported twice - once by a tool (absolute path) and
// once by a patch part (workspace-relative path). Treat them as one file when
// the absolute form ends with the relative form.
function isSameFileKey(a: string, b: string): boolean {
  if (a === b) return true;
  const aAbs = isAbsolutePath(a);
  const bAbs = isAbsolutePath(b);
  if (aAbs === bAbs) return false;
  const [abs, rel] = aAbs ? [a, b] : [b, a];
  return abs.endsWith(`/${rel}`);
}

function pathSuffixes(path: string): string[] {
  const normalized = normalizePath(path);
  const segments = normalized.split('/').filter(Boolean);
  return segments.map((_, index) => segments.slice(index).join('/'));
}

/** Resolves a reported path lexically, or returns null when its base directory is unknown. */
function resolveAbsolutePath(path: string, base: string | null | undefined): string | null {
  const normalized = normalizePath(path);
  let absolute = normalized;
  if (!isAbsolutePath(normalized)) {
    if (!base || !isAbsolutePath(base)) return null;
    absolute = `${normalizePath(base).replace(/\/$/, '')}/${normalized}`;
  }
  if (!/\/(?:\.{0,2})(?:\/|$)/.test(absolute)) return absolute;
  // Keep a drive, UNC share, or POSIX root when `..` goes above it.
  const root =
    /^(?:\/\/\?\/UNC\/[^/]+\/[^/]+|\/\/[^/]+\/[^/]+|[A-Za-z]:|)(?:\/|$)/i.exec(absolute)?.[0] ?? '';
  const segments: string[] = [];
  for (const segment of absolute.slice(root.length).split('/')) {
    if (segment === '..') segments.pop();
    else if (segment && segment !== '.') segments.push(segment);
  }
  return `${root.replace(/\/$/, '')}/${segments.join('/')}`;
}

function hasExtension(path: string): boolean {
  // A dot in the final segment signals a file (extension, e.g. `app.ts`, or a
  // dotfile, e.g. `.gitignore`); bare segments like `src/extension` are dirs.
  const basename = path.slice(path.lastIndexOf('/') + 1);
  return basename.includes('.');
}

type SummaryMessage = {
  info?: {
    summary?: { diffs?: readonly FileDiff[] } | unknown;
    time?: { created?: number; completed?: number };
    path?: { cwd?: string; root?: string };
  };
  parts: readonly Part[];
};

/**
 * Collect the deduplicated set of file changes across a session's messages, in
 * the order each file was first touched.
 *
 * It folds together file-changing tool calls, patch parts, and message-level diff
 * summaries. A file is identified by its absolute path. Relative paths resolve
 * against the directory their message ran in; only a path whose directory is
 * unknown is matched to an absolute path by suffix. Line counts accumulate, and
 * directory entries (no extension and no line counts) are dropped without
 * consuming the budget. Once the budget is full the scan stops: changes to
 * already-collected entries that arrive after the truncation point are
 * intentionally not merged so the scan stays bounded.
 */
type CollectedMessageFileChanges = { changes: FileChange[]; truncated: boolean };

type FileChangeScanOptions = {
  /** Base for relative paths when their message does not record its own directory. */
  directory?: string | null;
  /**
   * Patch parts and message diff summaries compare the whole workspace around a step or turn, so
   * they can contain files the chat never touched. Defaults to including them.
   */
  includeWorkspaceChanges?: boolean;
  /** Folders the chat ran in before it moved; its messages can all name the current one. */
  placements?: SessionStepFiles['placements'];
};

type FileChangeEntry = {
  change: FileChange;
  key: string;
  /**
   * Set for recorded step files, which are never directories. A `net` change already includes the
   * edits its range covers; a `path` only says that the file changed.
   */
  recorded?: 'net' | 'path';
  /** The tool that changed it only works on files. */
  file?: boolean;
  /** For a recorded `path`: the steps that can have changed more than the chat's own edits. */
  unexplained?: ReadonlySet<number> | 'unknown';
  /** One of the chat's own edits was added to a recorded file. */
  edited?: boolean;
};

type RecordOptions = Pick<FileChangeEntry, 'recorded' | 'file' | 'unexplained'> & {
  base?: string | null;
  /** The step whose reported edits are everything it changed. */
  explains?: number;
};

type FileChangeIdentity = {
  key: string;
  /** Null when the path is relative to an unknown directory. */
  absolutePath: string | null;
};

function hasLineCounts(change: FileChange) {
  return (change.additions ?? 0) > 0 || (change.deletions ?? 0) > 0;
}

function isFileEntry({ change, key, recorded, file }: FileChangeEntry) {
  return !!recorded || !!file || hasExtension(key) || hasLineCounts(change);
}

/**
 * The chat's own edits are only part of a file that something else also changed, so neither their
 * status nor their counts describe it.
 */
function getListedChange({ change, recorded, edited, unexplained }: FileChangeEntry): FileChange {
  if (recorded !== 'path' || !edited) return change;
  if (unexplained instanceof Set && unexplained.size === 0) return change;
  const { additions: _additions, deletions: _deletions, ...rest } = change;
  return { ...rest, kindUnknown: true, countsUnknown: true };
}

/** A removed file can share its path with a new directory, and the reverse. */
function canBeDirectory(entry: FileChangeEntry) {
  return !entry.recorded && entry.change.kind !== 'removed';
}

/**
 * Resumable collection state, so a settled history prefix can be scanned once and continued with
 * newer messages. Continuing copies the prefix state; it never mutates the scan it resumes.
 */
export class MessageFileChangeScan {
  private readonly result: FileChangeEntry[] = [];
  private readonly exactEntries = new Map<string, FileChangeEntry>();
  // Entries whose directory is unknown, until an absolute path claims them.
  private readonly relativeEntries = new Map<string, FileChangeEntry>();
  private readonly absoluteAliases = new Map<string, FileChangeEntry>();
  private covered: SessionStepFiles['covered'];
  private compared = new Map<string, SessionStepComparison>();
  private truncated = false;
  // A change whose folder is unknown was left out. Unlike a spent budget, this does not stop the scan.
  private incomplete = false;

  private constructor(
    private readonly workspacePath: string | null | undefined,
    private readonly maxChanges: number,
    private readonly options: FileChangeScanOptions = {}
  ) {}

  static scan(
    messages: readonly SummaryMessage[],
    maxChanges: number,
    workspacePath?: string | null,
    previous?: MessageFileChangeScan,
    options?: FileChangeScanOptions
  ) {
    const scan = new MessageFileChangeScan(workspacePath, Math.max(0, maxChanges), options);
    if (
      previous &&
      previous.workspacePath === scan.workspacePath &&
      previous.maxChanges === scan.maxChanges
    ) {
      scan.copyFrom(previous);
    }
    scan.scanMessages(messages);
    return scan;
  }

  /**
   * Seeds a scan with the files recorded for completed steps. Message edits those steps already
   * cover are skipped, so only edits outside the recorded range add to them.
   */
  static fromStepFiles(
    stepFiles: SessionStepFiles,
    maxChanges: number,
    workspacePath?: string | null
  ) {
    const scan = new MessageFileChangeScan(workspacePath, Math.max(0, maxChanges));
    scan.covered = stepFiles.covered;
    for (const comparison of stepFiles.compared ?? []) {
      scan.compared.set(scan.identifyPath(comparison.path).key, comparison);
    }
    for (const { path, status, additions, deletions, ownSteps } of stepFiles.files) {
      const change = withDedupeKey({ kind: status ?? 'edited', path, additions, deletions });
      if (!status) change.kindUnknown = true;
      if (
        !scan.record(
          change,
          status
            ? { recorded: 'net' }
            : { recorded: 'path', unexplained: ownSteps ? new Set(ownSteps) : 'unknown' }
        )
      )
        break;
    }
    return scan;
  }

  private coveringRange(time: { created?: number; completed?: number } | undefined) {
    const created = time?.created;
    const completed = time?.completed;
    if (created === undefined || completed === undefined) return undefined;
    return this.covered?.ranges.find(
      (range) => created >= range.from && completed <= range.through
    );
  }

  private isCovered(change: FileChange, range: SessionStepCoverage | undefined) {
    if (!range || !this.covered) return false;
    const path = resolveAbsolutePath(change.toPath || change.path, range.directory);
    if (
      !path ||
      ![range.directory, ...this.covered.scratch].some(
        (directory) => getWorkspaceRelativePath(path, directory) !== null
      )
    ) {
      return false;
    }
    // A recorded path without a net change still needs the edit's own kind and counts.
    const { key } = this.identify(change, range.directory);
    return this.exactEntries.get(key)?.recorded !== 'path';
  }

  private copyFrom(previous: MessageFileChangeScan) {
    const copies = new Map(
      previous.result.map((entry) => [entry, { ...entry, change: { ...entry.change } }])
    );
    this.result.push(...copies.values());
    for (const [source, target] of [
      [previous.exactEntries, this.exactEntries],
      [previous.relativeEntries, this.relativeEntries],
      [previous.absoluteAliases, this.absoluteAliases],
    ] as const) {
      for (const [key, entry] of source) target.set(key, copies.get(entry)!);
    }
    this.covered = previous.covered;
    this.compared = previous.compared;
    this.truncated = previous.truncated;
    this.incomplete = previous.incomplete;
  }

  /**
   * Leaves out an edit that a recorded comparison already counts, and the counts of one that it
   * could count in part.
   */
  private withoutCompared(
    change: FileChange,
    base: string | null | undefined,
    time: { created?: number; completed?: number } | undefined
  ): FileChange | null {
    const compared = this.compared.get(this.identify(change, base).key);
    const from = time?.created;
    const through = time?.completed ?? Infinity;
    if (!compared || from === undefined) return change;
    if (from > compared.through || through < compared.from) return change;
    if (from >= compared.from && through <= compared.through) return null;
    const { additions: _additions, deletions: _deletions, written: _written, ...rest } = change;
    return { ...rest, kindUnknown: true, countsUnknown: true };
  }

  private identify(change: FileChange, base?: string | null) {
    return this.identifyPath(change.toPath || change.path, base);
  }

  private identifyPath(path: string, base?: string | null): FileChangeIdentity {
    const absolutePath = resolveAbsolutePath(path, base);
    // Without its own directory, a relative path most likely means the workspace.
    const resolved = absolutePath ?? resolveAbsolutePath(path, this.workspacePath);
    if (!resolved) return { key: normalizeChangePath(path), absolutePath };
    // Identities fold case where the path's filesystem does.
    const identity = normalizeWorkspaceIdentity(resolved) ?? resolved;
    return {
      key: getWorkspaceRelativePath(identity, this.workspacePath) ?? identity,
      absolutePath,
    };
  }

  private findEntry({ key, absolutePath }: FileChangeIdentity) {
    const exact = this.exactEntries.get(key);
    if (exact || !isAbsolutePath(key)) {
      return exact ?? (absolutePath ? undefined : this.absoluteAliases.get(key));
    }
    if (!absolutePath) return undefined;
    for (const suffix of pathSuffixes(absolutePath)) {
      const entry = this.relativeEntries.get(suffix);
      if (entry) return entry;
    }
    return undefined;
  }

  private index(entry: FileChangeEntry, { key, absolutePath }: FileChangeIdentity) {
    this.exactEntries.set(key, entry);
    if (!absolutePath) {
      this.relativeEntries.set(key, entry);
      return;
    }
    // The file is known now, so another absolute path with the same suffix is a different file.
    this.relativeEntries.delete(entry.key);
    if (!isAbsolutePath(key)) return;
    for (const suffix of pathSuffixes(absolutePath)) {
      if (!this.absoluteAliases.has(suffix)) this.absoluteAliases.set(suffix, entry);
    }
  }

  private remove(entry: FileChangeEntry) {
    this.result.splice(this.result.indexOf(entry), 1);
    for (const entries of [this.exactEntries, this.relativeEntries, this.absoluteAliases]) {
      for (const [entryKey, value] of entries) {
        if (value === entry) entries.delete(entryKey);
      }
    }
  }

  private record(
    reported: FileChange,
    { base, recorded, file, unexplained, explains }: RecordOptions = {}
  ) {
    const { result, maxChanges } = this;
    const identity = this.identify(reported, base);
    const change = this.withRowPath(reported, base, identity);
    const { key, absolutePath } = identity;
    const existing = this.findEntry(identity);
    if (existing) {
      if (absolutePath) this.index(existing, identity);
      if (file) existing.file = true;
      if (existing.recorded && !change.kindUnknown) existing.edited = true;
      if (existing.unexplained instanceof Set && explains !== undefined) {
        // Scans share this set with the scan that they resume.
        const remaining = new Set(existing.unexplained);
        remaining.delete(explains);
        existing.unexplained = remaining;
      }
      this.merge(existing, change);
      return true;
    }
    const entry: FileChangeEntry = { change: { ...change }, key, recorded, file, unexplained };
    if (Number.isFinite(maxChanges)) {
      if (
        canBeDirectory(entry) &&
        result.some((other) => other.change.kind !== 'removed' && other.key.startsWith(`${key}/`))
      ) {
        return true;
      }
      if (change.kind !== 'removed') {
        for (const other of result.filter(
          (candidate) => canBeDirectory(candidate) && key.startsWith(`${candidate.key}/`)
        )) {
          this.remove(other);
        }
      }
    }
    // Directory-ish entries (no extension, no line counts) are dropped after the scan
    // anyway; skipping them here keeps them from consuming the change budget.
    if (!isFileEntry(entry)) return true;
    if (result.length >= maxChanges) {
      this.truncated = true;
      return false;
    }
    result.push(entry);
    this.index(entry, identity);
    return true;
  }

  /** Rows resolve relative paths against the chat's directory, so make any other base explicit. */
  private withRowPath(
    change: FileChange,
    base: string | null | undefined,
    { absolutePath }: FileChangeIdentity
  ): FileChange {
    const { directory } = this.options;
    if (
      !absolutePath ||
      !directory ||
      isAbsolutePath(change.toPath || change.path) ||
      normalizeWorkspaceIdentity(base) === normalizeWorkspaceIdentity(directory)
    ) {
      return change;
    }
    const result = { ...change, path: absolutePath };
    if (change.toPath !== undefined) result.toPath = absolutePath;
    return result;
  }

  private merge(entry: FileChangeEntry, change: FileChange) {
    const existing = entry.change;
    if (existing.kindUnknown) {
      if (!change.kindUnknown) {
        existing.kind = change.kind;
        delete existing.kindUnknown;
      }
    } else if (existing.kind === 'removed') {
      // The file existed before the chat. Only an edit shows that it exists again.
      if (change.kind !== 'removed' && (!change.kindUnknown || change.written)) {
        existing.kind = 'edited';
      }
    } else if (change.kind === 'removed') {
      existing.kind = 'removed';
    } else if (existing.kind !== 'added' && entry.recorded !== 'net' && !change.kindUnknown) {
      // A file that is new to this chat stays new when the chat edits it again.
      existing.kind = change.kind;
    }
    // Prefer the shorter (workspace-relative) path for display, but keep recorded identities.
    if (
      !entry.recorded &&
      (change.toPath || change.path).length < (existing.toPath || existing.path).length
    ) {
      existing.path = change.path;
      if (change.fromPath !== undefined) existing.fromPath = change.fromPath;
      if (change.toPath !== undefined) existing.toPath = change.toPath;
    }
    if (change.written && existing.kind === 'added') {
      // Nothing of the file predates this chat, so its latest whole content is the net change.
      existing.additions = change.written.lines;
      existing.deletions = 0;
      delete existing.countsUnknown;
    } else {
      existing.additions = (existing.additions ?? 0) + (change.additions ?? 0);
      existing.deletions = (existing.deletions ?? 0) + (change.deletions ?? 0);
      if (change.countsUnknown) existing.countsUnknown = true;
    }
    existing.dedupeKey = withDedupeKey(existing).dedupeKey;
  }

  private scanMessages(messages: readonly SummaryMessage[]) {
    // The budget ran out earlier; later changes are intentionally not merged.
    if (this.truncated) return;
    const includeWorkspaceChanges = this.options.includeWorkspaceChanges !== false;
    for (const message of messages) {
      const time = message.info?.time;
      const cwd = message.info?.path?.cwd;
      const range = this.coveringRange(time);
      const created = time?.created;
      const placement =
        created === undefined
          ? undefined
          : this.options.placements?.find(
              ({ from, through }) => created >= from && created <= through
            );
      // The chat can have moved since, so prefer the folder recorded for these steps.
      // An empty folder in a chat that moved means that OpenCode did not record it.
      const unplaced = placement ? !placement.directory : cwd === '' && !!this.options.placements;
      const directory =
        range?.directory ??
        placement?.directory ??
        (unplaced ? undefined : cwd && isAbsolutePath(cwd) ? cwd : this.options.directory);
      const summary = message.info?.summary;
      const summaryDiffs =
        // SAFETY: The surrounding shape or discriminator check establishes the readonly contract used below.
        summary && isObject(summary) && 'diffs' in summary && Array.isArray(summary.diffs)
          ? (summary.diffs as readonly FileDiff[])
          : [];
      for (const diff of includeWorkspaceChanges ? summaryDiffs : []) {
        const change = getDiffFileChange(diff);
        // These are relative to the project root, which user messages do not record. They repeat the
        // edits of one turn, so they are not the net change of a recorded file either.
        if (!change || this.findEntry(this.identify(change))?.recorded) continue;
        if (!this.record(change)) return;
      }

      const explains = message.parts.every(
        (part) =>
          part.type !== 'tool' ||
          REPORTED_CHANGE_TOOL_KINDS.has(getToolKind(part.tool)) ||
          normalizeToolName(part.tool) === 'webfetch'
      )
        ? created
        : undefined;
      for (const part of message.parts) {
        if (part.type === 'tool') {
          // SAFETY: The surrounding shape or discriminator check establishes the ToolPart contract used below.
          const { tool, state } = part as ToolPart;
          // This list reads the same step records itself, with their net changes.
          if (isStepFilesTool(tool)) continue;
          // V1 reports completed patches relative to the project root, not the session directory.
          const root = message.info?.path?.root;
          const base =
            !range &&
            !placement &&
            root &&
            state.status === 'completed' &&
            isApplyPatchTool(normalizeToolName(tool))
              ? root
              : directory;
          const changes = getAppliedFileChanges(
            tool,
            state,
            (change, path) =>
              this.identify(change, base).key ===
              this.identify({ ...change, path, toPath: path }, base).key
          );
          for (const change of changes) {
            if (this.isCovered(change, range)) continue;
            if (unplaced && !base && !isAbsolutePath(change.toPath || change.path)) {
              // Any folder would be a guess, and could name another file.
              this.incomplete = true;
              continue;
            }
            const remaining = this.withoutCompared(change, base, time);
            const file = FILE_CONTENT_TOOLS.has(normalizeToolName(tool));
            if (remaining && !this.record(remaining, { base, file, explains })) return;
          }
          continue;
        }
        if (part.type === 'patch' && includeWorkspaceChanges) {
          for (const file of part.files) {
            if (!file) continue;
            const change = withDedupeKey({ kind: 'edited', path: file });
            // A patch records only paths; the file could be new or deleted.
            change.kindUnknown = true;
            if (this.isCovered(change, range)) continue;
            if (!this.record(change, { base: directory })) return;
          }
        }
      }
    }
  }

  finish(): CollectedMessageFileChanges {
    // Drop directory entries: paths that are an ancestor of another changed path,
    // or that have no file extension and no line counts. Real edited files keep an
    // extension or carry actual +/- counts.
    const ancestorKeys = new Set<string>();
    for (const { change, key } of this.result) {
      if (change.kind === 'removed') continue;
      let separator = key.indexOf('/');
      while (separator !== -1) {
        ancestorKeys.add(key.slice(0, separator));
        separator = key.indexOf('/', separator + 1);
      }
    }
    const changes = this.result
      .filter((entry) => {
        if (entry.recorded) return true;
        if (canBeDirectory(entry) && ancestorKeys.has(entry.key)) return false;
        return isFileEntry(entry);
      })
      .map(getListedChange);
    return { changes, truncated: this.truncated || this.incomplete };
  }
}

export function getBoundedMessageFileChanges(
  messages: readonly SummaryMessage[],
  maxChanges: number,
  workspacePath?: string | null,
  options?: FileChangeScanOptions
): CollectedMessageFileChanges {
  return MessageFileChangeScan.scan(
    messages,
    maxChanges,
    workspacePath,
    undefined,
    options
  ).finish();
}
