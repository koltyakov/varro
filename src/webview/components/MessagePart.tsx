import {
  createEffect,
  Show,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
  untrack,
} from 'solid-js';
import type { JSX } from '@solidjs/web';
import { ariaBoolean } from '../lib/aria';
import { getMessageById, state, showThinking } from '../lib/state';
import { formatAgentLabel, formatModelName, formatVariantLabel } from '../lib/format';
import { formatDuration } from '../lib/message-metrics';
import type {
  AssistantMessage,
  Part,
  ReasoningPart,
  SubtaskPart,
  TextPart,
  ToolPart,
} from '../types';
import type { ToolCallPermissionMatch } from '../lib/tool-call-matching';
import { MarkdownRenderer } from './MarkdownRenderer';
import { ImagePreviewOverlay, createImagePreviewEffect } from './ImagePreview';
import type { PreviewImage } from './ImagePreview';
import { ToolCall } from './ToolCall';
import { formatDisplayPath } from '../lib/path-display';
import { modelSupportsReasoning } from '../lib/model-capabilities';
import { parseUsageLimitNotice, shouldDisplayUsageLimitNotice } from '../lib/usage-limit';
import { hasVisibleReasoningContent } from '../lib/reasoning-content';
import {
  getMessageBlockExpanded,
  getMessageBlockHeight,
  setMessageBlockExpanded,
  setMessageBlockHeight,
} from '../lib/tool-call-expansion-state';
import { AgentChip } from './message/AgentChip';
import { compactionLabel } from './message/CompactionDivider';
import { InlineMessageImage } from './InlineMessageImage';
import { FileTypeIcon } from './FileTypeIcon';
import { compressIcon, lightBulbIcon, navArrowRightIcon } from '../lib/ui-icons';
import { UiIcon } from './UiIcon';
import { FormattedModelName } from './chat-input/ToolbarPickers';
import { createDeferredPart, deferredFilePath } from '../lib/deferred-content';
import { BottomFollowMotion, getDistanceFromBottom } from './message-list/scrolling';

export function MessagePart(props: {
  part: Part;
  messageInfo?: AssistantMessage;
  streamedText?: string | null;
  streaming?: boolean;
  questionRequest?: (typeof state.questions)[number] | null;
  permissionMatch?: ToolCallPermissionMatch | null;
  renderPermissionPrompt?: boolean;
  lightweight?: boolean;
  compactFileChanges?: boolean;
  diffPreviewStateKey?: string;
  expandReasoning?: boolean;
}) {
  const p = () => props.part;
  const cacheMarkdownByContent = createMemo(
    () => !!props.messageInfo?.time.completed && !props.streaming
  );

  const isReasoning = createMemo(() => p().type === 'reasoning');

  const render = () => {
    if (isReasoning()) {
      return (
        <Show when={showThinking()}>
          <ReasoningBlock
            // SAFETY: This branch only renders reasoning parts. Read the current snapshot so
            // updates keep the block, and the reader's scroll position, mounted.
            part={p() as ReasoningPart}
            messageInfo={props.messageInfo}
            streamedText={props.streamedText}
            streaming={props.streaming}
            expandedByDefault={props.expandReasoning}
          />
        </Show>
      );
    }
    const part = p();
    switch (part.type) {
      case 'agent':
        return <AgentChip part={part} />;
      case 'patch':
        return null;
      case 'retry':
        return <RetryNotice part={part} />;
      case 'compaction':
        if (part.auto) {
          if (part.status === 'running') return null;
          return (
            <div class="assistant-activity-compaction" role="note">
              <UiIcon source={compressIcon} width={12} height={12} aria-hidden="true" />
              {compactionLabel(part)}
            </div>
          );
        }
        return (
          <div class="chat-compaction-notice">
            - context compacted (manual)
            <Show when={part.overflow}> after overflow</Show>
          </div>
        );
      case 'subtask':
        return <SubtaskBlock part={part} />;
      case 'step-finish':
        return null;
      case 'file':
        return <FileBlock part={part} />;
      default:
        return null;
    }
  };

  return (
    <Show
      when={p().type === 'tool'}
      fallback={
        <Show when={p().type === 'text'} fallback={render()}>
          <MarkdownRenderer
            sessionID={p().sessionID}
            directory={props.messageInfo?.path.cwd}
            // SAFETY: The Show branch only renders text parts. Read the current snapshot without remounting the renderer.
            content={props.streamedText ?? (p() as TextPart).text}
            cacheByContent={cacheMarkdownByContent()}
            forceStreaming={props.streaming}
            lightweight={props.lightweight}
          />
        </Show>
      }
    >
      <ToolCall
        // SAFETY: The Show branch only renders tool parts.
        part={p() as ToolPart}
        questionRequest={props.questionRequest}
        permissionMatch={props.permissionMatch}
        renderPermissionPrompt={props.renderPermissionPrompt}
        lightweight={props.lightweight}
        compactFileChanges={props.compactFileChanges}
        diffPreviewStateKey={props.diffPreviewStateKey}
      />
    </Show>
  );
}

