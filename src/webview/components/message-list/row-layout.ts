import {
  getAssistantActivityPartKey,
  isAssistantActivityPart,
  type AssistantActivityGroupInfo,
  type AssistantActivityPart,
} from '../../lib/assistant-activity';
import { isAbortedAssistantError } from '../../../shared/error-classification';
import { isAssistantMessage } from '../../lib/message-metrics';
import {
  isWorkspaceDirectoryText,
  shouldShowAssistantPartInline,
  showsCompactionDivider,
} from '../../lib/part-utils';
import { isReasoningPartVisible } from '../../lib/reasoning-content';
import {
  getToolFileChangeSignature,
  getToolInlineFileChangesLayoutSignature,
} from '../../lib/tool-file-change';
import type { MessageEntry, Part } from '../../types';
import { hasUserMessageContent, parseUserMessageContent } from '../../lib/user-message-content';
import { projectAutomaticActionMessageWithContent } from '../message/UserMessageContent';
import { getPresentationPartKey } from './streaming-presentation';
import { isPlanImplementationMessage } from './plan-actions';
import { getFollowupActionTitle } from '../../../shared/followups';
import { getStopProcessActionLabel } from '../../lib/background-process-action';
import {
  getFollowupExpansionKey,
  getPromptExpansionKey,
} from '../../lib/tool-call-expansion-state';

export type StreamingLayoutProjection = {
  partId: string | null;
  text: string;
  textByPartId?: ReadonlyMap<string, string>;
  hiddenPartKeys?: ReadonlySet<string>;
};

export type MessageBlockBoundary = {
  startsBordered: boolean;
  endsBordered: boolean;
  endsWithCompactAction?: boolean;
  signature: string;
};

export function sameMessageBlockBoundaries(
  previous: ReadonlyMap<string, MessageBlockBoundary>,
  next: ReadonlyMap<string, MessageBlockBoundary>
) {
  if (previous.size !== next.size) return false;
  for (const [messageId, boundary] of next) {
    const earlier = previous.get(messageId);
    if (
      !earlier ||
      earlier.startsBordered !== boundary.startsBordered ||
      earlier.endsBordered !== boundary.endsBordered ||
      earlier.endsWithCompactAction !== boundary.endsWithCompactAction ||
      earlier.signature !== boundary.signature
    ) {
      return false;
    }
  }
  return true;
}

type MessageBlockBoundaryOptions = {
  delayedActivityPartKeys?: ReadonlySet<string>;
  dialogSummaryMessageIds?: ReadonlySet<string>;
  expandedActivityGroup: (key: string) => boolean;
  exitingActivityPartKeys?: ReadonlySet<string>;
  modelChangeMessageIds?: ReadonlySet<string>;
  renderEmptyMessageIds: ReadonlySet<string>;
  retainedActivityPartKeys?: ReadonlySet<string>;
  showThinking: boolean;
  streaming?: StreamingLayoutProjection;
  trailingPermissionMessageIds?: ReadonlySet<string>;
  visibleActiveActivityPartKeys?: ReadonlySet<string>;
  waitingActivityPartKeys?: ReadonlySet<string>;
};

function orderBoundaryParts(
  parts: readonly Part[],
  waitingActivityPartKeys?: ReadonlySet<string>
): readonly Part[] {
  if (!waitingActivityPartKeys?.size) return parts;
  const ordered: Part[] = [];
  for (let index = 0; index < parts.length;) {
    if (!isAssistantActivityPart(parts[index]!)) {
      ordered.push(parts[index]!);
      index += 1;
      continue;
    }

    let end = index + 1;
    while (end < parts.length && isAssistantActivityPart(parts[end]!)) end += 1;
    const activityParts = parts.slice(index, end).filter(isAssistantActivityPart);
    ordered.push(
      ...activityParts.filter(
        (part) => !waitingActivityPartKeys.has(getAssistantActivityPartKey(part))
      ),
      ...activityParts.filter((part) =>
        waitingActivityPartKeys.has(getAssistantActivityPartKey(part))
      )
    );
    index = end;
  }
  return ordered;
}

