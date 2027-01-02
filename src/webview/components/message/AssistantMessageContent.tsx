import { ariaBoolean } from '../../lib/aria';
import {
  createEffect,
  For,
  Show,
  createMemo,
  createSignal,
  mapArray,
  onCleanup,
  onSettled,
  untrack,
} from 'solid-js';
import { Portal } from '@solidjs/web';
import type { ProviderErrorDetailRow } from '../../../shared/error-classification';
import {
  formatAssistantActivityLabel,
  getAssistantActivityCountItems,
  getAssistantActivityPartKey,
  getAssistantActivityStatus,
  isAssistantActivityPart,
  isAssistantActivityPartRunning,
  isAssistantEditActivityPart,
  isUnmatchedStepFilesPart,
  shouldCompactAssistantActivityPart,
  type AssistantActivityGroupInfo,
  type AssistantActivityPart,
} from '../../lib/assistant-activity';
import { groupActiveEdits, isLoading } from '../../lib/state';
import {
  editPencilIcon,
  expandIcon,
  fingerprintCircleIcon,
  flashIcon,
  helpCircleIcon,
  languageIcon,
  lightBulbIcon,
  multiplePagesEmptyIcon,
  navArrowRightIcon,
  pageIcon,
  searchIcon,
  sparksIcon,
  terminalIcon,
  triangleIcon,
  undoIcon,
  warningCircleIcon,
  wrenchIcon,
  xmarkIcon,
} from '../../lib/ui-icons';
import { markMeasuredEntrancePending, prepareMeasuredEntrance } from '../../lib/measured-entrance';
import { prepareForMessageBlockRemoval } from '../../lib/message-list-layout';
import { getSmoothBottomFollowTop } from '../message-list/scrolling';
import { modalFocus } from '../../lib/modal-focus';
import {
  getFinalAssistantTextPartId,
  isFileEditPart,
  shouldShowAssistantPartInHighlightedCard,
  shouldShowAssistantPartInline,
} from '../../lib/part-utils';
import { getFileEditRuns } from '../../lib/file-edit-totals';
import { getToolFileChanges } from '../../lib/tool-file-change';
import { getToolKind, isStepFilesTool } from '../../lib/tool-normalization';
import type { ToolCallPermissionMatch } from '../../lib/tool-call-matching';
import {
  getAssistantErrorDetailsExpansionKey,
  getMessageBlockExpanded,
  setMessageBlockExpanded,
  trackMessageBlockExpansionState,
} from '../../lib/tool-call-expansion-state';
import type {
  AssistantMessage,
  CompactionPart,
  Part,
  QuestionRequest,
  TextPart,
  ToolPart,
} from '../../types';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { MessagePart } from '../MessagePart';
import { PermissionPrompt } from '../PermissionPrompt';
import { createAltKeyTracker, markAltAsUsed } from '../alt-key-tracker';
import { UiIcon } from '../UiIcon';
import { CopyIconButton } from '../CopyIconButton';

type AssistantRenderItem =
  | { kind: 'part'; key: string; part: Part }
  | { kind: 'file-edit-stack'; key: string; parts: ToolPart[] }
  | { kind: 'active-activity-tray'; key: string; parts: AssistantActivityPart[] }
  | { kind: 'activity-group'; key: string; parts: AssistantActivityPart[] };

type AssistantRenderEntry = {
  key: string;
  item: () => AssistantRenderItem;
};

function borderedFlowClasses(startsBordered: boolean, endsBordered = startsBordered) {
  return `${startsBordered ? ' assistant-flow-block-starts-bordered' : ''}${endsBordered ? ' assistant-flow-block-ends-bordered' : ''}`;
}

function isBorderedFlowPart(part: Part) {
  return (
    part.type === 'tool' ||
    part.type === 'reasoning' ||
    part.type === 'file' ||
    part.type === 'agent'
  );
}

function getActivityGroupRevealTrackingKey(parts: readonly AssistantActivityPart[]) {
  return `activity-group:${parts[0]!.id}`;
}

function getRevealTrackingKey(item: AssistantRenderItem) {
  if (item.kind === 'activity-group') return getActivityGroupRevealTrackingKey(item.parts);
  // File metadata can arrive after the same tool has already painted as Editing.
  // Changing its wrapper to an edit stack must not replay the entrance height.
  if (item.kind === 'file-edit-stack') {
    return `part:${item.key.slice('file-edit-stack:'.length)}`;
  }
  return item.key;
}

const COMPACTION_BOUNDARY_RE =
  /^(?: {0,3}(?:-(?:[ \t]*-){2,}|\*(?:[ \t]*\*){2,}|_(?:[ \t]*_){2,})[ \t]*\r?\n)+|(?:\r?\n(?: {0,3}(?:-(?:[ \t]*-){2,}|\*(?:[ \t]*\*){2,}|_(?:[ \t]*_){2,})[ \t]*))+[ \t]*(?:\r?\n\s*)*$/g;
const { pressed: readModeAltPressed, retain: retainReadModeAltListener } = createAltKeyTracker();

export function stripCompactionBoundaryMarkdown(text: string, preserveTrailingWhitespace = false) {
  const stripped = text.replace(COMPACTION_BOUNDARY_RE, '');
  return preserveTrailingWhitespace ? stripped : stripped.trim();
}

export function getAssistantContainerVariant(params: {
  isUser: boolean;
  isSubagent: boolean;
  hasStructuredAssistantParts: boolean;
  layoutParts: Part[];
  highlightFinalAnswer: boolean;
  hasError: boolean;
}): 'bare' | 'plain' | false {
  if (params.isUser) return false;
  if (params.hasError) return 'plain';

  const parts = params.layoutParts;
  const textPartCount = parts.filter((part) => part.type === 'text').length;
  const hasReasoningPart = parts.some((part) => part.type === 'reasoning');

  if (params.highlightFinalAnswer && textPartCount >= 1) {
    return 'plain';
  }

  if (!params.highlightFinalAnswer) {
    return 'plain';
  }

  if (parts.length === 0) return false;

  if (params.highlightFinalAnswer && textPartCount === 0) {
    return parts.length === 1 && parts[0]!.type === 'tool' && !isFileEditPart(parts[0]!)
      ? 'bare'
      : 'plain';
  }

  if (params.highlightFinalAnswer && textPartCount >= 1 && hasReasoningPart) {
    return 'plain';
  }

  if (parts.length !== 1) {
    if (
      !params.highlightFinalAnswer &&
      textPartCount >= 1 &&
      (params.hasStructuredAssistantParts || params.isSubagent)
    ) {
      return 'plain';
    }
    if (
      params.highlightFinalAnswer &&
      textPartCount >= 1 &&
      (params.hasStructuredAssistantParts || params.isSubagent)
    ) {
      return 'plain';
    }
    return false;
  }

  const part = parts[0]!;
  if (part.type === 'reasoning') return 'bare';
  return part.type === 'tool' && !isFileEditPart(part) ? 'bare' : false;
}

function shouldShowReadModeToggle(text: string): boolean {
  let start = 0;
  let end = text.length;
  while (start < end && text[start]!.trim().length === 0) start += 1;
  while (end > start && text[end - 1]!.trim().length === 0) end -= 1;

  if (end <= start) return false;
  if (end - start >= 420) return true;

  let lineCount = 1;
  for (let index = start; index < end; index += 1) {
    const char = text[index];
    if (char === '\r') {
      lineCount += 1;
      if (text[index + 1] === '\n') index += 1;
    } else if (char === '\n') {
      lineCount += 1;
    }

    if (lineCount >= 8) return true;
  }

  return false;
}

/** Merges consecutive same-file edits into one card unless `chat.groupActiveEdits` is on. */
export function deduplicateFileEdits(parts: Part[], merge = !groupActiveEdits()): Part[] {
  return getDeduplicatedPartEntries(parts, merge).map((entry) => entry.part);
}

function getDeduplicatedPartEntries(
  parts: Part[],
  merge = !groupActiveEdits()
): Array<{ key: string; part: Part }> {
  return getFileEditRuns(parts, merge);
}

function samePartList(previous: readonly Part[], next: readonly Part[]) {
  return previous.length === next.length && previous.every((part, index) => part === next[index]);
}

