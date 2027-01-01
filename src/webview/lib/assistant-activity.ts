import {
  isAbortedToolError,
  isPermissionRejectedToolError,
} from '../../shared/error-classification';
import type { AssistantMessage, CompactionPart, MessageEntry, Part } from '../types';
import { isCompletedAutoCompaction, isFileEditPart, isFileReadPart } from './part-utils';
import { getStepFileChanges, getToolFileChanges } from './tool-file-change';
import { getToolKind, isApplyPatchTool, isStepFilesTool } from './tool-normalization';

export type AssistantActivityPart = Extract<Part, { type: 'reasoning' | 'tool' }>;

export type AssistantActivityGroupInfo = {
  key: string;
  ownerMessageId: string;
  ownerPartId: string;
  parts: AssistantActivityPart[];
  /** Details after each activity key, or before the first activity for a null key. */
  compactions?: ReadonlyMap<string | null, readonly CompactionPart[]>;
};

export type AssistantActivityKind =
  | 'files'
  | 'reasoning'
  | 'searches'
  | 'edits'
  | 'commands'
  | 'web'
  | 'questions'
  | 'skills'
  | 'actions'
  | 'tools'
  | 'changes';

const ACTIVITY_KIND_ORDER: readonly AssistantActivityKind[] = [
  'files',
  'reasoning',
  'searches',
  'edits',
  'commands',
  'web',
  'questions',
  'skills',
  'actions',
  'tools',
  'changes',
];
function getActivityKind(part: AssistantActivityPart): AssistantActivityKind {
  if (part.type === 'reasoning') return 'reasoning';
  if (part.tool === 'automatic_action') return 'actions';
  if (isStepFilesTool(part.tool)) return isFileEditPart(part) ? 'edits' : 'changes';

  switch (getToolKind(part.tool)) {
    case 'read':
      return 'files';
    case 'search':
      return 'searches';
    case 'edit':
      return 'edits';
    case 'terminal':
      return 'commands';
    case 'web':
      return 'web';
    case 'question':
      return 'questions';
    case 'skill':
      return 'skills';
    default:
      if (isFileReadPart(part)) return 'files';
      if (isFileEditPart(part)) return 'edits';
      return 'tools';
  }
}