export function getMessageBlockBoundaryMap(
  messages: readonly MessageEntry[],
  groups: ReadonlyMap<string, readonly AssistantActivityGroupInfo[]>,
  options: MessageBlockBoundaryOptions
) {
  const boundaries = new Map<string, MessageBlockBoundary>();

  for (const sourceMessage of messages) {
    // A retained user message reuses the parse that decided its projection.
    const { message, content } = projectAutomaticActionMessageWithContent(sourceMessage);
    const messageId = message.info.id;
    if (options.renderEmptyMessageIds.has(messageId)) {
      boundaries.set(messageId, {
        startsBordered: false,
        endsBordered: false,
        signature: 'empty',
      });
      continue;
    }

    if (message.info.role === 'user') {
      const parsed = content ?? parseUserMessageContent(message.parts);
      const hasContent =
        hasUserMessageContent(parsed) || message.info.summary?.diffsOmitted === true;
      const followup =
        !message.info.originSessionID &&
        getFollowupActionTitle(message.info, message.parts) !== null;
      const expandedFollowup =
        followup && options.expandedActivityGroup(getFollowupExpansionKey(messageId));
      const origin = message.info.originSessionID ? ':origin' : '';
      const expandedPrompt =
        !followup && options.expandedActivityGroup(getPromptExpansionKey(messageId));
      const compactAction =
        hasContent &&
        !origin &&
        (followup ||
          isPlanImplementationMessage(message.info, message.parts) ||
          getStopProcessActionLabel(message.info, message.parts) !== null);
      const hasBorder = hasContent && !compactAction;
      const interruptedStart = options.modelChangeMessageIds?.has(messageId) ?? false;
      const interruptedEnd =
        (options.dialogSummaryMessageIds?.has(messageId) ?? false) ||
        parsed.automaticActions.length > 0;
      boundaries.set(messageId, {
        startsBordered: hasBorder && !interruptedStart,
        endsBordered: hasBorder && !interruptedEnd,
        endsWithCompactAction: compactAction && !expandedFollowup && !interruptedEnd,
        signature: `user:${hasContent ? 'content' : 'empty'}:${hasBorder && !interruptedStart ? 'b' : 'u'}:${hasBorder && !interruptedEnd ? 'b' : 'u'}${origin}${expandedPrompt ? ':prompt-open' : ''}${expandedFollowup ? ':followup-open' : ''}${parsed.automaticActions.length ? `:${parsed.automaticActions.join('|')}` : ''}`,
      });
      continue;
    }

    const messageGroups = groups.get(messageId) ?? [];
    const groupByPartKey = new Map(
      messageGroups.flatMap((group) =>
        group.parts.map((part) => [getAssistantActivityPartKey(part), group] as const)
      )
    );
    const blocks: boolean[] = [];
    const renderedGroupKeys = new Set<string>();
    const renderedActiveSummaryKeys = new Set<string>();

    for (const part of orderBoundaryParts(message.parts, options.waitingActivityPartKeys)) {
      if (options.streaming?.hiddenPartKeys?.has(getPresentationPartKey(part))) continue;
      if (part.type === 'text') {
        if (hasVisibleProjectedText(part, options.streaming)) blocks.push(false);
        continue;
      }
      if (part.type === 'reasoning' && !options.showThinking) continue;
      if (!shouldShowAssistantPartInline(part, false)) continue;

      if (!isAssistantActivityPart(part)) {
        blocks.push(isBorderedAssistantPart(part));
        continue;
      }

      const partKey = getAssistantActivityPartKey(part);
      if (options.delayedActivityPartKeys?.has(partKey)) continue;
      if (
        options.visibleActiveActivityPartKeys?.has(partKey) ||
        options.retainedActivityPartKeys?.has(partKey) ||
        options.exitingActivityPartKeys?.has(partKey)
      ) {
        const activeGroup = groupByPartKey.get(partKey);
        if (
          activeGroup?.ownerMessageId === messageId &&
          !renderedActiveSummaryKeys.has(activeGroup.key)
        ) {
          renderedActiveSummaryKeys.add(activeGroup.key);
          blocks.push(false);
        }
        blocks.push(true);
        continue;
      }

      const group = groupByPartKey.get(partKey);
      if (!group) {
        blocks.push(true);
        continue;
      }
      if (renderedGroupKeys.has(group.key)) continue;
      renderedGroupKeys.add(group.key);
      if (group.ownerMessageId === messageId) blocks.push(false);
      if (options.expandedActivityGroup(group.key)) blocks.push(true);
    }

    if (message.info.error && !isAbortedAssistantError(message.info.error)) blocks.push(true);
    if (options.trailingPermissionMessageIds?.has(messageId)) blocks.push(true);
    if (options.modelChangeMessageIds?.has(messageId)) blocks.unshift(false);
    if (options.dialogSummaryMessageIds?.has(messageId)) blocks.push(false);
    let borderedPairCount = 0;
    for (let index = 1; index < blocks.length; index += 1) {
      if (blocks[index - 1] && blocks[index]) borderedPairCount += 1;
    }

    boundaries.set(messageId, {
      startsBordered: blocks[0] === true,
      endsBordered: blocks.at(-1) === true,
      signature: `${blocks[0] ? 'b' : 'u'}:${blocks.at(-1) ? 'b' : 'u'}:${borderedPairCount}`,
    });
  }

  return boundaries;
}