const MAX_VISIBLE_ACTIVE_ACTIVITY_ITEMS = 1;

function prepareActiveActivityItemsViewport(element: HTMLDivElement) {
  let updateQueued = false;
  let previousItemSignature = '';
  const observedItems = new Set<Element>();
  let followFrame = 0;
  let followPaused = false;
  let lastScrollTop = element.scrollTop;
  let disposed = false;
  const cancelFollow = () => {
    if (followFrame) cancelAnimationFrame(followFrame);
    followFrame = 0;
  };
  const followLatest = () => {
    if (followFrame || followPaused || disposed || !element.isConnected) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      element.scrollTop = element.scrollHeight;
      return;
    }
    let previousTime = performance.now() - 16;
    const schedule = () => {
      let scheduled = true;
      const id = requestAnimationFrame((now) => {
        scheduled = false;
        followFrame = 0;
        if (followPaused || disposed || !element.isConnected) return;
        const target = Math.max(0, element.scrollHeight - element.clientHeight);
        const elapsed = Math.min(32, Math.max(1, now - previousTime));
        const top = element.scrollTop;
        element.scrollTop = Math.min(
          getSmoothBottomFollowTop(top, target, elapsed),
          top + Math.max(1, elapsed / 2)
        );
        previousTime = now;
        if (target - element.scrollTop > 1) schedule();
      });
      if (scheduled) followFrame = id;
    };
    schedule();
  };
  const pauseFollow = () => {
    followPaused = true;
    cancelFollow();
  };
  const onWheel = (event: WheelEvent) => {
    if (event.deltaY !== 0) pauseFollow();
  };
  const onPointerDown = (event: PointerEvent) => {
    if (event.pointerType === 'touch' || event.target === element) pauseFollow();
  };
  const onScroll = () => {
    const top = element.scrollTop;
    if (top > lastScrollTop && element.scrollHeight - element.clientHeight - top <= 1)
      followPaused = false;
    lastScrollTop = top;
  };
  element.addEventListener('wheel', onWheel, { passive: true });
  element.addEventListener('pointerdown', onPointerDown);
  element.addEventListener('scroll', onScroll, { passive: true });

  const update = () => {
    updateQueued = false;
    if (!element.isConnected) return;

    const expandedItem = element.querySelector<HTMLElement>(
      ':scope > .assistant-active-activity-item:has(.tool-invocation-chevron.expanded, .thinking-chevron.expanded)'
    );
    const items = expandedItem
      ? [expandedItem]
      : [
          ...element.querySelectorAll<HTMLElement>(
            ':scope > .assistant-active-activity-item:not(.is-exiting)'
          ),
        ];
    // Only the first rows are visible, so more rows always overflow the box.
    element.toggleAttribute('data-scrollable', items.length > MAX_VISIBLE_ACTIVE_ACTIVITY_ITEMS);
    for (const item of items) {
      if (observedItems.has(item)) continue;
      observedItems.add(item);
      resizeObserver?.observe(item);
    }
    for (const item of observedItems) {
      // SAFETY: The surrounding shape or discriminator check establishes the HTMLElement contract used below.
      if (items.includes(item as HTMLElement)) continue;
      observedItems.delete(item);
      resizeObserver?.unobserve(item);
    }

    if (items.length > MAX_VISIBLE_ACTIVE_ACTIVITY_ITEMS) {
      const firstItem = items[0]!;
      const lastVisibleItem = items[MAX_VISIBLE_ACTIVE_ACTIVITY_ITEMS - 1]!;
      const firstItemContent = firstItem.querySelector<HTMLElement>(
        '.assistant-active-activity-item-content'
      );
      const firstItemPadding = firstItemContent
        ? Number.parseFloat(getComputedStyle(firstItemContent).paddingTop) || 0
        : 0;
      const maxHeight =
        lastVisibleItem.offsetTop +
        lastVisibleItem.offsetHeight -
        firstItem.offsetTop -
        firstItemPadding;
      if (maxHeight > 0) {
        element.style.setProperty('--assistant-active-activity-items-max-height', `${maxHeight}px`);
      }
    } else {
      element.style.removeProperty('--assistant-active-activity-items-max-height');
    }

    const itemSignature = items.map((item) => item.dataset.activityPartId).join('\u0000');
    if (items.length <= 1) {
      cancelFollow();
      if (itemSignature !== previousItemSignature) element.scrollTop = 0;
    } else {
      followLatest();
    }
    if (itemSignature === previousItemSignature) return;
    previousItemSignature = itemSignature;
  };
  const queueUpdate = () => {
    if (updateQueued) return;
    updateQueued = true;
    queueMicrotask(update);
  };
  const resizeObserver =
    globalThis.ResizeObserver === undefined ? null : new globalThis.ResizeObserver(queueUpdate);
  const mutationObserver = new MutationObserver(queueUpdate);
  mutationObserver.observe(element, {
    attributes: true,
    attributeFilter: ['class'],
    childList: true,
    subtree: true,
  });
  queueUpdate();

  return () => {
    disposed = true;
    cancelFollow();
    element.removeEventListener('wheel', onWheel);
    element.removeEventListener('pointerdown', onPointerDown);
    element.removeEventListener('scroll', onScroll);
    mutationObserver.disconnect();
    resizeObserver?.disconnect();
  };
}

export function getFileEditStackRenderKey(
  parts: readonly ToolPart[],
  renderKeys?: ReadonlyMap<string, string>
) {
  // Preview geometry is invalidated by row-layout, not by remounting the stack.
  return `file-edit-stack:${renderKeys?.get(parts[0]!.id) ?? parts[0]!.id}`;
}