function RetryNotice(props: { part: Extract<Part, { type: 'retry' }> }) {
  const usageLimit = createMemo(() =>
    parseUsageLimitNotice(props.part.error?.data?.message, { attempt: props.part.attempt })
  );

  return (
    <Show when={!usageLimit() || shouldDisplayUsageLimitNotice(usageLimit()!)}>
      <div class={`chat-retry-notice${usageLimit() ? ' usage-limit' : ''}`}>
        <span>↻ Retry attempt {props.part.attempt}</span>
        <Show
          when={usageLimit()}
          fallback={
            <Show when={props.part.error?.data?.message}>
              <span class="chat-retry-error">- {props.part.error!.data.message}</span>
            </Show>
          }
        >
          <span class="chat-retry-error">- usage limit reached</span>
        </Show>
      </div>
    </Show>
  );
}

function ReasoningBlock(props: {
  part: ReasoningPart;
  messageInfo?: AssistantMessage;
  streamedText?: string | null;
  streaming?: boolean;
  expandedByDefault?: boolean;
}) {
  const expansionKey = () =>
    `reasoning\u0000${props.part.sessionID}\u0000${props.part.messageID}\u0000${props.part.id}`;
  const isStreaming = () => !!props.streaming || props.part.time.end === undefined;
  // An interrupted block never receives an end time, but its finished message cannot stream.
  const isLive = () =>
    !!props.streaming || (isStreaming() && props.messageInfo?.time.completed === undefined);
  const isAutoExpansionRequested = () => !!props.expandedByDefault && isStreaming();
  const initialExpanded = untrack(
    () => getMessageBlockExpanded(expansionKey()) ?? isAutoExpansionRequested()
  );
  let currentExpansionKey = untrack(expansionKey);
  const [expanded, setExpanded] = createSignal(initialExpanded);
  const detail = createDeferredPart(() => props.part, expanded);
  // A history refresh replaces finished thinking with a bounded summary. Keep the text an open
  // block already shows until its details load: swapping in a loading label changes the block's
  // height and moves the whole transcript at the start of the next step.
  const shownText = createMemo<{ key: string; text: string } | undefined>((previous) => {
    if (!expanded()) return undefined;
    const key = expansionKey();
    if (!props.part.deferred) return { key, text: props.streamedText ?? props.part.text };
    return previous?.key === key ? previous : undefined;
  });
  const reasoningText = createMemo(() =>
    detail.part() !== props.part
      ? detail.part().text
      : (shownText()?.text ?? props.streamedText ?? props.part.text)
  );
  const subjectLabel = createMemo(() => getReasoningSubject(reasoningText()));
  const reasoningBody = createMemo(() => splitReasoningText(reasoningText()).body);
  const reasoningDescription = createMemo(() => reasoningBody().replace(/\s+/g, ' ').trim());
  const bodyText = createMemo(() => (expanded() ? reasoningBody() : ''));
  const hasBody = () =>
    !!props.part.deferred || hasVisibleReasoningContent(reasoningBody(), isStreaming());
  const detailLabel = () => getReasoningDetailLabel(props.messageInfo);
  const headerLabel = () =>
    formatReasoningHeader(
      subjectLabel() || (expanded() ? 'Reasoning' : reasoningDescription() || null)
    );
  const durationLabel = () => formatReasoningDuration(props.part.time);

  createEffect(expansionKey, (key) => {
    if (key === currentExpansionKey) return;
    currentExpansionKey = key;
    setExpanded(getMessageBlockExpanded(key) ?? false);
  });

  // Record an automatic expansion like a click, so the block stays open when its thought finishes
  // and after a remount. Collapsing it would either jump the transcript or leave blank space below.
  // A block the reader has already toggled keeps their choice.
  createEffect(
    () => (isAutoExpansionRequested() ? expansionKey() : null),
    (key) => {
      if (key === null || getMessageBlockExpanded(key) !== undefined) return;
      setMessageBlockExpanded(key, true);
      setExpanded(true);
    }
  );

  const toggleExpanded = () => {
    const nextExpanded = !expanded();
    setMessageBlockExpanded(expansionKey(), nextExpanded);
    setExpanded(nextExpanded);
  };

  return (
    <div class="chat-thinking-box">
      <button
        class="thinking-header"
        disabled={!hasBody()}
        aria-expanded={ariaBoolean(hasBody() ? expanded() : undefined)}
        onClick={() => hasBody() && toggleExpanded()}
      >
        <span class="thinking-label">
          <BrainTopicIcon class={isStreaming() ? 'thinking-in-progress' : undefined} />
          <span class={`thinking-label-text${isStreaming() ? ' shimmer-progress' : ''}`}>
            {headerLabel()}
            <Show when={detailLabel()}>
              {(label) => (
                <>
                  {' · '}
                  <FormattedModelName name={label()} showFastTooltip={false} />
                </>
              )}
            </Show>
          </span>
        </span>
        <Show when={durationLabel()}>
          <span class="thinking-duration">{durationLabel()}</span>
        </Show>
        <Show when={hasBody()}>
          <UiIcon
            source={navArrowRightIcon}
            class={`thinking-chevron ${expanded() ? 'expanded' : ''}`}
            width="12"
            height="12"
          />
        </Show>
      </button>
      <Show when={expanded() && hasBody() && expansionKey()} keyed>
        <ReasoningViewport
          live={isLive()}
          heightKey={expansionKey()}
          loading={!shownText() && detail.loading()}
        >
          <Show when={!shownText() && detail.loading()}>
            <span role="status">Loading thinking…</span>
          </Show>
          <Show when={!!shownText() || (!detail.loading() && !detail.error())}>
            <MarkdownRenderer
              sessionID={props.part.sessionID}
              directory={props.messageInfo?.path.cwd}
              content={bodyText()}
              cacheByContent={!isStreaming()}
              forceStreaming={isStreaming()}
              class="thinking-text"
            />
          </Show>
          <Show when={detail.error()}>
            <div role="alert">
              {detail.error()}{' '}
              <button type="button" onClick={detail.retry}>
                Retry
              </button>
            </div>
          </Show>
        </ReasoningViewport>
      </Show>
    </div>
  );
}

