import { Show, createEffect, createMemo, createSignal, onCleanup, untrack } from 'solid-js';
import { ariaBoolean } from '../lib/aria';
import {
  getProviderErrorDetailRows,
  formatProviderErrorMessage,
  friendlyErrorName,
  isAbortedAssistantError,
  isProviderAuthFailure,
} from '../../shared/error-classification';
import { normalizeSessionTitle } from '../../shared/session-title';
import { retryMessage } from '../hooks/useOpenCode';
import {
  getAssistantActivityPartKey,
  isAssistantActiveInlineToolPart,
  isAssistantActivityPart,
  isAssistantActivityPartRunning,
  isAssistantEditActivityPart,
  shouldCompactAssistantActivityPart,
  type AssistantActivityGroupInfo,
} from '../lib/assistant-activity';
import { client } from '../lib/client';
import { postMessage } from '../lib/bridge';
import { deferredFilePath, loadFileContent } from '../lib/deferred-content';
import { editingMessageId, startEditingMessage } from '../lib/message-edit-state';
import { collapseLeadingDuplicateFileEvents } from '../lib/message-event-collapse';
import { getAssistantDiffRequest, isAssistantMessage } from '../lib/message-metrics';
import { formatMessageSentTime } from '../lib/message-time';
import { isWorkspaceDirectoryText, shouldShowAssistantPartInline } from '../lib/part-utils';
import {
  markProviderAuthFailure,
  providerAuthRestoredForMessage,
  providerRequiresReconnection,
  requestProviderConnection,
} from '../lib/provider-connection-state';
import { getActiveUsageLimitNotice, isActiveSessionWorking, state } from '../lib/state';
import { parseUsageLimitNotice, shouldDisplayUsageLimitNotice } from '../lib/usage-limit';
import type { ToolCallPermissionMatch } from '../lib/tool-call-matching';
import {
  getMessageBlockExpanded,
  trackMessageBlockExpansionState,
} from '../lib/tool-call-expansion-state';
import type {
  AssistantMessage,
  CompactionPart,
  FileDiff,
  Message as MessageType,
  Part,
  QuestionRequest,
  ToolPart,
} from '../types';
import {
  AssistantMessageContent,
  deduplicateFileEdits,
  getAssistantContainerVariant,
  stripCompactionBoundaryMarkdown,
} from './message/AssistantMessageContent';
import { CompactionDivider } from './message/CompactionDivider';
import { DiffSummary } from './message/DiffSummary';
import {
  UserMessageContent,
  getAutomaticActionInfo,
  getUserMessageEditContext,
  getUserMessageEditText,
  hasUserMessageContent,
  hasUserMessageEditableContent,
  isWrapperlessUserMessageContent,
  parseUserMessageContent,
} from './message/UserMessageContent';
import { isString } from '../lib/runtime-values';
import { playIcon, xmarkCircleSolidIcon } from '../lib/ui-icons';
import { getStopProcessActionLabel } from '../lib/background-process-action';
import { getFollowupActionTitle } from '../../shared/followups';
import { InlineCodeText } from './InlineCodeText';
import { UiIcon } from './UiIcon';
import { isPlanImplementationMessage } from './message-list/plan-actions';
import { getPresentationPartKey } from './message-list/streaming-presentation';
import type { StreamingPresentation } from './message-list/streaming-presentation';
import type { AssistantRetryState } from './message-list/assistant-retry';

export {
  getAssistantContainerVariant,
  stripCompactionBoundaryMarkdown,
} from './message/AssistantMessageContent';
export {
  getUserMessageEditText,
  getUserMessageEditContext,
  getUserMessageMarkupFormat,
  getUserMessageMarkupSuffix,
  getUserMessagePreviewText,
  getUserMessagePreviewTextFromContent,
  hasUserMessageEditableContent,
  parseUserMessageContent,
} from './message/UserMessageContent';
export type {
  ParsedUserMessageContent,
  UserMessageMarkupFormat,
  UserMessageMarkupSuffix,
} from './message/UserMessageContent';

const FINAL_MARK_PULSE_MIN_DURATION_MS = 600;
const FINAL_MARK_PULSE_DURATION_PER_PIXEL_MS = 6;
const FINAL_MARK_PULSE_DURATION_PROPERTY = '--assistant-final-mark-pulse-duration';
const HOVER_INTENT_DELAY_MS = 300;
const TIMESTAMP_TRANSITION_RETAIN_MS = 160;
const FINAL_MARK_RAIL_SELECTOR = [
  '.assistant-turn-content-highlighted',
  '.assistant-turn-content-planning',
  '.assistant-message-flow-item-final',
].join(', ');

function isManagedSubagentSession() {
  return state.sessions.some(
    (session) => session.id === state.activeSessionId && Boolean(session.parentID)
  );
}