export function AssistantMessageContent(props: {
  info: AssistantMessage;
  parts: Part[];
  errorMessage?: string | null;
  errorDetails?: { summary: string | null; rows: ProviderErrorDetailRow[] } | null;
  errorIsNotice?: boolean;
  errorAction?: { label: string; run: () => void } | undefined;
  errorRetryAt?: number;
  onRetry?: (() => void) | undefined;
  highlightFinalAnswer?: boolean;
  highlightPlanningAnswer?: boolean;
  suppressHighlightedCardMetaParts?: boolean;
  isLastAssistant?: boolean;
  nearViewport?: boolean;
  outerListVirtualized?: boolean;
  textForPart: (part: Part) => string | null;
  isPartStreaming?: (part: Part) => boolean;
  allowInitialItemReveal?: boolean;
  claimItemReveal?: (messageId: string, renderKey: string) => boolean;
  questionRequestForTool?: (part: ToolPart) => QuestionRequest | null;
  permissionMatchForTool?: (part: ToolPart) => ToolCallPermissionMatch | null;
  awaitingRejection?: (part: ToolPart) => boolean;
  compactActivityGroups?: readonly AssistantActivityGroupInfo[] | null;
  retainedActivityPartKeys?: ReadonlySet<string>;
  exitingActivityPartKeys?: ReadonlySet<string>;
  visibleActiveActivityPartKeys?: ReadonlySet<string>;
  groupedActiveActivityPartKeys?: ReadonlySet<string>;
  runningToolCounts?: ReadonlyMap<string, number>;
  keepReasoningInline?: boolean;
  expandReasoning?: boolean;
}) {
  const partEntries = createMemo(() => getDeduplicatedPartEntries(props.parts));
  const dedupedParts = createMemo(() => partEntries().map((entry) => entry.part));
  const partRenderKeys = createMemo(
    () => new Map(partEntries().map((entry) => [entry.part.id, entry.key]))
  );
  const [readModeOpen, setReadModeOpen] = createSignal(false);
  const [retrySeconds, setRetrySeconds] = createSignal<number>();
  createEffect(
    () => props.errorRetryAt,
    (retryAt) => {
      const cleanups: Array<() => void> = [];

      if (retryAt === undefined) {
        setRetrySeconds(undefined);
        return () => {
          for (const cleanup of cleanups.toReversed()) cleanup();
        };
      }
      const update = () => setRetrySeconds(Math.max(0, Math.ceil((retryAt - Date.now()) / 1000)));
      update();
      const timer = setInterval(update, 250);
      cleanups.push(() => clearInterval(timer));

      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    }
  );
  const errorDetailsExpansionKey = () => getAssistantErrorDetailsExpansionKey(props.info.id);
  // Writable derived state: the remembered expansion is the seed, and it follows a new key.
  const [errorDetailsOpen, setErrorDetailsOpen] = createSignal(
    () => getMessageBlockExpanded(errorDetailsExpansionKey()) ?? false
  );
  const errorDetailsId = () => `assistant-error-details-${props.info.id}`;
  const toggleErrorDetails = () => {
    const open = !errorDetailsOpen();
    setMessageBlockExpanded(errorDetailsExpansionKey(), open);
    setErrorDetailsOpen(open);
  };
  const displayParts = createMemo(() => {
    const visibleParts = dedupedParts().filter(
      (part) => part.type !== 'tool' || shouldShowAssistantPartInline(part)
    );
    return props.suppressHighlightedCardMetaParts
      ? visibleParts.filter((part) => {
          if (part.type === 'text') {
            const effectiveText = props.textForPart(part) ?? part.text;
            return shouldShowAssistantPartInHighlightedCard({ ...part, text: effectiveText });
          }
          return shouldShowAssistantPartInHighlightedCard(part);
        })
      : visibleParts;
  });
  const orderedDisplayParts = createMemo(() => {
    const parts = displayParts();
    const ordered: Part[] = [];

    for (let index = 0; index < parts.length;) {
      const part = parts[index]!;
      if (!isAssistantActivityPart(part)) {
        ordered.push(part);
        index += 1;
        continue;
      }

      let end = index + 1;
      while (end < parts.length && isAssistantActivityPart(parts[end]!)) end += 1;
      const activityParts = parts.slice(index, end);
      const waitingParts = activityParts.filter(
        (candidate): candidate is ToolPart =>
          candidate.type === 'tool' && !!props.permissionMatchForTool?.(candidate)
      );
      if (waitingParts.length === 0) {
        ordered.push(...activityParts);
      } else {
        const waitingIds = new Set(waitingParts.map((candidate) => candidate.id));
        ordered.push(
          ...activityParts.filter((candidate) => !waitingIds.has(candidate.id)),
          ...waitingParts
        );
      }
      index = end;
    }

    return ordered;
  });
  const trailingPermissionMatch = createMemo(() => {
    for (const part of orderedDisplayParts()) {
      if (part.type !== 'tool' || props.questionRequestForTool?.(part)) continue;
      const match = props.permissionMatchForTool?.(part);
      if (match?.isActive && match.isPrimaryOwner) return match;
    }
    return null;
  });
  const isLocallyCompactActivityCandidate = (part: Part): part is AssistantActivityPart =>
    isAssistantActivityPart(part) &&
    shouldCompactAssistantActivityPart(part, {
      keepEditInline:
        props.info.time.completed === undefined && !props.info.error && !groupActiveEdits(),
      keepReasoningInline: !!props.keepReasoningInline,
      groupActiveEdits: groupActiveEdits(),
    }) &&
    (part.type !== 'tool' ||
      (!props.questionRequestForTool?.(part) &&
        !props.permissionMatchForTool?.(part) &&
        !props.awaitingRejection?.(part)));
  const isLocallyCompactActivityPart = (part: Part): part is AssistantActivityPart =>
    isLocallyCompactActivityCandidate(part) &&
    !isAssistantActivityPartRunning(part) &&
    !props.retainedActivityPartKeys?.has(getAssistantActivityPartKey(part));
  const isActiveActivityTrayPart = (part: Part) => {
    if (!isLocallyCompactActivityCandidate(part)) return false;
    const key = getAssistantActivityPartKey(part);
    return (
      // Completion can reach projection before the lifecycle assigns retention.
      (props.visibleActiveActivityPartKeys
        ? props.visibleActiveActivityPartKeys.has(key)
        : isAssistantActivityPartRunning(part)) ||
      !!props.retainedActivityPartKeys?.has(key) ||
      !!props.exitingActivityPartKeys?.has(key)
    );
  };
  const effectiveCompactActivityGroups = createMemo<readonly AssistantActivityGroupInfo[] | null>(
    () => {
      if (props.compactActivityGroups !== undefined) return props.compactActivityGroups;
      if (props.info.mode === 'subagent') return null;

      const groups: AssistantActivityGroupInfo[] = [];
      let activityParts: AssistantActivityPart[] = [];
      const flush = () => {
        const ownerPart = activityParts[0];
        if (!ownerPart) return;
        groups.push({
          key: `activity-segment\u0000${props.info.sessionID}\u0000${props.info.id}\u0000${ownerPart.id}`,
          ownerMessageId: props.info.id,
          ownerPartId: ownerPart.id,
          parts: activityParts,
        });
        activityParts = [];
      };
      for (const part of orderedDisplayParts()) {
        if (isLocallyCompactActivityPart(part)) activityParts.push(part);
        // Preview lifecycle is not a semantic boundary between completed siblings.
        else if (!isLocallyCompactActivityCandidate(part)) flush();
      }
      flush();
      return groups.length > 0 ? groups : null;
    }
  );
  const compactActivityGroupByPartKey = createMemo(
    () =>
      new Map<string, AssistantActivityGroupInfo>(
        effectiveCompactActivityGroups()?.flatMap((group) =>
          group.parts.flatMap((part) =>
            isLocallyCompactActivityCandidate(part)
              ? [[getAssistantActivityPartKey(part), group] as const]
              : []
          )
        ) || []
      )
  );
  const getCompactActivitySummaryPartId = (group: AssistantActivityGroupInfo) => {
    if (group.ownerMessageId !== props.info.id) return null;
    return orderedDisplayParts().some((part) => part.id === group.ownerPartId)
      ? group.ownerPartId
      : null;
  };
  const finalTextPartId = createMemo(() =>
    getFinalAssistantTextPartId(displayParts(), !!props.highlightFinalAnswer, props.textForPart)
  );
  const finalTextPart = createMemo(() => {
    const partId = finalTextPartId();
    if (!partId) return null;
    const part = displayParts().find(
      (candidate): candidate is TextPart => candidate.type === 'text' && candidate.id === partId
    );
    return part || null;
  });
  const finalTextContent = createMemo(() => {
    const part = finalTextPart();
    if (!part) return '';
    return props.textForPart(part) ?? part.text;
  });
  const showReadModeToggle = createMemo(() => shouldShowReadModeToggle(finalTextContent()));

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    cleanups.push(retainReadModeAltListener());

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  createEffect(readModeOpen, (open) => {
    const cleanups: Array<() => void> = [];

    if (!open)
      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };

    const handleKeydown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setReadModeOpen(false);
    };

    window.addEventListener('keydown', handleKeydown);
    document.body.classList.add('chat-read-mode-open');

    cleanups.push(() => {
      window.removeEventListener('keydown', handleKeydown);
      document.body.classList.remove('chat-read-mode-open');
    });

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  createEffect(finalTextPart, (part) => {
    if (part) return;
    setReadModeOpen(false);
  });

  const renderItems = createMemo<AssistantRenderItem[]>((previousItems = []) => {
    const previousByKey = new Map((previousItems || []).map((item) => [item.key, item]));
    const items: AssistantRenderItem[] = [];
    const parts = orderedDisplayParts();
    let activityBoundary = 'start';
    // Each stretch of activity between content owns its own preview slot.
    const activeCountByBoundary = new Map<string, number>();
    if (props.visibleActiveActivityPartKeys) {
      let boundary = activityBoundary;
      for (const part of parts) {
        if (!isLocallyCompactActivityCandidate(part)) boundary = part.id;
        else if (isActiveActivityTrayPart(part))
          activeCountByBoundary.set(boundary, (activeCountByBoundary.get(boundary) ?? 0) + 1);
      }
    }

    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index]!;
      if (!isLocallyCompactActivityCandidate(part)) activityBoundary = part.id;

      if (
        isLocallyCompactActivityCandidate(part) &&
        isAssistantActivityPartRunning(part) &&
        props.visibleActiveActivityPartKeys &&
        !props.visibleActiveActivityPartKeys.has(getAssistantActivityPartKey(part)) &&
        !compactActivityGroupByPartKey().has(getAssistantActivityPartKey(part))
      ) {
        continue;
      }

      if (isAssistantActivityPart(part) && isActiveActivityTrayPart(part)) {
        const activityParts: AssistantActivityPart[] = [part];
        while (index + 1 < parts.length) {
          const nextPart = parts[index + 1]!;
          if (!isAssistantActivityPart(nextPart) || !isActiveActivityTrayPart(nextPart)) break;
          activityParts.push(nextPart);
          index += 1;
        }
        // Keep the surviving tray connected when its leading item finishes exiting.
        const previousTray = previousItems?.find(
          (item) =>
            item.kind === 'active-activity-tray' &&
            item.parts.some((candidate) => candidate.id === activityParts[0]!.id) &&
            !items.some((current) => current.key === item.key)
        );
        // A segment's single preview slot survives replacement even when none of its parts survive.
        const key =
          previousTray?.key ??
          (activeCountByBoundary.get(activityBoundary) === 1
            ? `active-activity-tray:slot:${activityBoundary}`
            : `active-activity-tray:${activityParts[0]!.id}`);
        const previous = previousByKey.get(key);
        if (
          previous?.kind === 'active-activity-tray' &&
          samePartList(previous.parts, activityParts)
        ) {
          items.push(previous);
        } else {
          items.push({ kind: 'active-activity-tray', key, parts: activityParts });
        }
        continue;
      }

      const canGroupActivityPart = (candidate: Part) => {
        if (!isLocallyCompactActivityCandidate(candidate)) return undefined;
        return compactActivityGroupByPartKey().get(getAssistantActivityPartKey(candidate));
      };

      const activityGroup = canGroupActivityPart(part);
      if (activityGroup && isAssistantActivityPart(part)) {
        // SAFETY: The surrounding shape or discriminator check establishes the AssistantActivityPart contract used below.
        const activityParts: AssistantActivityPart[] = [part as AssistantActivityPart];
        while (
          index + 1 < parts.length &&
          !isActiveActivityTrayPart(parts[index + 1]!) &&
          canGroupActivityPart(parts[index + 1]!)?.key === activityGroup.key
        ) {
          // SAFETY: The surrounding shape or discriminator check establishes the AssistantActivityPart contract used below.
          activityParts.push(parts[++index]! as AssistantActivityPart);
        }
        const key = `activity-group:${activityParts[0]!.id}`;
        const previous = previousByKey.get(key);
        if (previous?.kind === 'activity-group' && samePartList(previous.parts, activityParts)) {
          items.push(previous);
        } else {
          items.push({ kind: 'activity-group', key, parts: activityParts });
        }
        continue;
      }

      if (isFileEditPart(part)) {
        // SAFETY: The surrounding shape or discriminator check establishes the ToolPart contract used below.
        const fileEditParts: ToolPart[] = [part as ToolPart];
        while (index + 1 < parts.length && isFileEditPart(parts[index + 1]!)) {
          // SAFETY: The surrounding shape or discriminator check establishes the ToolPart contract used below.
          fileEditParts.push(parts[++index]! as ToolPart);
        }
        const key = getFileEditStackRenderKey(fileEditParts, partRenderKeys());
        const previous = previousByKey.get(key);
        if (previous?.kind === 'file-edit-stack' && samePartList(previous.parts, fileEditParts)) {
          items.push(previous);
        } else {
          items.push({
            kind: 'file-edit-stack',
            key,
            parts: fileEditParts,
          });
        }
        continue;
      }

      const key = `part:${part.id}`;
      const previous = previousByKey.get(key);
      if (previous?.kind === 'part' && previous.part === part) {
        items.push(previous);
      } else {
        items.push({ kind: 'part', key, part });
      }
    }

    return items;
  });
  const revealedRenderKeys = new Set<string>();

  if (untrack(() => !props.claimItemReveal && !props.allowInitialItemReveal)) {
    for (const item of untrack(renderItems)) {
      const trackingKey = getRevealTrackingKey(item);
      revealedRenderKeys.add(trackingKey);
    }
  }

  const isLightweight = createMemo(
    () => props.outerListVirtualized && props.nearViewport === false
  );

  const claimReveal = (trackingKey: string) => {
    if (props.claimItemReveal) return props.claimItemReveal(props.info.id, trackingKey);
    if (revealedRenderKeys.has(trackingKey)) return false;
    revealedRenderKeys.add(trackingKey);
    return true;
  };

  const getRevealClass = (item: AssistantRenderItem) => {
    if (props.info.time.completed !== undefined && item.kind !== 'activity-group') return '';
    return claimReveal(getRevealTrackingKey(item)) ? ' assistant-message-flow-item-streamed' : '';
  };

  // A tray can split while a sibling exits. Own each item here so moving it between
  // trays or replacing its streamed data does not restart its CSS animation.
  const activeActivityParts = createMemo(
    () =>
      new Map(
        renderItems().flatMap((item) =>
          item.kind === 'active-activity-tray'
            ? item.parts.map((part) => [part.id, part] as const)
            : []
        )
      )
  );
  const activeActivityElements = mapArray(
    () => [...activeActivityParts().keys()],
    (partId) => {
      const part = createMemo(() => activeActivityParts().get(partId)!);
      const partKey = untrack(() => getAssistantActivityPartKey(part()));
      untrack(() => claimReveal(`active-activity:${partId}`));
      const exiting = () => !isLightweight() && !!props.exitingActivityPartKeys?.has(partKey);
      // SAFETY: This JSX expression creates a single native div, not a component or fragment.
      const element = (
        <div
          class={`assistant-active-activity-item${props.retainedActivityPartKeys?.has(partKey) ? ' is-completed' : ''}${exiting() ? ' is-exiting' : ''}`}
          data-activity-part-id={partId}
        >
          <div class="assistant-active-activity-item-content">
            <MessagePart
              part={part()}
              messageInfo={props.info}
              streamedText={props.textForPart(part())}
              streaming={props.isPartStreaming?.(part())}
              expandReasoning={props.expandReasoning}
              lightweight={isLightweight()}
              questionRequest={
                // SAFETY: The discriminator checks the same current activity part.
                part().type === 'tool'
                  ? props.questionRequestForTool?.(part() as ToolPart)
                  : undefined
              }
              permissionMatch={
                // SAFETY: The discriminator checks the same current activity part.
                part().type === 'tool'
                  ? props.permissionMatchForTool?.(part() as ToolPart)
                  : undefined
              }
              renderPermissionPrompt={false}
              // Edits preview as one-line tool rows, like the Explored details they settle into.
              compactFileChanges
            />
          </div>
        </div>
      ) as HTMLDivElement;
      // MessageList measures disappearing items before reserving their exit space.
      onCleanup(() => queueMicrotask(() => element.remove()));
      return [partId, element] as const;
    }
  );
  const activeActivityElementById = createMemo(() => new Map(activeActivityElements()));

  const renderAssistantItem = (entry: AssistantRenderEntry) => {
    if (untrack(entry.item).kind === 'active-activity-tray') {
      const item = () =>
        // SAFETY: The surrounding shape or discriminator check establishes the Extract<AssistantRenderItem, { kind: 'active-activity-tray' }> contract used below.
        entry.item() as Extract<AssistantRenderItem, { kind: 'active-activity-tray' }>;
      const activeSummary = () => {
        for (const part of item().parts) {
          const group = compactActivityGroupByPartKey().get(getAssistantActivityPartKey(part));
          if (group?.ownerMessageId !== props.info.id || group.ownerPartId !== part.id) continue;
          const summaryParts = group.parts.filter(
            (groupPart) =>
              !isAssistantActivityPartRunning(groupPart) &&
              !props.retainedActivityPartKeys?.has(getAssistantActivityPartKey(groupPart))
          );
          return {
            group,
            summaryParts,
          };
        }
        return null;
      };
      // Grouped edits spanning several files, from parallel calls or one multi-file patch, show as
      // one standard tool row with the file count and line totals. The edit rows stay laid out
      // underneath, hidden, so tray measurement and exit reserves keep working per member.
      const editBlockSummary = createMemo(() => {
        if (!groupActiveEdits() || !item().parts.every((part) => isAssistantEditActivityPart(part)))
          return null;
        const files = new Set<string>();
        let truncated = false;
        let additions = 0;
        let deletions = 0;
        let counted = false;
        let running = false;
        for (const part of item().parts) {
          if (part.type !== 'tool') continue;
          running ||= isAssistantActivityPartRunning(part);
          for (const change of getToolFileChanges(part.tool, part.state)) {
            if (change.isSummary) {
              truncated = true;
              continue;
            }
            files.add(change.dedupeKey);
            if (part.state.status !== 'completed' || change.countsUnknown) continue;
            if (change.additions === undefined && change.deletions === undefined) continue;
            additions += change.additions ?? 0;
            deletions += change.deletions ?? 0;
            counted = true;
          }
        }
        if (files.size < 2) return null;
        return {
          running,
          files: `${files.size}${truncated ? '+' : ''} files`,
          lines: counted ? { additions, deletions } : null,
        };
      });
      const hasExitingPart = () =>
        item().parts.some((part) =>
          props.exitingActivityPartKeys?.has(getAssistantActivityPartKey(part))
        );
      const runningToolCount = createMemo(() => {
        for (const part of item().parts) {
          const count = props.runningToolCounts?.get(getAssistantActivityPartKey(part));
          if (count !== undefined) return count;
        }
        return undefined;
      });
      let viewport: HTMLDivElement | undefined;
      onSettled(() => (viewport ? prepareActiveActivityItemsViewport(viewport) : undefined));
      createEffect(
        () => {
          const elements = activeActivityElementById();
          return { elements, children: item().parts.map((part) => elements.get(part.id)!) };
        },
        ({ elements, children }) => {
          const element = viewport;
          if (!element) return;
          let next = element.firstChild;
          for (const child of children) {
            if (child === next) next = next.nextSibling;
            else if (child.isConnected && element.isConnected) {
              child.getAnimations();
              element.moveBefore(child, next);
            } else element.insertBefore(child, next);
          }
          while (next) {
            const child = next;
            next = next.nextSibling;
            if (
              !(child instanceof HTMLElement) ||
              elements.get(child.dataset.activityPartId!) !== child
            )
              element.removeChild(child);
          }
        }
      );
      return (
        <div
          class={`assistant-active-activity-tray${borderedFlowClasses(!activeSummary(), true)}${hasExitingPart() ? ' is-exiting' : ''}${activeSummary() ? ' has-active-summary assistant-flow-block-starts-summary' : ''}`}
          data-assistant-render-key={entry.key}
          aria-label="Active tools"
        >
          <Show when={activeSummary()}>
            {(active) => (
              <div class="assistant-active-activity-summary">
                <Show
                  when={active().summaryParts.some((part) => !isUnmatchedStepFilesPart(part))}
                  fallback={
                    <div class="assistant-activity-summary assistant-activity-summary-placeholder">
                      <span class="assistant-activity-summary-text">
                        <span class="assistant-activity-summary-main">Exploring</span>
                      </span>
                    </div>
                  }
                >
                  <AssistantActivityGroup
                    info={props.info}
                    parts={item().parts}
                    summaryParts={active().summaryParts}
                    group={active().group}
                    showSummary={true}
                    textForPart={props.textForPart}
                    isPartStreaming={props.isPartStreaming}
                    lightweight={!!isLightweight()}
                    questionRequestForTool={props.questionRequestForTool}
                    permissionMatchForTool={props.permissionMatchForTool}
                    onSummaryShown={() => {
                      const summaryPartKeys = new Set(
                        active().summaryParts.map(getAssistantActivityPartKey)
                      );
                      const localSummaryParts = item().parts.filter((part) =>
                        summaryPartKeys.has(getAssistantActivityPartKey(part))
                      );
                      if (localSummaryParts.length > 0) {
                        claimReveal(getActivityGroupRevealTrackingKey(localSummaryParts));
                      }
                    }}
                  />
                </Show>
              </div>
            )}
          </Show>
          <Show when={editBlockSummary()}>
            {(summary) => (
              <div class="chat-tool-invocation-part file-change-card assistant-active-edit-summary">
                <div class="file-change-card-header">
                  <UiIcon
                    source={editPencilIcon}
                    class={`tool-call-icon tool-call-icon-edit file-edit-icon ${summary().running ? 'tool-status-running' : 'tool-status-completed'}`}
                    width="12"
                    height="12"
                    aria-hidden="true"
                  />
                  <span
                    class={`file-edit-action-label${summary().running ? ' shimmer-progress' : ''}`}
                  >
                    {summary().running ? 'Editing' : 'Edited'}
                  </span>
                  <span class="assistant-active-edit-summary-files">{summary().files}</span>
                  <Show when={summary().lines}>
                    {(lines) => (
                      <span class="file-edit-diff-stats">
                        <span class="diff-lines-added">+{lines().additions}</span>
                        <span class="diff-lines-removed">-{lines().deletions}</span>
                      </span>
                    )}
                  </Show>
                </div>
              </div>
            )}
          </Show>
          <div
            ref={(element) => {
              viewport = element;
            }}
            class="assistant-active-activity-items"
            data-max-visible-items={MAX_VISIBLE_ACTIVE_ACTIVITY_ITEMS}
          />
          <Show when={runningToolCount()}>
            {(count) => (
              <span
                class="active-tool-count-badge"
                role="img"
                aria-label={`${count()} tools running`}
              >
                {count()}
              </span>
            )}
          </Show>
        </div>
      );
    }

    const initialItem = untrack(entry.item);
    const revealClass = untrack(() => getRevealClass(initialItem));
    if (initialItem.kind === 'activity-group') {
      // SAFETY: The surrounding shape or discriminator check establishes the Extract<AssistantRenderItem, { kind: 'activity-group' }> contract used below.
      const item = () => entry.item() as Extract<AssistantRenderItem, { kind: 'activity-group' }>;
      const activityGroup = () =>
        compactActivityGroupByPartKey().get(
          `${item().parts[0]!.messageID}\u0000${item().parts[0]!.id}`
        )!;
      const showSummary = () =>
        activityGroup().ownerMessageId === props.info.id &&
        item().parts.some((part) => part.id === getCompactActivitySummaryPartId(activityGroup()));
      const continuesInNextMessage = createMemo(() => {
        const group = activityGroup();
        if (!isActivityGroupExpanded(group.key)) return false;
        const lastPart = item().parts.at(-1)!;
        const lastKey = getAssistantActivityPartKey(lastPart);
        const lastIndex = group.parts.findIndex(
          (part) => getAssistantActivityPartKey(part) === lastKey
        );
        const nextPart = group.parts[lastIndex + 1];
        return (
          lastIndex >= 0 &&
          !!nextPart &&
          nextPart.messageID !== props.info.id &&
          !isActiveActivityTrayPart(nextPart)
        );
      });
      return (
        <div
          class={`assistant-message-flow-item${borderedFlowClasses(!showSummary() && isActivityGroupExpanded(activityGroup().key), isActivityGroupExpanded(activityGroup().key))}${showSummary() ? ' assistant-flow-block-starts-summary' : ''}${revealClass ? ' assistant-activity-group-settling' : ''}${!showSummary() && !isActivityGroupExpanded(activityGroup().key) ? ' assistant-message-flow-item-hidden' : ''}`}
          data-assistant-activity-group-key={
            showSummary() ? encodeURIComponent(activityGroup().key) : undefined
          }
          data-assistant-render-key={entry.key}
          data-activity-continues={continuesInNextMessage() ? 'true' : undefined}
        >
          <AssistantActivityGroup
            info={props.info}
            parts={item().parts.filter((part) => {
              const activePartKeys =
                props.groupedActiveActivityPartKeys ?? props.visibleActiveActivityPartKeys;
              return (
                !isAssistantActivityPartRunning(part) ||
                !activePartKeys?.has(getAssistantActivityPartKey(part))
              );
            })}
            summaryParts={activityGroup().parts.filter((part) => {
              const key = getAssistantActivityPartKey(part);
              const activePartKeys =
                props.groupedActiveActivityPartKeys ?? props.visibleActiveActivityPartKeys;
              return (
                (!isAssistantActivityPartRunning(part) || !activePartKeys?.has(key)) &&
                (!props.retainedActivityPartKeys?.has(key) ||
                  isActivityGroupExpanded(activityGroup().key))
              );
            })}
            group={activityGroup()}
            showSummary={showSummary()}
            textForPart={props.textForPart}
            isPartStreaming={props.isPartStreaming}
            lightweight={!!isLightweight()}
            questionRequestForTool={props.questionRequestForTool}
            permissionMatchForTool={props.permissionMatchForTool}
          />
        </div>
      );
    }

    if (initialItem.kind === 'file-edit-stack') {
      // SAFETY: The surrounding shape or discriminator check establishes the Extract<AssistantRenderItem, { kind: 'file-edit-stack' }> contract used below.
      const item = () => entry.item() as Extract<AssistantRenderItem, { kind: 'file-edit-stack' }>;
      const partsById = createMemo(
        () => new Map(item().parts.map((part) => [partRenderKeys().get(part.id)!, part]))
      );
      let stack: HTMLDivElement | undefined;
      const entersMeasured = !!revealClass && !untrack(() => props.outerListVirtualized);
      onSettled(() => {
        if (stack && entersMeasured)
          return prepareMeasuredEntrance(stack, {
            animationName: 'streamed-assistant-item-in',
            heightProperty: '--streamed-assistant-item-height',
            skipWithin: '.interactive-item-entering',
          });
        return undefined;
      });
      return (
        <div
          ref={(element) => {
            stack = element;
            if (entersMeasured) markMeasuredEntrancePending(element);
          }}
          class={`assistant-message-flow-item${borderedFlowClasses(true)}${revealClass}`}
          data-assistant-render-key={entry.key}
        >
          <div class="assistant-file-edit-stack">
            <For each={Array.from(partsById().keys())}>
              {(id) => {
                // A removed map entry still needs its last snapshot while the old
                // card's cleanup reads completion state to preserve the scroll anchor.
                const part = createMemo<ToolPart>(
                  (previous = partsById().get(id)!) => partsById().get(id) ?? previous
                );
                return (
                  <MessagePart
                    part={part()}
                    diffPreviewStateKey={`${props.info.sessionID}:${props.info.id}:file-edit:${id}`}
                    messageInfo={props.info}
                    streamedText={props.textForPart(part())}
                    streaming={props.isPartStreaming?.(part())}
                    lightweight={isLightweight()}
                    questionRequest={props.questionRequestForTool?.(part())}
                    permissionMatch={props.permissionMatchForTool?.(part())}
                    renderPermissionPrompt={false}
                  />
                );
              }}
            </For>
          </div>
        </div>
      );
    }

    // SAFETY: The surrounding shape or discriminator check establishes the Extract<AssistantRenderItem, { kind: 'part' }> contract used below.
    const item = () => entry.item() as Extract<AssistantRenderItem, { kind: 'part' }>;
    let partElement: HTMLDivElement | undefined;
    // Measured bottom-follow reveals tool growth without a second height animation.
    const entersMeasured =
      !!revealClass && untrack(() => !props.outerListVirtualized || item().part.type !== 'tool');
    onSettled(() => {
      const element = partElement;
      if (element && entersMeasured)
        return prepareMeasuredEntrance(element, {
          animationName: 'streamed-assistant-item-in',
          heightProperty: '--streamed-assistant-item-height',
          skipWithin: '.interactive-item-entering',
          measureContentHeight:
            item().part.type === 'text'
              ? () =>
                  element.querySelector(':scope > .rendered-markdown')?.getBoundingClientRect()
                    .height
              : undefined,
        });
      return undefined;
    });
    onCleanup(() => {
      const element = partElement;
      if (!element?.isConnected) return;
      const partId = untrack(item).part.id;
      const mergedKey = untrack(partRenderKeys).get(partId);
      // A painted edit whose file is identified later can merge into an earlier
      // same-file card. Reserve its row before the shorter flow clamps the scroll range.
      if (mergedKey !== undefined && mergedKey !== partId) prepareForMessageBlockRemoval(element);
    });
    return (
      <div
        ref={(element) => {
          partElement = element;
          if (entersMeasured) markMeasuredEntrancePending(element);
        }}
        data-assistant-render-key={entry.key}
        class={`${getAssistantFlowItemClass(
          item().part,
          finalTextPartId(),
          !!props.highlightPlanningAnswer
        )}${borderedFlowClasses(isBorderedFlowPart(item().part))}${revealClass}`}
      >
        <Show
          when={
            item().part.type === 'text' &&
            item().part.id === finalTextPartId() &&
            showReadModeToggle() &&
            readModeAltPressed()
          }
        >
          <div class="assistant-read-mode-toggle-shell">
            <button
              type="button"
              class="assistant-read-mode-toggle"
              aria-label="Open read mode"
              title="Open read mode"
              onClick={() => {
                markAltAsUsed();
                setReadModeOpen(true);
              }}
            >
              <ExpandCornersIcon />
            </button>
          </div>
        </Show>
        <MessagePart
          part={item().part}
          messageInfo={props.info}
          streamedText={props.textForPart(item().part)}
          streaming={props.isPartStreaming?.(item().part)}
          expandReasoning={props.expandReasoning}
          lightweight={isLightweight()}
          questionRequest={
            // SAFETY: The surrounding shape or discriminator check establishes the ToolPart contract used below.
            item().part.type === 'tool'
              ? props.questionRequestForTool?.(item().part as ToolPart)
              : undefined
          }
          permissionMatch={
            // SAFETY: The surrounding shape or discriminator check establishes the ToolPart contract used below.
            item().part.type === 'tool'
              ? props.permissionMatchForTool?.(item().part as ToolPart)
              : undefined
          }
          renderPermissionPrompt={false}
        />
      </div>
    );
  };

  const renderErrorActions = () => {
    let actions: HTMLDivElement | undefined;
    const hasAction = () => !!(props.errorAction || props.onRetry);
    const [visible, setVisible] = createSignal(untrack(hasAction));
    createEffect(hasAction, (show) => {
      // Publish the reserve and hide Retry in the same update. Waiting for
      // cleanup lets the browser clamp the transcript for one frame.
      if (!show) {
        if (actions?.isConnected) prepareForMessageBlockRemoval(actions);
        actions = undefined;
      }
      setVisible(show);
    });
    return (
      <Show when={visible()}>
        <div
          class="assistant-message-flow-item-error-actions"
          ref={(element) => {
            actions = element;
          }}
        >
          <button
            type="button"
            class="assistant-message-flow-item-error-action"
            disabled={isLoading() || props.errorRetryAt !== undefined}
            onClick={() => (props.errorAction ? props.errorAction.run() : props.onRetry?.())}
          >
            <Show when={!props.errorAction || props.errorAction.label === 'Retry'}>
              <UiIcon source={undoIcon} width="13" height="13" aria-hidden="true" />
            </Show>
            <Show when={props.errorAction?.label === 'Re-authenticate'}>
              <UiIcon source={fingerprintCircleIcon} width="13" height="13" aria-hidden="true" />
            </Show>
            <span class="assistant-message-flow-item-error-action-label">
              {props.errorAction?.label || 'Retry'}
            </span>
            <Show when={retrySeconds() !== undefined}>
              <span class="assistant-message-flow-item-error-countdown">({retrySeconds()}s)</span>
            </Show>
          </button>
        </div>
      </Show>
    );
  };

  return (
    <div class="assistant-message-flow">
      <For each={renderItems()} keyed={(item) => item.key}>
        {(item) => renderAssistantItem({ key: untrack(item).key, item })}
      </For>
      <Show when={trailingPermissionMatch()}>
        {(match) => (
          <PermissionPrompt
            permission={match().permission}
            queuePosition={match().queuePosition}
            queueTotal={match().queueTotal}
          />
        )}
      </Show>
      <Show when={props.errorMessage}>
        <div
          class={[
            'assistant-message-flow-item-error assistant-flow-block-starts-bordered assistant-flow-block-ends-bordered',
            { 'assistant-message-flow-item-error-notice': props.errorIsNotice },
          ]}
        >
          <div class="assistant-message-flow-item-error-card">
            <button
              type="button"

              class={[
                'assistant-message-flow-item-notice-header',
                {
                  'assistant-message-flow-item-error-details-toggle':
                    !props.errorIsNotice && !!props.errorDetails,
                },
              ]}
              disabled={!props.errorDetails}
              aria-expanded={ariaBoolean(props.errorDetails ? errorDetailsOpen() : undefined)}
              aria-controls={props.errorDetails ? errorDetailsId() : undefined}
              onClick={toggleErrorDetails}
            >
              <Show when={!props.errorIsNotice}>
                <UiIcon
                  source={warningCircleIcon}
                  class="assistant-message-flow-item-error-icon"
                  width="12"
                  height="12"
                  aria-hidden="true"
                />
              </Show>
              <span class="assistant-message-flow-item-notice-label">{props.errorMessage!}</span>
              <Show when={props.errorDetails}>
                <UiIcon
                  source={navArrowRightIcon}
                  class={`assistant-message-flow-item-notice-chevron${errorDetailsOpen() ? ' expanded' : ''}`}
                  width="12"
                  height="12"
                  aria-hidden="true"
                />
              </Show>
            </button>
            <Show when={props.errorDetails && errorDetailsOpen()}>
              <div id={errorDetailsId()} class="assistant-message-flow-item-error-details">
                <Show when={props.errorDetails?.summary}>
                  <p class="assistant-error-explanation">{props.errorDetails!.summary}</p>
                </Show>
                <dl class="assistant-error-fields">
                  <For each={props.errorDetails?.rows}>
                    {(row) => (
                      <div
                        class={[
                          'assistant-error-field',
                          { 'assistant-error-field-response': row.label === 'Response' },
                        ]}
                      >
                        <dt>{row.label}</dt>
                        <dd>
                          <Show when={row.label === 'Response'} fallback={row.value}>
                            <span class="assistant-error-response-value">{row.value}</span>
                            <CopyIconButton text={row.value} label="response" />
                          </Show>
                        </dd>
                      </div>
                    )}
                  </For>
                </dl>
              </div>
            </Show>
          </div>
          {renderErrorActions()}
        </div>
      </Show>
      <Show when={readModeOpen() && finalTextContent().trim().length > 0}>
        {(_open) => {
          const focus = modalFocus();
          return (
            <Portal>
              <div
                ref={focus}
                class="assistant-read-overlay"
                role="dialog"
                aria-modal="true"
                aria-label="Read mode"
                onClick={() => setReadModeOpen(false)}
              >
                <button
                  type="button"
                  class="assistant-read-mode-close"
                  aria-label="Exit read mode"
                  title="Exit read mode"
                  onClick={(event) => {
                    event.stopPropagation();
                    setReadModeOpen(false);
                  }}
                >
                  <CloseIcon />
                </button>
                <div class="assistant-read-overlay-scroll">
                  <div
                    class="assistant-read-overlay-inner"
                    onClick={(event) => event.stopPropagation()}
                  >
                    <div class="assistant-read-mode-content">
                      <MarkdownRenderer
                        sessionID={props.info.sessionID}
                        directory={props.info.path.cwd}
                        content={finalTextContent()}
                        cacheByContent={
                          !!props.info.time.completed &&
                          !(finalTextPart() && props.isPartStreaming?.(finalTextPart()!))
                        }
                        forceStreaming={
                          !!finalTextPart() && !!props.isPartStreaming?.(finalTextPart()!)
                        }
                      />
                    </div>
                  </div>
                </div>
              </div>
            </Portal>
          );
        }}
      </Show>
    </div>
  );
}