// Slightly over one line, so a line arriving mid-gesture does not prevent reattachment.
const REASONING_REATTACH_THRESHOLD_PX = 24;
const REASONING_FOLLOW_MAX_LAG_PX = 64;

/**
 * Scrolls expanded reasoning like the transcript. A live block opens at its latest line and
 * follows it until the reader scrolls up; scrolling back to the bottom resumes following.
 * A finished block opens at the top.
 */
function ReasoningViewport(props: {
  live: boolean;
  heightKey: string;
  loading: boolean;
  children: JSX.Element;
}) {
  let viewport: HTMLDivElement | undefined;
  let content: HTMLDivElement | undefined;
  const motion = new BottomFollowMotion();
  let wasLive = untrack(() => props.live);
  let following = wasLive;
  let followFrame = 0;
  let previousFrameTime: number | null = null;
  let observedTop = 0;
  let observedBottom = 0;
  let observedWidth = 0;

  // A remounted block reloads its text. Hold its last height, or it shrinks and grows on screen.
  const reservedHeight = () => {
    const height = props.loading ? getMessageBlockHeight(props.heightKey) : undefined;
    return height === undefined ? undefined : `${height}px`;
  };

  const recordPosition = (element: HTMLDivElement) => {
    observedTop = element.scrollTop;
    observedBottom = Math.max(0, element.scrollHeight - element.clientHeight);
    element.classList.toggle('has-more-above', observedTop > 1);
    element.classList.toggle('has-more-below', observedTop < observedBottom - 1);
  };

  const cancelFollowFrame = () => {
    if (followFrame) cancelAnimationFrame(followFrame);
    followFrame = 0;
    previousFrameTime = null;
    motion.reset();
  };

  const jumpToLatest = (element: HTMLDivElement) => {
    cancelFollowFrame();
    element.scrollTop = Math.max(0, element.scrollHeight - element.clientHeight);
    recordPosition(element);
  };

  const advanceFollow = (time: number) => {
    followFrame = 0;
    if (!following || !viewport?.isConnected) return;
    const target = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    const elapsed = previousFrameTime === null ? 16 : time - previousFrameTime;
    const next = motion.next(viewport.scrollTop, target, elapsed, REASONING_FOLLOW_MAX_LAG_PX);
    previousFrameTime = time;
    viewport.scrollTop = next;
    recordPosition(viewport);
    if (next < target) followFrame = requestAnimationFrame(advanceFollow);
    else previousFrameTime = null;
  };

  const followLatest = (element: HTMLDivElement) => {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) jumpToLatest(element);
    else if (!followFrame) followFrame = requestAnimationFrame(advanceFollow);
  };

  const detach = () => {
    following = false;
    cancelFollowFrame();
  };

  const resumeFollow = (element: HTMLDivElement) => {
    following = true;
    followLatest(element);
  };

  const handleResize = () => {
    if (!viewport?.isConnected) return;
    // The outer width excludes the scrollbar, which appears as the text first overflows.
    const reflowed = viewport.offsetWidth !== observedWidth;
    observedWidth = viewport.offsetWidth;
    if (!props.loading) setMessageBlockHeight(props.heightKey, viewport.offsetHeight);
    if (following && reflowed) {
      jumpToLatest(viewport);
      return;
    }
    recordPosition(viewport);
    if (following) followLatest(viewport);
  };

  const handleScroll = () => {
    if (!viewport) return;
    const previousTop = observedTop;
    const previousBottom = observedBottom;
    recordPosition(viewport);
    if (!props.live) return;
    // Follow writes are already recorded. Shrinking content clamps the position without input.
    if (observedTop < previousTop - 0.5 && observedBottom >= previousBottom) detach();
    else if (
      !following &&
      observedTop > previousTop + 0.5 &&
      observedBottom - observedTop <= REASONING_REATTACH_THRESHOLD_PX
    )
      resumeFollow(viewport);
  };

  const handleWheel = (event: WheelEvent) => {
    if (!viewport || !props.live || event.ctrlKey) return;
    // Release before the next follow frame can compete with the gesture's first step.
    if (event.deltaY < 0 && viewport.scrollTop > 0) detach();
    // At the physical bottom the browser has no movement to report.
    else if (event.deltaY > 0 && !following && getDistanceFromBottom(viewport) <= 1)
      resumeFollow(viewport);
  };

  onSettled(() => {
    if (!viewport || !content) return undefined;
    observedWidth = viewport.offsetWidth;
    if (following) jumpToLatest(viewport);
    else recordPosition(viewport);
    if (globalThis.ResizeObserver === undefined) return undefined;
    const observer = new ResizeObserver(handleResize);
    observer.observe(viewport);
    observer.observe(content);
    return () => observer.disconnect();
  });

  createEffect(
    () => props.live,
    (live) => {
      if (live === wasLive || !viewport) return;
      wasLive = live;
      if (live) {
        if (getDistanceFromBottom(viewport) <= REASONING_REATTACH_THRESHOLD_PX)
          resumeFollow(viewport);
        return;
      }
      if (!following) return;
      detach();
      viewport.scrollTop = 0;
      recordPosition(viewport);
    }
  );

  onCleanup(() => {
    cancelFollowFrame();
    // A closed block must not keep its rendered Markdown alive.
    viewport = undefined;
    content = undefined;
  });

  return (
    <div
      class="thinking-content"
      ref={(element) => (viewport = element)}
      style={{ 'min-height': reservedHeight() }}
      onScroll={handleScroll}
      onWheel={handleWheel}
    >
      <div class="thinking-item" ref={(element) => (content = element)}>
        {props.children}
      </div>
    </div>
  );
}

