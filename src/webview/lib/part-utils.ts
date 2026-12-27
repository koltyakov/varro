import { isAbortedToolError } from '../../shared/error-classification';
import type { CompactionPart, Part, ToolPart } from '../types';
import { getToolFileChange, getToolReadPath } from './tool-file-change';
import { isReasoningPartVisible } from './reasoning-content';
import { showThinking } from './state';
import {
  getToolKind,
  isApplyPatchTool,
  isTodoToolName,
  isTodoToolTitle,
} from './tool-normalization';

export function isWorkspaceDirectoryText(text: string) {
  return text.startsWith('[Working directory:');
}

// Legacy history has no status on completed compactions.
export function isCompletedAutoCompaction(
  part: Part
): part is CompactionPart & { auto: true; status?: 'completed' } {
  return (
    part.type === 'compaction' &&
    part.auto &&
    (part.status === 'completed' || part.status === undefined)
  );
}

export function showsCompactionDivider(
  part: Part
): part is CompactionPart & ({ auto: false } | { status: 'failed' }) {
  return part.type === 'compaction' && (!part.auto || part.status === 'failed');
}

export function shouldShowAssistantPartInHighlightedCard(part: Part) {
  if (part.type === 'reasoning') return isReasoningPartVisible(part);
  if (part.type === 'text') {
    return part.text.trim().length > 0 && !isWorkspaceDirectoryText(part.text);
  }
  return shouldShowAssistantPartInline(part);
}

export function isFileEditPart(part: Part): boolean {
  if (part.type !== 'tool') return false;
  // SAFETY: The surrounding shape or discriminator check establishes the ToolPart contract used below.
  return getToolFileChange((part as ToolPart).tool, (part as ToolPart).state) !== null;
}

/** A pending edit call whose input has not identified its file yet. */
export function isUnresolvedPendingEditPart(part: Part) {
  return (
    part.type === 'tool' &&
    part.state.status === 'pending' &&
    getToolKind(part.tool) === 'edit' &&
    !isFileEditPart(part)
  );
}

/**
 * Providers that do not stream tool input (such as the Claude agent) still publish an empty
 * pending call before its input. Directly after a file edit, that call usually resolves into
 * the same card, so a standalone placeholder would paint and collapse a frame later.
 */
export function isPendingEditAwaitingMerge(parts: readonly Part[], index: number): boolean {
  if (!isUnresolvedPendingEditPart(parts[index]!)) return false;
  let previous = index - 1;
  while (previous >= 0 && isUnresolvedPendingEditPart(parts[previous]!)) previous -= 1;
  return previous >= 0 && isFileEditPart(parts[previous]!);
}

export function isFileReadPart(part: Part): boolean {
  if (part.type !== 'tool') return false;
  // SAFETY: The surrounding shape or discriminator check establishes the ToolPart contract used below.
  return getToolReadPath((part as ToolPart).tool, (part as ToolPart).state) !== null;
}

export function isTodoToolPart(part: Extract<Part, { type: 'tool' }>) {
  if (isTodoToolName(part.tool)) return true;

  const title =
    (part.state.status === 'running' || part.state.status === 'completed'
      ? part.state.title
      : undefined) || '';
  return isTodoToolTitle(title);
}

export function shouldShowAssistantPartInline(part: Part, respectThinkingToggle = true) {
  if (part.type === 'tool') {
    if (isTodoToolPart(part)) return false;
    if (isApplyPatchTool(part.tool) && isAbortedToolError(part.state) && !isFileEditPart(part)) {
      return false;
    }
    return true;
  }

  switch (part.type) {
    case 'text':
      return part.text.trim().length > 0;
    case 'reasoning':
      return respectThinkingToggle ? showThinking() && isReasoningPartVisible(part) : true;
    case 'compaction':
      return showsCompactionDivider(part);
    case 'agent':
    case 'retry':
    case 'subtask':
    case 'file':
      return true;
    default:
      return false;
  }
}

export function getFinalAssistantTextPartId(
  parts: Part[],
  isCompleted: boolean,
  textForPart?: (part: Part) => string | null
): string | null {
  if (!isCompleted) return null;

  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index]!;
    const effectiveText = textForPart?.(part);
    const effectivePart =
      effectiveText !== null &&
      effectiveText !== undefined &&
      (part.type === 'text' || part.type === 'reasoning')
        ? { ...part, text: effectiveText }
        : part;
    if (!shouldShowAssistantPartInline(effectivePart, false)) continue;
    if (part.type !== 'text') return null;
    return part.id;
  }

  return null;
}