function formatCount(count: number, singular: string, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

function formatActivityCount(kind: AssistantActivityKind, count: number) {
  switch (kind) {
    case 'files':
      return formatCount(count, 'file');
    case 'reasoning':
      return formatCount(count, 'thought');
    case 'searches':
      return formatCount(count, 'search', 'searches');
    case 'edits':
      return formatCount(count, 'edit');
    case 'commands':
      return formatCount(count, 'command');
    case 'web':
      return formatCount(count, 'web request');
    case 'questions':
      return formatCount(count, 'question');
    case 'skills':
      return formatCount(count, 'skill');
    case 'tools':
      return formatCount(count, 'tool call');
    case 'actions':
      return formatCount(count, 'action');
    case 'changes':
      return formatCount(count, 'other change');
  }
}

export function isAssistantActivityPart(part: Part): part is AssistantActivityPart {
  if (part.type === 'reasoning') return true;
  if (part.type !== 'tool') return false;
  return !['question', 'task'].includes(getToolKind(part.tool));
}

/** Files that changed during a shell step without the command naming them. */
export function isUnmatchedStepFilesPart(part: Part): boolean {
  return part.type === 'tool' && isStepFilesTool(part.tool) && !isFileEditPart(part);
}

export function getAssistantActivityPartKey(
  part: AssistantActivityPart
): `${string}\u0000${string}` {
  return `${part.messageID}\u0000${part.id}`;
}

export function isAssistantEditActivityPart(part: AssistantActivityPart) {
  return getActivityKind(part) === 'edits';
}

export function isAssistantActivityPartRunning(part: AssistantActivityPart) {
  if (part.type === 'reasoning') return part.time.end === undefined;
  return part.state.status === 'pending' || part.state.status === 'running';
}

/**
 * Running tools that render in their own row instead of the active tray. With `groupActiveEdits`,
 * patches use the tray like any other tool; only a tool whose name has not arrived stays inline,
 * because it can still turn out to be a question or subagent.
 */
export function isAssistantActiveInlineToolPart(
  part: AssistantActivityPart,
  groupActiveEdits = false
) {
  if (part.type !== 'tool' || !isAssistantActivityPartRunning(part)) return false;
  if (!part.tool.trim()) return true;
  if (groupActiveEdits) return false;
  const title = 'title' in part.state ? part.state.title : undefined;
  return isApplyPatchTool(part.tool) || (title !== undefined && isApplyPatchTool(title));
}

export function shouldCompactAssistantActivityPart(
  part: AssistantActivityPart,
  options: { keepEditInline: boolean; keepReasoningInline: boolean; groupActiveEdits?: boolean }
) {
  if (part.type === 'tool' && isPermissionRejectedToolError(part.state)) return false;
  if (
    part.type === 'tool' &&
    isAssistantActivityPartRunning(part) &&
    isAssistantActiveInlineToolPart(part, options.groupActiveEdits)
  ) {
    return false;
  }
  // Moving a thought out of its row, even one with only a title, would shift the transcript.
  if (part.type === 'reasoning' && options.keepReasoningInline) return false;
  return !options.keepEditInline || !isAssistantEditActivityPart(part);
}

export function getAssistantActivityGroupMap(
  messages: readonly MessageEntry[],
  includePart: (part: AssistantActivityPart) => boolean = () => true,
  isBoundaryPart: (part: Part) => boolean = () => true
) {
  const result = new Map<string, AssistantActivityGroupInfo[]>();
  let turnUserMessageId: string | null = null;
  let compactions: Map<string | null, CompactionPart[]> | undefined;
  let groupEntries: Array<{
    messageId: string;
    parentId: string;
    parts: AssistantActivityPart[];
  }> = [];

  const flush = () => {
    const markers = compactions;
    compactions = undefined;
    const owner = groupEntries[0];
    const ownerPart = owner?.parts[0];
    if (!owner || !ownerPart) {
      groupEntries = [];
      return;
    }

    const group: AssistantActivityGroupInfo = {
      key: `activity-segment\u0000${ownerPart.sessionID}\u0000${owner.parentId || turnUserMessageId || owner.messageId}\u0000${ownerPart.id}`,
      ownerMessageId: owner.messageId,
      ownerPartId: ownerPart.id,
      parts: groupEntries.flatMap((entry) => entry.parts),
      compactions: markers,
    };
    for (const entry of groupEntries) {
      const groups = result.get(entry.messageId);
      if (groups) groups.push(group);
      else result.set(entry.messageId, [group]);
    }
    groupEntries = [];
  };

  for (const entry of messages) {
    if (entry.info.role === 'user') {
      flush();
      turnUserMessageId = entry.info.id;
      continue;
    }

    // SAFETY: The surrounding shape or discriminator check establishes the AssistantMessage contract used below.
    if ((entry.info as AssistantMessage).mode === 'subagent') {
      flush();
      continue;
    }
    for (const part of entry.parts) {
      // Only real activity can own a disclosure or contribute to its counts. With no
      // adjacent activity, flush discards the markers instead of creating an empty row.
      if (isCompletedAutoCompaction(part)) {
        const previous = groupEntries.at(-1)?.parts.at(-1);
        const key = previous ? getAssistantActivityPartKey(previous) : null;
        compactions ??= new Map();
        const markers = compactions.get(key);
        if (markers) markers.push(part);
        else compactions.set(key, [part]);
        continue;
      }
      if (isAssistantActivityPart(part) && includePart(part)) {
        const previous = groupEntries.at(-1);
        if (previous?.messageId === entry.info.id) previous.parts.push(part);
        else {
          groupEntries.push({
            messageId: entry.info.id,
            // SAFETY: The surrounding shape or discriminator check establishes the AssistantMessage contract used below.
            parentId: (entry.info as AssistantMessage).parentID,
            parts: [part],
          });
        }
        continue;
      }
      if (isBoundaryPart(part)) flush();
    }
  }

  flush();
  return result;
}

export function preserveAssistantActivityGroupKeys(
  current: ReadonlyMap<string, readonly AssistantActivityGroupInfo[]>,
  previous: ReadonlyMap<string, readonly AssistantActivityGroupInfo[]>,
  options?: {
    pinPreviousOwner?: (
      group: AssistantActivityGroupInfo,
      previousGroup: AssistantActivityGroupInfo
    ) => boolean;
    /** Keys already claimed by groups earlier in the transcript, preserved separately. */
    claimedKeys?: ReadonlySet<string>;
  }
) {
  const previousGroupByPart = new Map<string, AssistantActivityGroupInfo>();
  const indexedGroups = new Set<AssistantActivityGroupInfo>();
  for (const groups of previous.values()) {
    for (const group of groups) {
      // A cross-message segment is shared by every participating message.
      if (indexedGroups.has(group)) continue;
      indexedGroups.add(group);
      for (const part of group.parts) {
        previousGroupByPart.set(`${part.sessionID}\u0000${part.messageID}\u0000${part.id}`, group);
      }
    }
  }

  const replacements = new Map<AssistantActivityGroupInfo, AssistantActivityGroupInfo>();
  const claimedPreviousKeys = new Set<string>(options?.claimedKeys);
  for (const groups of current.values()) {
    for (const group of groups) {
      if (replacements.has(group)) continue;

      const previousGroups = new Set(
        group.parts.flatMap((part) => {
          const previousGroup = previousGroupByPart.get(
            `${part.sessionID}\u0000${part.messageID}\u0000${part.id}`
          );
          return previousGroup ? [previousGroup] : [];
        })
      );
      const previousGroup = previousGroups.size === 1 ? [...previousGroups][0] : undefined;
      const preservedKey =
        previousGroup && !claimedPreviousKeys.has(previousGroup.key)
          ? previousGroup.key
          : group.key;
      const previousOwnerStillPresent =
        !!previousGroup &&
        group.parts.some(
          (part) =>
            part.messageID === previousGroup.ownerMessageId && part.id === previousGroup.ownerPartId
        );
      const ownerChanged =
        !!previousGroup &&
        (previousGroup.ownerMessageId !== group.ownerMessageId ||
          previousGroup.ownerPartId !== group.ownerPartId);
      // A later row can host the summary while the first part is still in the tray.
      // Once it groups, its details must open below the summary, never above it.
      const preserveOwner =
        previousGroup &&
        previousOwnerStillPresent &&
        ownerChanged &&
        options?.pinPreviousOwner?.(group, previousGroup);
      claimedPreviousKeys.add(preservedKey);
      if (preservedKey === group.key && !preserveOwner) {
        replacements.set(group, group);
        continue;
      }
      const replacement: AssistantActivityGroupInfo = { ...group, key: preservedKey };
      if (preserveOwner) {
        replacement.ownerMessageId = previousGroup.ownerMessageId;
        replacement.ownerPartId = previousGroup.ownerPartId;
      }
      replacements.set(group, replacement);
    }
  }

  return new Map(
    [...current].map(([messageId, groups]) => [
      messageId,
      groups.map((group) => replacements.get(group) ?? group),
    ])
  );
}

export function getAssistantActivityCountItems(parts: readonly AssistantActivityPart[]) {
  const counts = new Map<AssistantActivityKind, number>();
  for (const part of parts) {
    // Failed and aborted calls each count once by outcome, regardless of tool kind or file count.
    if (part.type === 'tool' && part.state.status === 'error') continue;
    const kind = getActivityKind(part);
    const count =
      kind === 'edits' && part.type === 'tool'
        ? getToolFileChanges(part.tool, part.state).filter((change) => !change.isSummary).length ||
          1
        : kind === 'changes' && part.type === 'tool'
          ? (getStepFileChanges(part.tool, part.state)?.otherCount ?? 0)
          : 1;
    counts.set(kind, (counts.get(kind) || 0) + count);
  }
  // Steps share a workspace with other work, so their unexplained changes overlap and repeat.
  // Count them only when nothing else describes the group.
  if (counts.size > 1) counts.delete('changes');

  return ACTIVITY_KIND_ORDER.flatMap((kind) => {
    const count = counts.get(kind);
    return count ? [{ kind, count, label: formatActivityCount(kind, count) }] : [];
  });
}

export function formatAssistantActivitySummary(parts: readonly AssistantActivityPart[]) {
  return formatAssistantActivityLabel(
    getAssistantActivityCountItems(parts),
    getAssistantActivityStatus(parts)
  );
}

export function formatAssistantActivityLabel(
  items: readonly { label: string }[],
  { failed, aborted }: { failed: number; aborted: number }
) {
  const labels = items.map((item) => item.label);
  if (aborted) labels.push(formatCount(aborted, 'tool aborted', 'tools aborted'));
  if (failed) labels.push(`${failed} failed`);
  return `Explored: ${labels.join(', ')}`;
}

export function getAssistantActivityStatus(parts: readonly AssistantActivityPart[]) {
  let running = false;
  let failed = 0;
  let aborted = 0;

  for (const part of parts) {
    running ||= isAssistantActivityPartRunning(part);
    if (part.type === 'reasoning') continue;
    if (part.type !== 'tool') continue;
    if (part.state.status !== 'error') continue;
    if (isAbortedToolError(part.state)) aborted += 1;
    else failed += 1;
  }

  return { running, failed, aborted };
}