function getReasoningSubject(text: string) {
  const normalized = text.replace(/\r\n?/g, '\n');
  let index = 0;

  while (index < normalized.length) {
    const nextBreak = normalized.indexOf('\n', index);
    const lineEnd = nextBreak === -1 ? normalized.length : nextBreak;
    const line = normalized.slice(index, lineEnd).trim();
    if (line.length > 0) {
      const subjectMatch = line.match(/^\*\*(.+?)\*\*$/);
      const subject = subjectMatch?.[1]!.trim();
      return subject || null;
    }
    if (nextBreak === -1) break;
    index = nextBreak + 1;
  }

  return null;
}

export function splitReasoningText(text: string) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let subjectIndex = 0;

  while (subjectIndex < lines.length && lines[subjectIndex]!.trim().length === 0) {
    subjectIndex += 1;
  }

  const subjectLine = lines[subjectIndex]?.trim();
  const subjectMatch = subjectLine?.match(/^\*\*(.+?)\*\*$/);
  if (!subjectMatch) return { subject: null, body: text };

  const subject = subjectMatch[1]!.trim();
  if (!subject) return { subject: null, body: text };

  let bodyStart = subjectIndex + 1;
  while (bodyStart < lines.length && lines[bodyStart]!.trim().length === 0) {
    bodyStart += 1;
  }

  return {
    subject,
    body: lines.slice(bodyStart).join('\n'),
  };
}

