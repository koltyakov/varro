/* oxlint-disable anti-slop/no-unknown-parameters -- Native event and message records are validated as they are projected. */
import type { SessionMessageInfo } from '@opencode/client';
import type { ToolState } from '../../../shared/opencode-types';
import { isAbsolutePath, normalizePath } from '../../../shared/path-display';
import { getToolFileChanges } from '../../../shared/tool-file-change';
import { getToolKind, STEP_FILES_TOOL } from '../../../shared/tool-normalization';
import { asRecord, isNumber, isString, type UnknownRecord } from '../../../shared/type-utils';
import {
  getRelativePathWithinWorkspace,
  isSameWorkspacePath,
} from '../../../shared/workspace-path';
import { parsePlacement, type SessionPlacement } from '../../session-placement';
import { readStepFileDiffs, resolveCheckout } from '../../session-step-files';
import {
  readStepFilePaths,
  readStepSnapshot,
  withStepFiles,
  type StepSnapshot,
} from '../../step-files-summary';
import { isGeneratedDependencyPath } from '../../util/summary-projection';

/** Claude Code often edits files with shell scripts. Other providers' steps are never changed. */
export const STEP_FILES_PROVIDER_ID = 'claude-agent';
// One more than the transcript shows, so that it reports the omitted rest.
const MAX_MATCHED_FILES = 65;
const MAX_OTHER_FILES = 64;
const MAX_COMMAND_CHARS = 256 * 1024;
const MAX_TRACKED_MESSAGES = 256;
const MAX_TRACKED_TOOLS = 256;

type StepCommand = { command: string; directory: string };

type StepTool = { name: string; input: UnknownRecord; metadata?: UnknownRecord; done?: boolean };

type Step = {
  sessionID: string;
  messageID: string;
  files: readonly unknown[];
  tools: readonly StepTool[];
  placement: SessionPlacement;
  completedAt: number;
  start?: unknown;
  end?: unknown;
};

function isClaudeAgentStep(message: SessionMessageInfo) {
  return message.type === 'assistant' && message.model.providerID === STEP_FILES_PROVIDER_ID;
}

/** True when the message can show step files, so its session's folder is worth reading. */
export function hasV2StepFiles(message: SessionMessageInfo): boolean {
  return (
    isClaudeAgentStep(message) &&
    message.type === 'assistant' &&
    message.time.completed !== undefined &&
    !!message.snapshot?.files?.length &&
    message.content.some(
      (content) => content.type === 'tool' && getToolKind(content.name) === 'terminal'
    )
  );
}

/** Returns the folder in which a message ran, or undefined when a move makes that uncertain. */
export function findV2StepPlacement(
  directory: string | undefined,
  current: SessionPlacement,
  records: readonly SessionMessageInfo[]
): SessionPlacement | undefined {
  const moves = records.filter((message) => message.type === 'location-switched');
  const known = [
    current,
    ...moves.flatMap((message) => [
      parsePlacement(message),
      parsePlacement(asRecord(message)?.previous),
    ]),
  ];
  return known.find((placement) => isSameWorkspacePath(placement?.directory, directory));
}

/** Inserts the recorded files after the step's last tool, so they follow its command. */
export function addV2StepFiles(
  parts: UnknownRecord[],
  message: SessionMessageInfo,
  sessionID: string,
  placement: SessionPlacement | undefined
): void {
  if (!placement || !hasV2StepFiles(message) || message.type !== 'assistant') return;
  const part = createStepFilesPart({
    sessionID,
    messageID: message.id,
    files: message.snapshot?.files ?? [],
    tools: message.content.flatMap((content) => {
      if (content.type !== 'tool' || content.state.status === 'streaming') return [];
      const { input, metadata, status } = content.state;
      return [{ name: content.name, input, metadata, done: status === 'completed' }];
    }),
    placement,
    completedAt: message.time.completed ?? message.time.created,
    start: message.snapshot?.start,
    end: message.snapshot?.end,
  });
  if (part) parts.splice(parts.findLastIndex(({ type }) => type === 'tool') + 1, 0, part);
}

/** Follows live claude-agent steps so their files appear before the next step starts. */
export class OpenCodeV2StepFiles {
  private readonly placements = new Map<string, SessionPlacement>();
  private readonly messagePlacements = new Map<string, SessionPlacement>();
  private readonly tools = new Map<string, Map<string, StepTool>>();
  private readonly starts = new Map<string, string>();
  private readonly finished = new Map<string, UnknownRecord>();

  reset(): void {
    this.placements.clear();
    this.messagePlacements.clear();
    this.tools.clear();
    this.starts.clear();
    this.finished.clear();
  }