export function getBorderedAdjacencyLayoutSignatures(
  messages: readonly { info: { id: string } }[],
  boundaries: ReadonlyMap<string, MessageBlockBoundary>,
  renderEmptyMessageIds: ReadonlySet<string>
) {
  return getBorderedAdjacencyLayoutSegment(messages, boundaries, renderEmptyMessageIds).signatures;
}

export type BorderedAdjacencyAnchor = { messageId: string; boundary: MessageBlockBoundary };

/** Continues adjacency from the last visible message of an earlier transcript segment. */
export function getBorderedAdjacencyLayoutSegment(
  messages: readonly { info: { id: string } }[],
  boundaries: ReadonlyMap<string, MessageBlockBoundary>,
  renderEmptyMessageIds: ReadonlySet<string>,
  previous: BorderedAdjacencyAnchor | null = null
) {
  const signatures = new Map<string, string>();
  let previousVisible = previous;

  for (const message of messages) {
    const messageId = message.info.id;
    const boundary = boundaries.get(messageId);
    if (!boundary) continue;
    const followsBordered =
      !!previousVisible?.boundary.endsBordered &&
      boundary.startsBordered &&
      !renderEmptyMessageIds.has(messageId);
    // Opening a follow-up changes the next visible reply's top padding too.
    const spacing = previousVisible?.boundary.endsWithCompactAction
      ? 'compact'
      : followsBordered
        ? 'tight'
        : 'normal';
    signatures.set(
      messageId,
      `${boundary.signature}\u0000${previousVisible?.messageId ?? ''}\u0000${spacing}`
    );
    if (!renderEmptyMessageIds.has(messageId)) previousVisible = { messageId, boundary };
  }

  return { signatures, lastVisible: previousVisible };
}

export function getAssistantFlowSpacingSize(
  blocks: readonly {
    startsBordered: boolean;
    endsBordered: boolean;
    permissionPrompt?: boolean;
    startsSummary?: boolean;
  }[],
  gap: number,
  summaryAfterBorderedGap = 0
): number {
  let spacing = Math.max(0, blocks.length - 1) * gap;
  for (let index = 1; index < blocks.length; index += 1) {
    const previous = blocks[index - 1]!;
    const current = blocks[index]!;
    if (
      (previous.endsBordered && (current.startsBordered || current.permissionPrompt)) ||
      (previous.permissionPrompt && current.startsBordered)
    ) {
      spacing -= gap * 0.25;
    } else if (previous.endsBordered && current.startsSummary) {
      spacing += summaryAfterBorderedGap;
    }
  }
  return spacing;
}

function isBorderedAssistantPart(part: Part) {
  return (
    part.type === 'tool' ||
    part.type === 'reasoning' ||
    part.type === 'file' ||
    part.type === 'agent'
  );
}