function isCompactActivityExpanded(group: AssistantActivityGroupInfo) {
  trackMessageBlockExpansionState();
  return getMessageBlockExpanded(group.key) ?? false;
}

export function Message(props: {
  info: MessageType;
  parts: Part[];
  promptNumber?: number | string;
  promptContinuation?: boolean;
  steering?: boolean;
  showPromptNumber?: boolean;
  showSentTimestamp?: boolean;
  userMessageSeriesEndId?: string;
  suppressTimestampAnimation?: boolean;
  onUserMessageHoverChange?: (messageId: string, hovering: boolean) => void;
  onTurnHoverChange?: (messageId: string, hovering: boolean) => void;
  onResponseHoverChange?: (messageId: string, hovering: boolean) => void;
  onAssistantDiffSettledEmpty?: (messageId: string) => void;
  // Returns a release callback when the list holds its reveal until this diff request settles.
  onAssistantDiffLoadStart?: () => (() => void) | undefined;
  // Runs `retire` when the list has reserved the summary's space for a bottom-anchored reader.
  onAssistantDiffSummaryRetire?: (messageId: string, retire: () => void) => void;
  isLastAssistant?: boolean;
  hideErrorAction?: boolean;
  retryState?: AssistantRetryState;
  nearViewport?: boolean;
  outerListVirtualized?: boolean;
  highlightFinalAnswer?: boolean;
  highlightPlanningAnswer?: boolean;
  previousTrailingFileEventSignature?: string | null;
  streamingPartId?: string | null;
  streamingText?: string;
  presentation?: StreamingPresentation;
  allowInitialAssistantItemReveal?: boolean;
  claimAssistantItemReveal?: (messageId: string, renderKey: string) => boolean;
  questionRequestForTool?: (part: ToolPart) => QuestionRequest | null;
  permissionMatchForTool?: (part: ToolPart) => ToolCallPermissionMatch | null;
  compactActivityGroups?: readonly AssistantActivityGroupInfo[] | null;
  retainedActivityPartKeys?: ReadonlySet<string>;
  exitingActivityPartKeys?: ReadonlySet<string>;
  visibleActiveActivityPartKeys?: ReadonlySet<string>;
  groupedActiveActivityPartKeys?: ReadonlySet<string>;
  keepReasoningInline?: boolean;
  expandReasoning?: boolean;
}) {
  let turnRef: HTMLDivElement | undefined;
  const [pulseFinalMark, setPulseFinalMark] = createSignal(false);
  let finalMarkPulsePending = false;

  createEffect(
    () => ({
      completed: props.info.role === 'assistant' && props.info.time.completed !== undefined,
      highlighted: props.highlightFinalAnswer,
    }),
    ({ completed, highlighted }, previous) => {
      if (!completed) {
        finalMarkPulsePending = false;
        setPulseFinalMark(false);
        return;
      }

      // Pulse only on a completion observed after mount, not for history that loads completed.
      if (previous && !previous.completed) finalMarkPulsePending = true;

      if (finalMarkPulsePending && highlighted) {
        finalMarkPulsePending = false;
        setPulseFinalMark(true);
        return;
      }

      if (!highlighted) {
        setPulseFinalMark(false);
      }
    }
  );

  createEffect(pulseFinalMark, (pulse) => {
    if (!pulse) {
      turnRef?.style.removeProperty(FINAL_MARK_PULSE_DURATION_PROPERTY);
      return;
    }

    queueMicrotask(() => {
      if (!pulseFinalMark() || !turnRef) return;
      const rail = turnRef.querySelector<HTMLElement>(FINAL_MARK_RAIL_SELECTOR);
      if (!rail) return;
      const duration = Math.max(
        FINAL_MARK_PULSE_MIN_DURATION_MS,
        Math.round(rail.getBoundingClientRect().height * FINAL_MARK_PULSE_DURATION_PER_PIXEL_MS)
      );
      turnRef.style.setProperty(FINAL_MARK_PULSE_DURATION_PROPERTY, `${duration}ms`);
    });
  });

  const isUser = () => props.info.role === 'user';
  const onUserMessageHoverChange = props.onUserMessageHoverChange;
  let hoveredUserMessageId: string | null = null;
  let hoverIntentTimer: ReturnType<typeof setTimeout> | undefined;
  let timestampTransitionTimer: ReturnType<typeof setTimeout> | undefined;
  const [isUserMessageHoverActive, setIsUserMessageHoverActive] = createSignal(false);
  const [timestampTransitionActive, setTimestampTransitionActive] = createSignal(false);
  const hoverTimestampMessageId = () => props.userMessageSeriesEndId ?? props.info.id;
  const timestampVisible = () =>
    !!props.showSentTimestamp ||
    (isUserMessageHoverActive() && hoverTimestampMessageId() === props.info.id);
  const notifyUserMessageHoverChange = (hovering: boolean) => {
    if (isUser()) {
      if (!isSteeringMessage()) props.onTurnHoverChange?.(props.info.id, hovering);
    } else props.onResponseHoverChange?.(props.info.id, hovering);
    if (hoverIntentTimer) {
      clearTimeout(hoverIntentTimer);
      hoverIntentTimer = undefined;
    }
    if (!hovering) {
      setIsUserMessageHoverActive(false);
      if (hoveredUserMessageId) {
        onUserMessageHoverChange?.(hoveredUserMessageId, false);
        hoveredUserMessageId = null;
      }
      return;
    }
    if (!isUser()) return;
    const messageId = hoverTimestampMessageId();
    hoverIntentTimer = setTimeout(() => {
      hoverIntentTimer = undefined;
      hoveredUserMessageId = messageId;
      setIsUserMessageHoverActive(true);
      onUserMessageHoverChange?.(messageId, true);
    }, HOVER_INTENT_DELAY_MS);
  };
  createEffect(
    () => {
      const visible = timestampVisible();
      return { visible, active: !visible && timestampTransitionActive() };
    },
    ({ visible, active }) => {
      if (timestampTransitionTimer) {
        clearTimeout(timestampTransitionTimer);
        timestampTransitionTimer = undefined;
      }
      if (visible) {
        setTimestampTransitionActive(true);
        return;
      }
      if (!active) return;
      timestampTransitionTimer = setTimeout(() => {
        timestampTransitionTimer = undefined;
        setTimestampTransitionActive(false);
      }, TIMESTAMP_TRANSITION_RETAIN_MS);
    }
  );
  onCleanup(() => {
    if (hoverIntentTimer) clearTimeout(hoverIntentTimer);
    if (timestampTransitionTimer) clearTimeout(timestampTransitionTimer);
    if (hoveredUserMessageId) onUserMessageHoverChange?.(hoveredUserMessageId, false);
    if (isUser()) {
      if (!isSteeringMessage()) props.onTurnHoverChange?.(props.info.id, false);
    } else props.onResponseHoverChange?.(props.info.id, false);
  });
  const sentTimestamp = createMemo(() => formatMessageSentTime(props.info.time.created));
  const assistant = () => (isAssistantMessage(props.info) ? props.info : null);
  // While the composer's usage-limit banner is up for this session, the latest
  // assistant 429 error card would repeat the same message and actions; hide it
  // until the banner clears.
  const coveredByUsageLimitBanner = createMemo(() => {
    if (!(props.isLastAssistant ?? false)) return false;
    const error = assistant()?.error;
    if (!error || isAbortedAssistantError(error)) return false;
    if (!parseUsageLimitNotice(error.data?.message || error.name)) return false;
    const activeNotice = getActiveUsageLimitNotice(props.info.sessionID);
    return !!activeNotice && shouldDisplayUsageLimitNotice(activeNotice);
  });
  const providerAuthRequired = createMemo(() => {
    const error = assistant()?.error;
    return (
      !isAbortedAssistantError(error) &&
      (isProviderAuthFailure(error) || providerAuthRestoredForMessage(props.info.id))
    );
  });
  const providerAuthProviderID = createMemo(() => {
    const info = assistant();
    if (!info) return null;
    const data = info.error?.data;
    const errorProviderID = data && 'providerID' in data ? data.providerID : undefined;
    return isString(errorProviderID) && errorProviderID.trim() ? errorProviderID : info.providerID;
  });
  createEffect(
    () => {
      const info = assistant();
      const providerID = providerAuthProviderID();
      return info && providerID && providerAuthRequired()
        ? { providerID, id: info.id, created: info.time.created }
        : null;
    },
    (failure) => {
      if (failure) markProviderAuthFailure(failure.providerID, failure.id, failure.created);
    }
  );
  const providerAuthRestored = createMemo(() => {
    const info = assistant();
    const providerID = providerAuthProviderID();
    return (
      !!info &&
      !!providerID &&
      !providerRequiresReconnection(providerID) &&
      providerAuthRestoredForMessage(info.id)
    );
  });
  const assistantErrorMessage = createMemo(() => {
    const error = assistant()?.error;
    if (isAbortedAssistantError(error)) return null;
    if (coveredByUsageLimitBanner()) return null;
    if (providerAuthRequired() && (providerAuthRestored() || props.retryState === 'resolved')) {
      return 'Provider reconnected.';
    }
    if (error && props.retryState) {
      if (props.retryState === 'resolved') {
        return 'Provider reconnected.';
      }
      if (props.retryState === 'recovered') {
        return 'Recovered after an automatic retry. Work continued.';
      }
      if (props.retryState === 'retrying') {
        return 'Response interrupted. Retrying automatically…';
      }
      return 'Response interrupted. Retried automatically.';
    }
    if (providerAuthRequired()) {
      return 'You are signed out of this provider. Re-authenticate to continue.';
    }
    const message = error?.data?.message?.trim();
    if (message) return message;
    return friendlyErrorName(error?.name);
  });
  const assistantErrorDetails = createMemo(() => {
    if (
      !assistantErrorMessage() ||
      props.retryState === 'resolved' ||
      (providerAuthRequired() && providerAuthRestored())
    )
      return null;
    const info = assistant();
    const providerMessage = formatProviderErrorMessage(info?.error, {
      providerID: info?.providerID,
    });
    const rows = getProviderErrorDetailRows(info?.error, {
      providerID: info?.providerID,
      modelID: info?.modelID,
    });
    return rows.length ? { summary: providerMessage, rows } : null;
  });
  const assistantRetryAt = createMemo(() => {
    if (
      props.hideErrorAction ||
      !props.isLastAssistant ||
      !assistant()?.error ||
      providerAuthRequired()
    )
      return undefined;
    const status = state.sessionStatus[props.info.sessionID];
    return status?.type === 'retry' ? status.next : undefined;
  });
  const canRetryAssistant = createMemo(() => {
    const error = assistant()?.error;
    return (
      !!error &&
      (!props.retryState ||
        (props.retryState === 'retrying' && assistantRetryAt() !== undefined)) &&
      !isAbortedAssistantError(error) &&
      !(providerAuthRequired() && providerAuthRestored())
    );
  });
  const assistantErrorAction = createMemo(() => {
    if (props.hideErrorAction || !(props.isLastAssistant ?? false) || !canRetryAssistant())
      return undefined;
    if (providerAuthRequired() && !providerAuthRestored()) {
      const selectedProviderID = state.selectedModel?.providerID;
      if (selectedProviderID && selectedProviderID !== providerAuthProviderID()) return undefined;
      return {
        label: 'Re-authenticate',
        run: () => requestProviderConnection(providerAuthProviderID()!),
      };
    }

    return {
      label: 'Retry',
      run: () => void retryMessage(assistant()!.id, assistant()!.sessionID),
    };
  });
  const isSubagent = () => assistant()?.mode === 'subagent';
  const normalizedParts = createMemo(() =>
    assistant()
      ? collapseLeadingDuplicateFileEvents(
          props.parts,
          props.previousTrailingFileEventSignature ?? null
        )
      : props.parts
  );
  const isCompactedSummaryMessage = createMemo(
    () => !!assistant()?.summary || normalizedParts().some((part) => part.type === 'compaction')
  );
  const isPartStreaming = (part: Part) =>
    part.id === props.streamingPartId || !!props.presentation?.isPartPending(part);
  const getEffectivePartText = (part: Part) => {
    if (part.type !== 'text' && part.type !== 'reasoning') return null;

    const text =
      props.presentation?.textForPart(part) ??
      (part.id === props.streamingPartId ? props.streamingText || part.text : part.text);
    return isCompactedSummaryMessage()
      ? stripCompactionBoundaryMarkdown(text, isPartStreaming(part))
      : text;
  };
  const visibleAssistantParts = createMemo(() =>
    assistant()
      ? normalizedParts().filter((part) => {
          if (props.presentation?.hiddenParts().has(getPresentationPartKey(part))) return false;
          if (part.type === 'text') {
            const effectiveText = getEffectivePartText(part) || '';
            return effectiveText.trim().length > 0 && !isWorkspaceDirectoryText(effectiveText);
          }
          return shouldShowAssistantPartInline(part);
        })
      : normalizedParts()
  );
  const layoutAssistantParts = createMemo(() =>
    assistant() ? deduplicateFileEdits(visibleAssistantParts()) : []
  );
  const compactActivityPartKeys = createMemo(() => {
    const groups = props.compactActivityGroups;
    return new Map(
      groups?.flatMap((group) =>
        group.parts.map((part) => [`${part.messageID}\u0000${part.id}`, group] as const)
      ) || []
    );
  });
  // Matches AssistantMessageContent's keepEditInline for this message.
  const keepsEditsInline = () => {
    const info = assistant();
    return !!info && info.time.completed === undefined && !info.error;
  };
  const hasVisibleAssistantOutput = () => {
    const visibleParts = visibleAssistantParts().filter((part) => {
      if (
        !props.visibleActiveActivityPartKeys ||
        !isAssistantActivityPart(part) ||
        !isAssistantActivityPartRunning(part) ||
        isAssistantActiveInlineToolPart(part) ||
        // A live message keeps edits inline; they never enter the activity preview lifecycle.
        (isAssistantEditActivityPart(part) && keepsEditsInline()) ||
        // Auto-expanded thinking stays inline too, and can be a step's only output.
        (part.type === 'reasoning' &&
          !shouldCompactAssistantActivityPart(part, {
            keepEditInline: keepsEditsInline(),
            keepReasoningInline: !!props.keepReasoningInline,
          })) ||
        (part.type === 'tool' &&
          (props.questionRequestForTool?.(part) || props.permissionMatchForTool?.(part)))
      ) {
        return true;
      }
      const key = getAssistantActivityPartKey(part);
      return props.visibleActiveActivityPartKeys.has(key) || compactActivityPartKeys().has(key);
    });
    if (!props.compactActivityGroups) return visibleParts.length > 0;
    return visibleParts.some((part) => {
      if (!isAssistantActivityPart(part)) return true;
      const partKey = getAssistantActivityPartKey(part);
      if (
        props.visibleActiveActivityPartKeys?.has(partKey) ||
        props.retainedActivityPartKeys?.has(partKey) ||
        props.exitingActivityPartKeys?.has(partKey)
      ) {
        return true;
      }
      const group = compactActivityPartKeys().get(partKey);
      return !group || group.ownerMessageId === props.info.id || isCompactActivityExpanded(group);
    });
  };
  const diffRequest = createMemo(() => {
    if (assistantErrorMessage()) return null;
    const request = getAssistantDiffRequest(props.info, props.isLastAssistant ?? false);
    return request ? `${request.sessionID}\u0000${request.messageID}` : null;
  });

  const [diffs, setDiffs] = createSignal<FileDiff[]>();
  const [diffsLoading, setDiffsLoading] = createSignal(false);
  const diffDirectory = createMemo(() => {
    const sessionId = diffRequest()?.split('\u0000')[0];
    return sessionId
      ? state.sessions.find((session) => session.id === sessionId)?.directory
      : undefined;
  });
  createEffect(
    () => {
      const key = diffRequest();
      const [sessionID, messageID] = key?.split('\u0000') ?? [];
      return {
        sessionID,
        messageID,
        directory: diffDirectory(),
      };
    },
    ({ sessionID, messageID, directory }) => {
      if (!sessionID || !messageID) {
        const retire = () => {
          setDiffs(undefined);
          setDiffsLoading(false);
        };
        const { messageId, retireSummary } = untrack(() => ({
          messageId: props.info.id,
          retireSummary: props.onAssistantDiffSummaryRetire,
        }));
        if (!retireSummary || !untrack(diffs)?.length) {
          retire();
          return;
        }
        // A newer reply takes over the summary. Keep this one painted for a microtask so the
        // list can reserve its space before the removal, instead of clamping the viewport.
        let current = true;
        queueMicrotask(() => {
          if (current) retireSummary(messageId, retire);
        });
        return () => {
          current = false;
        };
      }
      let cancelled = false;
      setDiffsLoading(true);
      // Opening a completed chat keeps the transcript hidden until this summary row is known,
      // so the row does not land below the revealed bottom and ease the viewport after paint.
      const releaseReveal = untrack(() => props.onAssistantDiffLoadStart?.());
      const settle = (value: FileDiff[]) => {
        if (cancelled) return;
        setDiffs(value);
        setDiffsLoading(false);
        releaseReveal?.();
      };
      void client.session.diff(sessionID, messageID, { directory }).then(settle, () => settle([]));
      return () => {
        cancelled = true;
        releaseReveal?.();
      };
    }
  );
  // Settled diffs stay until the request effect retires them, including after the request ends.
  const visibleDiffs = createMemo(() => diffs() || []);
  let emptyDiffSettlementEpoch = 0;
  const compactionDivider = createMemo<CompactionPart | null>(() => {
    const parts = normalizedParts();
    const compactions = parts.filter((part): part is CompactionPart => part.type === 'compaction');
    if (compactions.length === 0) return null;
    const hasOtherVisibleContent = parts.some((part) => {
      if (part.type === 'compaction') return false;
      if (part.type === 'text') return (getEffectivePartText(part) || '').trim().length > 0;
      if (part.type === 'file') return true;
      return false;
    });
    return hasOtherVisibleContent ? null : compactions[compactions.length - 1]!;
  });
  const shouldRender = () => {
    if (compactionDivider()) return true;
    if (isUser()) return hasUserContent() || hasVisibleAutomaticActions() || hasOmittedDiffs();
    return !!assistantErrorMessage() || hasVisibleAssistantOutput() || visibleDiffs().length > 0;
  };
  createEffect(
    () => {
      const requestKey = diffRequest();
      if (!requestKey || diffsLoading()) return null;
      const settledDiffs = diffs();
      return !settledDiffs || settledDiffs.length > 0 || shouldRender() ? null : requestKey;
    },
    (requestKey) => {
      const epoch = ++emptyDiffSettlementEpoch;
      if (!requestKey) return;
      queueMicrotask(() => {
        if (
          epoch !== emptyDiffSettlementEpoch ||
          diffRequest() !== requestKey ||
          diffsLoading() ||
          diffs()?.length !== 0 ||
          shouldRender()
        ) {
          return;
        }
        untrack(() => props.onAssistantDiffSettledEmpty?.(props.info.id));
      });
    }
  );
  onCleanup(() => {
    emptyDiffSettlementEpoch += 1;
  });
  const hasStructuredAssistantParts = () =>
    assistant()
      ? visibleAssistantParts().some((part) => part.type !== 'text' && part.type !== 'file')
      : false;
  const hasVisibleReasoningPart = () =>
    assistant() ? visibleAssistantParts().some((part) => part.type === 'reasoning') : false;
  const assistantContainerVariant = () => {
    if (props.highlightFinalAnswer && hasVisibleReasoningPart()) {
      return 'plain';
    }

    return getAssistantContainerVariant({
      isUser: isUser(),
      visibleDiffCount: visibleDiffs().length,
      isSubagent: isSubagent(),
      hasStructuredAssistantParts: hasStructuredAssistantParts(),
      layoutParts: layoutAssistantParts(),
      highlightFinalAnswer: !!props.highlightFinalAnswer,
      hasError: !!assistantErrorMessage(),
    });
  };
  const assistantContainerClass = () => {
    const variant = assistantContainerVariant();
    if (variant === 'bare') return 'assistant-turn-content assistant-turn-content-bare';
    if (variant === 'plain') return 'assistant-turn-content assistant-turn-content-plain';
    return `assistant-turn-content${props.highlightFinalAnswer ? ' assistant-turn-content-highlighted' : ''}${props.highlightPlanningAnswer ? ' assistant-turn-content-planning' : ''}`;
  };
  const isWrapperlessAssistant = () => assistantContainerVariant() === 'plain';
  const parsedUserContent = createMemo(() =>
    isUser() ? parseUserMessageContent(normalizedParts()) : null
  );
  const isPlanImplementation = createMemo(() =>
    isPlanImplementationMessage(props.info, normalizedParts())
  );
  const stopProcessActionLabel = createMemo(() =>
    getStopProcessActionLabel(props.info, normalizedParts())
  );
  const followupActionTitle = createMemo(() =>
    getFollowupActionTitle(props.info, normalizedParts())
  );
  const isCompactUserAction = () =>
    isPlanImplementation() || stopProcessActionLabel() !== null || followupActionTitle() !== null;
  const automaticParts = () => parsedUserContent()?.automaticParts ?? [];
  const hasVisibleAutomaticActions = () =>
    automaticParts().some((part) => {
      const group = compactActivityPartKeys().get(getAssistantActivityPartKey(part));
      return !group || group.ownerMessageId === props.info.id || isCompactActivityExpanded(group);
    });
  const hasImageTextBubble = createMemo(() => {
    const parsed = parsedUserContent();
    return (
      !!parsed &&
      parsed.messageTexts.length > 0 &&
      parsed.fileParts.some((part) => part.mime.startsWith('image/'))
    );
  });
  const visiblePromptNumber = () =>
    isUser() && !isCompactUserAction() && props.showPromptNumber !== false
      ? props.promptNumber
      : undefined;
  const hasUserContent = createMemo(() => {
    const parsed = parsedUserContent();
    return parsed ? hasUserMessageContent(parsed) : false;
  });
  const hasOmittedDiffs = () =>
    props.info.role === 'user' && props.info.summary?.diffsOmitted === true;
  const isWrapperlessUserMessage = createMemo(() => {
    const parsed = parsedUserContent();
    return isCompactUserAction() || (parsed ? isWrapperlessUserMessageContent(parsed) : false);
  });
  const isEditingUserMessage = () => isUser() && editingMessageId() === props.info.id;
  const isSteeringMessage = () =>
    isUser() &&
    (props.steering ||
      (props.info.role === 'user' &&
        (props.info.delivery === 'steer' || props.info.pendingDelivery === 'steer')));
  const canEditUserMessage = () =>
    isUser() &&
    !isSteeringMessage() &&
    !isCompactUserAction() &&
    hasUserContent() &&
    props.info.sessionID === state.activeSessionId &&
    !isManagedSubagentSession() &&
    !isActiveSessionWorking() &&
    hasUserMessageEditableContent(normalizedParts());
  const [editContentLoading, setEditContentLoading] = createSignal(false);
  const [editContentError, setEditContentError] = createSignal('');
  let editContentController: AbortController | undefined;
  createEffect(
    () => [props.info.id, state.activeSessionId, editingMessageId()],
    () => {
      const cleanups: Array<() => void> = [];

      cleanups.push(() => {
        editContentController?.abort();
        editContentController = undefined;
        setEditContentLoading(false);
      });

      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    }
  );
  const handleUserCardClick = (event: MouseEvent) => {
    if (props.info.role !== 'user' || !hasUserContent() || isCompactUserAction()) return;
    const target = event.target;
    if (target instanceof Element && target.closest('.user-message-leading-content')) return;
    if (target instanceof Element && target.closest('button, a, textarea')) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) return;
    if (event.altKey) {
      const content = getUserMessageEditText(normalizedParts());
      if (!content.trim()) return;
      event.preventDefault();
      const sessionTitle = normalizeSessionTitle(
        state.sessions.find((session) => session.id === props.info.sessionID)?.title
      );
      const title = `${sessionTitle || 'User message'}${props.promptNumber ? ` [${props.promptNumber}]` : ''}`;
      postMessage({
        type: 'vscode/open-text',
        payload: { content, title, language: 'markdown' },
      });
      return;
    }

    if (!canEditUserMessage() || isEditingUserMessage()) return;
    const info = props.info;
    const beginEdit = (parts: Part[]) =>
      startEditingMessage(
        info.id,
        info.sessionID,
        getUserMessageEditText(parts),
        getUserMessageEditContext(parts),
        info.model,
        info.agent
      );
    const parts = normalizedParts();
    if (!parts.some((part) => part.type === 'file' && deferredFilePath(part.url))) {
      beginEdit(parts);
      return;
    }
    if (editContentController) return;
    const controller = new AbortController();
    editContentController = controller;
    setEditContentError('');
    setEditContentLoading(true);
    void (async () => {
      const resolved: Part[] = [];
      for (const part of parts) {
        controller.signal.throwIfAborted();
        resolved.push(
          part.type === 'file'
            ? { ...part, url: await loadFileContent(part.url, controller.signal) }
            : part
        );
      }
      if (
        !controller.signal.aborted &&
        props.info.id === info.id &&
        canEditUserMessage() &&
        !isEditingUserMessage()
      )
        beginEdit(resolved);
    })()
      // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Promise rejection values have no typed contract.
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setEditContentError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (editContentController !== controller) return;
        editContentController = undefined;
        setEditContentLoading(false);
      });
  };

  return (
    <Show when={shouldRender()}>
      <Show
        when={!compactionDivider()}
        fallback={
          <CompactionDivider
            part={compactionDivider()!}
            timestamp={assistant()?.time.completed ?? props.info.time.created}
            showTimestamp={props.showSentTimestamp}
            suppressTimestampAnimation={props.suppressTimestampAnimation}
          />
        }
      >
        <div
          ref={(element) => {
            turnRef = element;
          }}
          class={`chat-turn ${isUser() ? (hasUserContent() ? 'chat-turn-user' : 'chat-turn-automated') : 'chat-turn-assistant'}${isWrapperlessAssistant() ? ' chat-turn-assistant-plain' : ''}${pulseFinalMark() ? ' assistant-final-mark-pulse' : ''}`}
          onAnimationEnd={(event) => {
            if (event.animationName === 'assistant-final-mark-pulse') setPulseFinalMark(false);
          }}
        >
          <Show when={!isUser() || hasUserContent()}>
            <Show when={editContentLoading()}>
              <div role="status">Loading attachments for editing…</div>
            </Show>
            <Show when={editContentError()}>
              <div role="alert">{editContentError()} Click the message to retry.</div>
            </Show>
            <div
              class={`value chat-turn-content ${
                isUser()
                  ? `chat-turn-card user-message-card${isSteeringMessage() ? ' user-message-steering' : ''}${props.promptContinuation ? ' user-message-continuation' : ''}${isWrapperlessUserMessage() ? ' user-message-card-wrapperless' : ''}${isPlanImplementation() ? ' plan-implementation-action' : ''}${stopProcessActionLabel() ? ' stop-process-action' : ''}${followupActionTitle() ? ' followup-action' : ''}`
                  : assistantContainerClass()
              } ${isSubagent() ? 'chat-turn-subagent' : ''} ${canEditUserMessage() && !isEditingUserMessage() ? 'user-message-card-editable' : ''}`}
              onClick={handleUserCardClick}
              onMouseEnter={() => notifyUserMessageHoverChange(true)}
              onMouseLeave={() => notifyUserMessageHoverChange(false)}
            >
              <Show when={!hasImageTextBubble() ? visiblePromptNumber() : undefined}>
                {(promptNumber) => (
                  <span class="prompt-number-badge" aria-hidden="true">
                    {promptNumber()}
                  </span>
                )}
              </Show>
              <Show when={isUser() && hasUserContent()}>
                <Show
                  when={!isCompactUserAction()}
                  fallback={
                    <span
                      class={
                        followupActionTitle()
                          ? 'followup-action-label'
                          : isPlanImplementation()
                            ? 'plan-implementation-action-label'
                            : 'stop-process-action-label'
                      }
                      role="note"
                    >
                      <UiIcon
                        source={
                          isPlanImplementation() || followupActionTitle()
                            ? playIcon
                            : xmarkCircleSolidIcon
                        }
                        width={14}
                        height={14}
                      />
                      <Show
                        when={followupActionTitle()}
                        fallback={
                          isPlanImplementation() ? 'Implement the plan' : stopProcessActionLabel()
                        }
                      >
                        {(title) => (
                          <span>
                            <InlineCodeText text={title()} />
                          </span>
                        )}
                      </Show>
                    </span>
                  }
                >
                  <UserMessageContent
                    parts={normalizedParts()}
                    leadingAgent={
                      props.info.role === 'user' && props.info.agent === 'plan' ? 'plan' : undefined
                    }
                    promptNumber={hasImageTextBubble() ? visiblePromptNumber() : undefined}
                    onMessageHoverChange={notifyUserMessageHoverChange}
                  />
                </Show>
              </Show>
              <Show when={!isUser() && assistant()}>
                <AssistantMessageContent
                  // SAFETY: The surrounding shape or discriminator check establishes the AssistantMessage contract used below.
                  info={assistant() as AssistantMessage}
                  parts={visibleAssistantParts()}
                  errorMessage={assistantErrorMessage()}
                  errorDetails={assistantErrorDetails()}
                  errorIsNotice={
                    !!props.retryState || (providerAuthRequired() && providerAuthRestored())
                  }
                  errorAction={assistantErrorAction()}
                  errorRetryAt={assistantRetryAt()}
                  highlightFinalAnswer={props.highlightFinalAnswer}
                  highlightPlanningAnswer={props.highlightPlanningAnswer}
                  suppressHighlightedCardMetaParts={!!props.highlightFinalAnswer}
                  isLastAssistant={props.isLastAssistant}
                  nearViewport={props.nearViewport}
                  outerListVirtualized={props.outerListVirtualized}
                  textForPart={getEffectivePartText}
                  isPartStreaming={isPartStreaming}
                  allowInitialItemReveal={props.allowInitialAssistantItemReveal}
                  claimItemReveal={props.claimAssistantItemReveal}
                  questionRequestForTool={props.questionRequestForTool}
                  permissionMatchForTool={props.permissionMatchForTool}
                  compactActivityGroups={props.compactActivityGroups}
                  retainedActivityPartKeys={props.retainedActivityPartKeys}
                  exitingActivityPartKeys={props.exitingActivityPartKeys}
                  visibleActiveActivityPartKeys={props.visibleActiveActivityPartKeys}
                  groupedActiveActivityPartKeys={props.groupedActiveActivityPartKeys}
                  keepReasoningInline={props.keepReasoningInline}
                  expandReasoning={props.expandReasoning}
                />
              </Show>
            </div>
          </Show>
          <Show when={automaticParts().length > 0}>
            <AssistantMessageContent
              info={getAutomaticActionInfo(props.info)}
              parts={automaticParts()}
              textForPart={() => null}
              compactActivityGroups={hasUserContent() ? undefined : props.compactActivityGroups}
              nearViewport={props.nearViewport}
              outerListVirtualized={props.outerListVirtualized}
            />
          </Show>
          <Show when={isUser() && hasUserContent() && !isCompactUserAction()}>
            <time
              class={`message-sent-time${timestampVisible() ? ' is-visible' : ''}${timestampTransitionActive() ? ' is-transition-active' : ''}${props.suppressTimestampAnimation ? ' is-animation-suppressed' : ''}`}
              datetime={new Date(props.info.time.created).toISOString()}
              aria-hidden={ariaBoolean(!timestampVisible())}
            >
              {sentTimestamp()}
            </time>
          </Show>
          <Show when={hasOmittedDiffs()}>
            <div class="change-set-omission" role="note">
              <span class="change-set-omission-title">Large change set condensed</span>
              <span class="change-set-omission-detail">
                File-by-file events were omitted to keep this chat responsive.
              </span>
            </div>
          </Show>
          <Show when={assistant() && visibleDiffs().length > 0}>
            <DiffSummary
              diffs={visibleDiffs()}
              stateKey={`diff-summary\u0000${props.info.sessionID}\u0000${props.info.id}`}
            />
          </Show>
        </div>
      </Show>
    </Show>
  );
}