  /** The part of a step that just ended, once, for the event that ended it. */
  takeFinished(messageID: string): UnknownRecord | null {
    const part = this.finished.get(messageID) ?? null;
    this.finished.delete(messageID);
    return part;
  }

  placement(sessionID: string): SessionPlacement | undefined {
    return this.placements.get(sessionID);
  }

  setPlacement(sessionID: string, placement: SessionPlacement): void {
    setBounded(this.placements, sessionID, placement, 4096);
  }

  messagePlacement(messageID: string): SessionPlacement | undefined {
    return this.messagePlacements.get(messageID);
  }

  setMessagePlacement(messageID: string, placement: SessionPlacement): void {
    setBounded(this.messagePlacements, messageID, placement, 4096);
  }

  observe(type: string, data: UnknownRecord, created?: unknown): void {
    // A move during a disconnection is otherwise unknown.
    if (type === 'server.connected') this.placements.clear();
    if ((type === 'session.moved' || type === 'session.deleted') && isString(data.sessionID))
      this.placements.delete(data.sessionID);
    const messageID = data.assistantMessageID;
    if (!isString(messageID)) return;
    if (type === 'session.step.started') {
      if (asRecord(data.model)?.providerID !== STEP_FILES_PROVIDER_ID) return;
      setBounded(this.tools, messageID, new Map(), MAX_TRACKED_MESSAGES);
      if (isString(data.snapshot))
        setBounded(this.starts, messageID, data.snapshot, MAX_TRACKED_MESSAGES);
      return;
    }
    if (type === 'session.step.ended' || type === 'session.step.failed') {
      const part = this.finishStep(data, created);
      if (part) setBounded(this.finished, messageID, part, 64);
      return;
    }
    const tools = this.tools.get(messageID);
    if (!tools || !isString(data.id)) return;
    if (type === 'session.tool.input.started' && isString(data.name)) {
      setBounded(tools, data.id, { name: data.name, input: {} }, MAX_TRACKED_TOOLS);
      return;
    }
    const tool = tools.get(data.id);
    if (!tool) return;
    if (type === 'session.tool.called') tool.input = asRecord(data.input) ?? {};
    if (type === 'session.tool.success') {
      tool.metadata = asRecord(data.metadata) ?? undefined;
      tool.done = true;
    }
  }

  /** Returns the finished step's part, or null when its history must supply it instead. */
  private finishStep(data: UnknownRecord, created: unknown): UnknownRecord | null {
    const { sessionID, assistantMessageID: messageID, files } = data;
    if (!isString(messageID)) return null;
    const tools = this.tools.get(messageID);
    const start = this.starts.get(messageID);
    this.tools.delete(messageID);
    this.starts.delete(messageID);
    if (!tools || !isString(sessionID) || !Array.isArray(files) || !isNumber(created)) return null;
    const placement = this.placements.get(sessionID);
    if (!placement) return null;
    this.setMessagePlacement(messageID, placement);
    return createStepFilesPart({
      sessionID,
      messageID,
      files,
      tools: [...tools.values()],
      placement,
      completedAt: created,
      start,
      end: data.snapshot,
    });
  }
}

function setBounded<T>(map: Map<string, T>, key: string, value: T, limit: number) {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value!);
}

function createStepFilesPart(step: Step): UnknownRecord | null {
  const directory = normalizePath(step.placement.directory);
  const checkout = resolveCheckout(directory, step.placement.subpath);
  const commands: StepCommand[] = [];
  const reported = new Set<string>();
  for (const tool of step.tools) {
    if (getToolKind(tool.name) === 'terminal') {
      const { command, workdir } = tool.input;
      if (!isString(command)) continue;
      commands.push({
        command: command.slice(0, MAX_COMMAND_CHARS),
        directory: isString(workdir) && workdir ? resolvePath(directory, workdir) : directory,
      });
      continue;
    }
    if (!tool.done) continue;
    // Edit tools already have their own cards.
    const state: ToolState = {
      status: 'completed',
      input: tool.input,
      metadata: tool.metadata ?? {},
      output: '',
      title: '',
      time: { start: 0, end: 0 },
    };
    for (const change of getToolFileChanges(tool.name, state)) {
      for (const path of [change.path, change.fromPath, change.toPath]) {
        if (!path) continue;
        reported.add(resolvePath(directory, path));
        reported.add(resolvePath(checkout, path));
      }
    }
  }
  if (commands.length === 0) return null;

  const namedBy = commands.map(createCommandMatcher);
  const matched: Array<{ path: string }> = [];
  const others: Array<{ path: string }> = [];
  let otherCount = 0;
  for (const file of new Set(step.files)) {
    if (!isString(file) || !file || isGeneratedDependencyPath(file)) continue;
    const path = resolvePath(checkout, file);
    if (reported.has(path)) continue;
    if (namedBy.some((names) => names(path))) {
      if (matched.length < MAX_MATCHED_FILES) matched.push({ path });
      continue;
    }
    otherCount += 1;
    if (others.length < MAX_OTHER_FILES) others.push({ path });
  }
  if (matched.length === 0 && otherCount === 0) return null;

  const id = `${step.messageID}:step-files`;
  const stepFiles: UnknownRecord = { matched, others, otherCount };
  if (isString(step.start) && isString(step.end)) {
    const snapshot: StepSnapshot = {
      projectID: step.placement.projectID,
      checkout,
      start: step.start,
      end: step.end,
    };
    stepFiles.snapshot = snapshot;
  }
  return {
    id,
    callID: id,
    sessionID: step.sessionID,
    messageID: step.messageID,
    type: 'tool',
    tool: STEP_FILES_TOOL,
    state: {
      status: 'completed',
      input: {},
      output: '',
      title: '',
      metadata: { stepFiles },
      time: { start: step.completedAt, end: step.completedAt },
    },
  };
}