export function getInlinePreviewLayoutSignatures(
  messages: readonly { info: { id: string }; parts: readonly Part[] }[],
  enabled: boolean
) {
  const signatures = new Map<string, string>();
  if (!enabled) return signatures;

  for (const message of messages) {
    const partSignatures: string[] = [];
    for (const part of message.parts) {
      if (part.type !== 'tool') continue;
      // Deferred history keeps file identities but fetches preview bodies only while mounted.
      // Its unmounted heights must still be invalidated when previews are toggled.
      const deferredFiles = part.deferred
        ? getToolFileChangeSignature(part.tool, part.state)
        : null;
      const signature =
        getToolInlineFileChangesLayoutSignature(part.tool, part.state) ??
        (deferredFiles ? `deferred:${part.deferred}:${deferredFiles}` : null);
      if (signature) {
        const cardLayout = part.state.status === 'completed' ? 'preview-only' : 'preview-with-card';
        partSignatures.push(`${part.id}:${cardLayout}:${signature}`);
      }
    }
    if (partSignatures.length > 0) {
      signatures.set(message.info.id, partSignatures.join('\u0000'));
    }
  }
  return signatures;
}

export function getCompactActivityLayoutSignatures(
  messages: readonly {
    info: { id: string; role: 'user' | 'assistant' };
    parts: readonly Part[];
  }[],
  getPresentationState: (part: AssistantActivityPart) => string = () => ''
) {
  const signatures = new Map<string, string>();

  for (const message of messages) {
    if (message.info.role !== 'assistant') continue;
    const activityPartIds = message.parts.flatMap((part) => {
      if (!isAssistantActivityPart(part)) return [];
      const presentationState = getPresentationState(part);
      return [presentationState ? `${part.id}:${presentationState}` : part.id];
    });
    if (activityPartIds.length > 0) {
      signatures.set(message.info.id, activityPartIds.join('\u0000'));
    }
  }
  return signatures;
}

export function getThinkingLayoutSignatures(
  messages: readonly {
    info: { id: string; role: 'user' | 'assistant' };
    parts: readonly Part[];
  }[],
  enabled: boolean,
  expandedMessageIds: ReadonlySet<string> = new Set()
) {
  const signatures = new Map<string, string>();
  if (!enabled) return signatures;

  for (const message of messages) {
    if (message.info.role !== 'assistant') continue;
    const reasoningPartIds = message.parts.flatMap((part) =>
      part.type === 'reasoning' && isReasoningPartVisible(part) ? [part.id] : []
    );
    if (reasoningPartIds.length > 0) {
      const expansionState = expandedMessageIds.has(message.info.id) ? 'expanded' : 'collapsed';
      signatures.set(message.info.id, `${expansionState}\u0000${reasoningPartIds.join('\u0000')}`);
    }
  }
  return signatures;
}

export function getErrorDetailsLayoutSignatures(
  messages: readonly {
    info: { id: string; role: 'user' | 'assistant'; error?: unknown };
  }[],
  expandedMessageIds: ReadonlySet<string>
) {
  return new Map(
    messages.flatMap((message) =>
      message.info.role === 'assistant' && message.info.error
        ? [[message.info.id, expandedMessageIds.has(message.info.id) ? 'expanded' : 'collapsed']]
        : []
    )
  );
}

export function getCompactActivityDisclosureLayoutSignatures(
  groups: ReadonlyMap<string, readonly AssistantActivityGroupInfo[]>,
  isExpanded: (key: string) => boolean,
  getPartLayoutState?: (part: AssistantActivityPart) => string
) {
  const groupSignatures = new Map<AssistantActivityGroupInfo, string>();
  return new Map(
    [...groups].map(([messageId, messageGroups]) => [
      messageId,
      messageGroups
        .map((group) => {
          const cached = groupSignatures.get(group);
          if (cached !== undefined) return cached;
          const partSignature = group.parts
            .map(
              (part) => `${part.messageID}\u0000${part.id}\u0000${getPartLayoutState?.(part) ?? ''}`
            )
            .join('\u0002');
          const expanded = isExpanded(group.key);
          const markers =
            expanded && group.compactions
              ? JSON.stringify(
                  [...group.compactions].map(([key, parts]) => [
                    key,
                    parts.map((part) => [part.id, part.overflow]),
                  ])
                )
              : '';
          const signature = `${group.key}\u0000${group.ownerMessageId}\u0000${group.ownerPartId}\u0000${expanded ? 'expanded' : 'collapsed'}\u0000${partSignature}${markers}`;
          groupSignatures.set(group, signature);
          return signature;
        })
        .join('\u0001'),
    ])
  );
}

