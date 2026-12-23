import type { FollowupAttachment } from '../../shared/followup-attachment';

/** `inline` places the chip at the caret; otherwise it joins the attachment strip. */
export type FollowupPromptRequest = {
  sessionId: string;
  action: FollowupAttachment;
  inline: boolean;
};

const targets = new Set<(request: FollowupPromptRequest) => boolean>();

/** Registers a composer. It returns true for the requests it owns. */
export function registerFollowupPromptTarget(
  target: (request: FollowupPromptRequest) => boolean
): () => void {
  targets.add(target);
  return () => targets.delete(target);
}

/** Returns false when no mounted composer owns the session. */
export function addFollowupToPrompt(request: FollowupPromptRequest): boolean {
  return Array.from(targets).some((target) => target(request));
}

export function isPromptComposerFocused(): boolean {
  return !!document.activeElement?.matches('.interactive-input-part [contenteditable="true"]');
}