function resolvePath(directory: string, path: string): string {
  const normalized = normalizePath(path);
  if (isAbsolutePath(normalized)) return normalized;
  const segments = normalizePath(directory).split('/');
  for (const segment of normalized.split('/')) {
    if (segment === '..' && segments.length > 1) segments.pop();
    else if (segment && segment !== '.' && segment !== '..') segments.push(segment);
  }
  return segments.join('/') || '/';
}

const isWindowsPath = (path: string) => /^[A-Za-z]:\//.test(path);

/**
 * Reports whether a command names a file: absolutely, or relative to a folder the command runs in.
 * Naming a file does not prove that the command wrote it, and a script can build a path that does
 * not appear in it, so this only separates likely edits from the step's other changes.
 */
export function createCommandMatcher({ command, directory }: StepCommand) {
  const windows = isWindowsPath(directory);
  const fold = (text: string) => (windows ? text.replaceAll('\\', '/').toLowerCase() : text);
  const text = fold(windows ? command : command.replaceAll('\\ ', ' '));
  const directories = [directory];
  for (const match of command.matchAll(
    /(?:^|[;&|(\n])\s*cd\s+(?:"([^"$`\n]+)"|'([^'\n]+)'|([^\s;&|()"'$`~]+))/g
  )) {
    directories.push(resolvePath(directories.at(-1)!, match[1] ?? match[2] ?? match[3]!));
  }
  return (path: string) => {
    const names = [path];
    for (const folder of directories) {
      const relative = getRelativePathWithinWorkspace(path, folder);
      if (relative && relative !== '.') names.push(relative);
    }
    return names.some((name) => containsPath(text, fold(name)));
  };
}

const PATH_CHARACTER = /[\p{L}\p{N}_.\-/\\@~%+$}]/u;

function containsPath(text: string, path: string): boolean {
  for (let index = text.indexOf(path); index !== -1; index = text.indexOf(path, index + 1)) {
    const after = text.slice(index + path.length, index + path.length + 2);
    // A final period ends a sentence; `a.ts.bak` and `a.tsx` are other files.
    if (/^(?:[\p{L}\p{N}_\-/\\~]|\.[\p{L}\p{N}_])/u.test(after)) continue;
    const before = text.slice(Math.max(0, index - 7), index);
    const previous = before.at(-1);
    if (previous === undefined || !PATH_CHARACTER.test(previous)) return true;
    // `./a.ts`, and the `a/` and `b/` prefixes of a patch header.
    if (/(?:^|[^\p{L}\p{N}_.\-/\\@~%+$}])\.\/$/u.test(before)) return true;
    if (/(?:---|\+\+\+) [ab]\/$/.test(before)) return true;
  }
  return false;
}

/** Adds each file's status, line counts, and patch from the step's snapshots. */
export async function loadStepFileDetails(
  part: UnknownRecord,
  dataDirectory: string | null | undefined
): Promise<UnknownRecord> {
  const { snapshot, ...stepFiles } =
    asRecord(asRecord(asRecord(part.state)?.metadata)?.stepFiles) ?? {};
  const matched = readStepFilePaths(stepFiles.matched);
  const others = readStepFilePaths(stepFiles.others);
  const step = readStepSnapshot(snapshot);
  if (!step) return withStepFiles(part, stepFiles);
  const diffs = await readStepFileDiffs(step, [...matched, ...others], dataDirectory);
  return withStepFiles(part, {
    ...stepFiles,
    matched: diffs.slice(0, matched.length),
    others: diffs.slice(matched.length),
  });
}