export function getRenderEmptyMessageIds(
  messages: readonly MessageEntry[],
  groups: ReadonlyMap<string, readonly AssistantActivityGroupInfo[]>,
  isExpanded: (key: string) => boolean,
  transitionActivityPartKeys?: {
    delayed: ReadonlySet<string>;
    visibleActive: ReadonlySet<string>;
    retained: ReadonlySet<string>;
    exiting: ReadonlySet<string>;
  },
  streaming?: StreamingLayoutProjection
) {
  const result = new Set<string>();
  const groupByPartKey = new Map<string, AssistantActivityGroupInfo>();
  const indexedGroups = new Set<AssistantActivityGroupInfo>();
  for (const messageGroups of groups.values()) {
    for (const group of messageGroups) {
      if (indexedGroups.has(group)) continue;
      indexedGroups.add(group);
      for (const part of group.parts) {
        groupByPartKey.set(getAssistantActivityPartKey(part), group);
      }
    }
  }

  for (const sourceMessage of messages) {
    const { message, content } = projectAutomaticActionMessageWithContent(sourceMessage);
    if (message.info.role === 'user') {
      const parsed = content ?? parseUserMessageContent(message.parts);
      if (
        !hasUserMessageContent(parsed) &&
        parsed.automaticActions.length === 0 &&
        !message.parts.some(showsCompactionDivider) &&
        message.info.summary?.diffsOmitted !== true
      ) {
        result.add(message.info.id);
      }
      continue;
    }
    if (
      !isAssistantMessage(message.info) ||
      (message.info.error && !isAbortedAssistantError(message.info.error))
    ) {
      continue;
    }
    const messageGroups = groups.get(message.info.id) ?? [];
    let hasVisibleRowContent = false;

    for (const part of message.parts) {
      if (streaming?.hiddenPartKeys?.has(getPresentationPartKey(part))) continue;
      const visible =
        part.type === 'text'
          ? hasVisibleProjectedText(part, streaming)
          : shouldShowAssistantPartInline(part);
      if (!visible) continue;
      if (!isAssistantActivityPart(part)) {
        hasVisibleRowContent = true;
        break;
      }

      const partKey = getAssistantActivityPartKey(part);
      if (transitionActivityPartKeys?.delayed.has(partKey)) continue;
      if (
        transitionActivityPartKeys?.visibleActive.has(partKey) ||
        transitionActivityPartKeys?.retained.has(partKey) ||
        transitionActivityPartKeys?.exiting.has(partKey)
      ) {
        hasVisibleRowContent = true;
        break;
      }

      const group = groupByPartKey.get(partKey);
      if (
        !group ||
        !messageGroups.includes(group) ||
        group.ownerMessageId === message.info.id ||
        isExpanded(group.key)
      ) {
        hasVisibleRowContent = true;
        break;
      }
    }

    if (!hasVisibleRowContent) result.add(message.info.id);
  }

  return result;
}

export function hasVisibleProjectedText(
  part: { id: string; text: string },
  streaming?: StreamingLayoutProjection
) {
  const text =
    streaming?.textByPartId?.get(part.id) ??
    (part.id === streaming?.partId ? streaming.text || part.text : part.text);
  return text.trim().length > 0 && !isWorkspaceDirectoryText(text);
}

export function getChangedInlinePreviewMessageIds(
  previous: ReadonlyMap<string, string>,
  current: ReadonlyMap<string, string>,
  currentMessageIds: ReadonlySet<string>
) {
  return [...new Set([...previous.keys(), ...current.keys()])].filter(
    (messageId) =>
      currentMessageIds.has(messageId) && previous.get(messageId) !== current.get(messageId)
  );
}