export function formatReasoningHeader(subject: string | null, detail?: string | null) {
  const parts = [subject || 'Thinking'];
  if (detail) parts.push(detail);
  return parts.join(' · ');
}

export function formatReasoningDuration(time: ReasoningPart['time']) {
  if (time.end === undefined) return null;
  const elapsedMs = time.end - time.start;
  // Sub-second thinking spans are noise in the header; show nothing instead.
  if (elapsedMs < 1000) return null;
  return formatDuration(elapsedMs) || null;
}

function BrainTopicIcon(props: { class?: string }) {
  return (
    <UiIcon
      source={lightBulbIcon}
      class={props.class ? `thinking-topic-icon ${props.class}` : 'thinking-topic-icon'}
      width="12"
      height="12"
      aria-hidden="true"
    />
  );
}

function getReasoningDetailLabel(messageInfo?: AssistantMessage) {
  if (!messageInfo || messageInfo.mode !== 'subagent') return null;

  const parent = getMessageById(messageInfo.parentID)?.info;

  if (!parent || parent.role !== 'assistant') return null;

  const modelChanged =
    parent.providerID !== messageInfo.providerID || parent.modelID !== messageInfo.modelID;
  const variantChanged = (parent.variant || '') !== (messageInfo.variant || '');
  if (!modelChanged && !variantChanged) return null;

  const provider = state.providers.find((item) => item.id === messageInfo.providerID);
  const modelName = formatModelName(
    provider?.models[messageInfo.modelID]?.name || messageInfo.modelID
  );
  const parts: string[] = [];

  if (modelChanged) parts.push(modelName);
  if (messageInfo.variant) parts.push(formatVariantLabel(messageInfo.variant));
  else if (
    variantChanged &&
    !modelSupportsReasoning(messageInfo.providerID, messageInfo.modelID, state.providers)
  ) {
    parts.push('No thinking');
  }

  return parts.length > 0 ? parts.join(' · ') : null;
}

function SubtaskBlock(props: { part: SubtaskPart }) {
  return (
    <div class="chat-subtask-part">
      <div class="subtask-header">
        <div class="subtask-dot" />
        <span>{props.part.description}</span>
      </div>
      <Show when={props.part.agent}>
        <div class="subtask-meta">
          <Show when={props.part.agent}>
            <span>{formatAgentLabel(props.part.agent)}</span>
          </Show>
        </div>
      </Show>
    </div>
  );
}

function FileBlock(props: { part: Extract<Part, { type: 'file' }> }) {
  const [previewImage, setPreviewImage] = createSignal<PreviewImage | null>(null);
  const isImage = () => props.part.mime.startsWith('image/');
  const displayName = () => {
    if (props.part.source?.path) {
      return formatDisplayPath(props.part.source.path, state.editorContext.workspacePath);
    }
    if (props.part.filename) {
      return formatDisplayPath(props.part.filename, state.editorContext.workspacePath);
    }
    return '(file)';
  };
  const filePath = () => props.part.source?.path || props.part.filename;
  const openPreview = () => {
    setPreviewImage({
      url: props.part.url,
      alt: displayName(),
      title: displayName(),
      mime: props.part.mime,
    });
  };

  createImagePreviewEffect(
    () => previewImage() !== null,
    () => setPreviewImage(null)
  );

  return (
    <>
      <Show
        when={isImage()}
        fallback={
          <div class="chat-attachment-chip">
            <FileTypeIcon path={filePath()} class="chip-icon" />
            <span class="chip-label">{displayName()}</span>
          </div>
        }
      >
        <figure
          class={[
            'chat-image-figure',
            { 'chat-image-figure-deferred': !!deferredFilePath(props.part.url) },
          ]}
        >
          <button
            type="button"
            class="chat-image-preview-trigger"
            aria-label={`Open image preview: ${displayName()}`}
            onClick={openPreview}
          >
            <InlineMessageImage src={props.part.url} alt={displayName()} />
          </button>
          <figcaption class="chat-image-caption">
            {displayName()} <span class="chat-image-mime">· {props.part.mime}</span>
          </figcaption>
        </figure>
      </Show>
      <ImagePreviewOverlay image={previewImage()} onClose={() => setPreviewImage(null)} />
    </>
  );
}