function activateButtonOnPrimaryMouseDown(
  event: MouseEvent & { currentTarget: HTMLButtonElement }
) {
  if (event.button !== 0) return;
  // Streaming can replace the summary before mouseup, which prevents the browser's click.
  event.currentTarget.click();
}

function AssistantActivityGroup(props: {
  info: AssistantMessage;
  parts: AssistantActivityPart[];
  summaryParts: AssistantActivityPart[];
  group: AssistantActivityGroupInfo;
  showSummary: boolean;
  textForPart: (part: Part) => string | null;
  isPartStreaming?: (part: Part) => boolean;
  lightweight: boolean;
  questionRequestForTool?: (part: ToolPart) => QuestionRequest | null;
  permissionMatchForTool?: (part: ToolPart) => ToolCallPermissionMatch | null;
  onSummaryShown?: () => void;
}) {
  const expanded = () => isActivityGroupExpanded(props.group.key);
  const details = () => {
    const markers = props.group.compactions;
    if (!markers) return props.parts;
    const parts: (AssistantActivityPart | CompactionPart)[] = [];
    if (props.showSummary) parts.push(...(markers.get(null) ?? []));
    for (const part of props.parts) {
      parts.push(part);
      const after = markers.get(getAssistantActivityPartKey(part));
      if (after) parts.push(...after);
    }
    return parts;
  };
  const activityStatus = createMemo(() => getAssistantActivityStatus(props.summaryParts));
  const activityItems = createMemo(() => getAssistantActivityCountItems(props.summaryParts), {
    equals: (previous, next) =>
      previous.length === next.length &&
      previous.every(
        (item, index) =>
          item.kind === next[index]!.kind &&
          item.count === next[index]!.count &&
          item.label === next[index]!.label
      ),
  });

  createEffect(
    () => props.showSummary && props.summaryParts.length > 0,
    (shown) => {
      if (!shown) return;
      untrack(() => props.onSummaryShown?.());
    }
  );

  const toggleExpanded = () => {
    const nextExpanded = !expanded();
    setMessageBlockExpanded(props.group.key, nextExpanded);
  };

  const handleClick = (event: MouseEvent) => {
    // Mouse presses activate through handleMouseDown; detail 0 preserves keyboard activation.
    if (event.detail !== 0) return;
    toggleExpanded();
  };

  return (
    <div
      class="assistant-activity-group"
      data-activity-group-key={encodeURIComponent(props.group.key)}
    >
      <Show when={props.showSummary}>
        <button
          type="button"
          class="assistant-activity-summary"
          data-activity-summary-group-key={encodeURIComponent(props.group.key)}
          aria-expanded={ariaBoolean(expanded())}
          onMouseDown={activateButtonOnPrimaryMouseDown}
          onClick={handleClick}
        >
          <AssistantActivitySummaryText items={activityItems()} status={activityStatus()} />
          <UiIcon
            source={navArrowRightIcon}
            class={`assistant-activity-chevron${expanded() ? ' expanded' : ''}`}
            width="12"
            height="12"
            aria-hidden="true"
          />
        </button>
      </Show>
      <Show when={expanded()}>
        <div class="assistant-activity-details">
          <For each={details()}>
            {(part) => (
              <div
                class="assistant-activity-detail"
                data-tool-kind={
                  part.type === 'tool'
                    ? isStepFilesTool(part.tool) && isFileEditPart(part)
                      ? 'edit'
                      : getToolKind(part.tool)
                    : part.type
                }
              >
                <MessagePart
                  part={part}
                  messageInfo={props.info}
                  streamedText={props.textForPart(part)}
                  streaming={props.isPartStreaming?.(part)}
                  lightweight={props.lightweight}
                  questionRequest={
                    part.type === 'tool' ? props.questionRequestForTool?.(part) : undefined
                  }
                  permissionMatch={
                    part.type === 'tool' ? props.permissionMatchForTool?.(part) : undefined
                  }
                  renderPermissionPrompt={false}
                  compactFileChanges
                />
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

type AssistantActivityCountItem = ReturnType<typeof getAssistantActivityCountItems>[number];
type AssistantActivityResizeMeasurement = () => (() => void) | undefined;

const activitySummaryResizeMeasurements = new WeakMap<
  Element,
  Set<AssistantActivityResizeMeasurement>
>();
const activitySummaryResizeElements = new Set<Element>();
let activitySummaryResizeObserver: ResizeObserver | null = null;

function observeActivitySummaryResize(
  element: Element,
  measurement: AssistantActivityResizeMeasurement
) {
  if (!activitySummaryResizeObserver && globalThis.ResizeObserver !== undefined) {
    activitySummaryResizeObserver = new ResizeObserver((entries) => {
      const updates = entries.flatMap((entry) => {
        const measurements = activitySummaryResizeMeasurements.get(entry.target);
        if (!measurements) return [];
        return [...measurements].flatMap((measure) => {
          const update = measure();
          return update ? [update] : [];
        });
      });
      for (const update of updates) update();
    });
  }
  let measurements = activitySummaryResizeMeasurements.get(element);
  if (!measurements) {
    measurements = new Set();
    activitySummaryResizeMeasurements.set(element, measurements);
    activitySummaryResizeElements.add(element);
    activitySummaryResizeObserver?.observe(element);
  }
  measurements.add(measurement);

  return () => {
    const currentMeasurements = activitySummaryResizeMeasurements.get(element);
    currentMeasurements?.delete(measurement);
    if (currentMeasurements && currentMeasurements.size > 0) return;
    activitySummaryResizeMeasurements.delete(element);
    activitySummaryResizeElements.delete(element);
    activitySummaryResizeObserver?.unobserve?.(element);
    if (activitySummaryResizeElements.size > 0) return;
    activitySummaryResizeObserver?.disconnect();
    activitySummaryResizeObserver = null;
  };
}

function AssistantActivitySummaryText(props: {
  items: AssistantActivityCountItem[];
  status: ReturnType<typeof getAssistantActivityStatus>;
}) {
  const [compactCount, setCompactCount] = createSignal(0);
  const [iconTrim, setIconTrim] = createSignal<string>();
  let textElement: HTMLSpanElement | undefined;
  let measurementElement: HTMLSpanElement | undefined;

  const fullLabel = createMemo(() => formatAssistantActivityLabel(props.items, props.status));

  const measure: AssistantActivityResizeMeasurement = () => {
    const button = textElement?.closest('button');
    const host = button?.parentElement;
    const chevron = button?.querySelector<HTMLElement>('.assistant-activity-chevron');
    if (!button || !host || !chevron || !measurementElement || host.clientWidth <= 0) return;

    const buttonStyle = getComputedStyle(button);
    const gap = Number.parseFloat(buttonStyle.columnGap || buttonStyle.gap) || 0;
    const availableWidth = host.clientWidth - chevron.getBoundingClientRect().width - gap;
    const nounWidths = [
      ...measurementElement.querySelectorAll<HTMLElement>('.assistant-activity-summary-noun'),
    ].map((element) => element.getBoundingClientRect().width);
    const iconWidths = [
      ...measurementElement.querySelectorAll<HTMLElement>('.assistant-activity-kind-icon'),
    ].map((element) => element.getBoundingClientRect().width);
    let candidateWidth = measurementElement.getBoundingClientRect().width;
    if (
      availableWidth <= 0 ||
      candidateWidth <= 0 ||
      nounWidths.length !== props.items.length ||
      iconWidths.length !== props.items.length ||
      nounWidths.some((width) => width <= 0) ||
      iconWidths.some((width) => width <= 0)
    ) {
      return;
    }

    let nextCompactCount = 0;
    while (candidateWidth > availableWidth && nextCompactCount < props.items.length) {
      const itemIndex = props.items.length - nextCompactCount - 1;
      candidateWidth -= nounWidths[itemIndex]! - iconWidths[itemIndex]!;
      nextCompactCount += 1;
    }
    // Once every noun is an icon, share any remaining shortfall across the count-icon gaps.
    // Only the visible row tightens, so the next measurement still sees the natural widths.
    const trim =
      nextCompactCount > 0 && candidateWidth > availableWidth
        ? `${Math.ceil(candidateWidth - availableWidth) / nextCompactCount}px`
        : undefined;
    return () => {
      setCompactCount(nextCompactCount);
      setIconTrim(trim);
    };
  };

  createEffect(fullLabel, () => {
    queueMicrotask(() => measure()?.());
  });

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    const host = textElement?.closest('button')?.parentElement;
    if (!host)
      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    const resizeTarget = host.closest('.assistant-message-flow') ?? host;
    cleanups.push(observeActivitySummaryResize(resizeTarget, measure));

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  return (
    <>
      <span
        ref={(element) => (textElement = element)}
        class="assistant-activity-summary-text"
        style={{ '--activity-icon-trim': iconTrim() }}
        aria-live="polite"
        aria-atomic="true"
        aria-label={fullLabel()}
      >
        <AssistantActivitySummaryCandidate
          items={props.items}
          compactCount={compactCount()}
          status={props.status}
        />
      </span>
      <Portal mount={document.body}>
        <span
          ref={(element) => (measurementElement = element)}
          class="assistant-activity-summary-measure"
          aria-hidden="true"
        >
          <AssistantActivitySummaryCandidate
            items={props.items}
            compactCount={0}
            status={props.status}
            measureIcons
          />
        </span>
      </Portal>
    </>
  );
}

function AssistantActivitySummaryCandidate(props: {
  items: AssistantActivityCountItem[];
  compactCount: number;
  status: ReturnType<typeof getAssistantActivityStatus>;
  measureIcons?: boolean;
}) {
  const compactFrom = () => props.items.length - props.compactCount;

  return (
    <>
      <span class="assistant-activity-summary-main">
        Explored:{' '}
        <span class="assistant-activity-summary-counts">
          <For each={props.items} keyed={(item) => item.kind}>
            {(item, index) => (
              <>
                <Show when={index() > 0}>, </Show>
                <span class="assistant-activity-summary-item">
                  {item().count}{' '}
                  <Show
                    when={index() < compactFrom()}
                    fallback={<AssistantActivityKindIcon item={item()} />}
                  >
                    <span class="assistant-activity-summary-noun">
                      {item().label.slice(String(item().count).length + 1)}
                    </span>
                  </Show>
                  <Show when={props.measureIcons}>
                    <AssistantActivityKindIcon item={item()} measure />
                  </Show>
                </span>
              </>
            )}
          </For>
          <Show when={props.status.aborted > 0}>
            <Show when={props.items.length > 0}>, </Show>
            {props.status.aborted} {props.status.aborted === 1 ? 'tool aborted' : 'tools aborted'}
          </Show>
          <Show
            when={props.status.failed > 0 && (props.items.length > 0 || props.status.aborted > 0)}
          >
            {', '}
          </Show>
        </span>
      </span>
      <Show when={props.status.failed > 0}>
        <span class="assistant-activity-summary-failed">{props.status.failed} failed</span>
      </Show>
    </>
  );
}

function AssistantActivityKindIcon(props: { item: AssistantActivityCountItem; measure?: boolean }) {
  const source = () => {
    switch (props.item.kind) {
      case 'files':
        return props.item.count === 1 ? pageIcon : multiplePagesEmptyIcon;
      case 'reasoning':
        return lightBulbIcon;
      case 'searches':
        return searchIcon;
      case 'edits':
        return editPencilIcon;
      case 'commands':
        return terminalIcon;
      case 'web':
        return languageIcon;
      case 'questions':
        return helpCircleIcon;
      case 'skills':
        return sparksIcon;
      case 'actions':
        return flashIcon;
      case 'tools':
        return wrenchIcon;
      case 'changes':
        return triangleIcon;
    }
  };

  return (
    <span
      class={`assistant-activity-kind-icon${props.measure ? ' is-measurement' : ''}`}
      data-kind={props.item.kind}
      aria-hidden="true"
    >
      <UiIcon source={source()} width="1.1em" height="1.1em" />
    </span>
  );
}

function isActivityGroupExpanded(key: string) {
  trackMessageBlockExpansionState();
  return getMessageBlockExpanded(key) ?? false;
}

function getAssistantFlowItemClass(
  part: Part,
  finalTextPartId: string | null,
  highlightPlanningAnswer: boolean
) {
  const className = 'assistant-message-flow-item';
  if (part.type === 'file' && part.mime.startsWith('image/')) {
    return `${className} assistant-message-flow-item-image`;
  }
  if (part.type !== 'text' || part.id !== finalTextPartId) return className;

  return `${className} assistant-message-flow-item-final assistant-message-flow-item-final-readable${highlightPlanningAnswer ? ' assistant-message-flow-item-final-planning' : ''}`;
}

function ExpandCornersIcon() {
  return <UiIcon source={expandIcon} width="14" height="14" aria-hidden="true" />;
}

function CloseIcon() {
  return <UiIcon source={xmarkIcon} width="14" height="14" aria-hidden="true" />;
}
