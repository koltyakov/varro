import type { FollowupAction } from './followups';
import { parseFollowupTitle } from './followups';
import { createPastedText, readPastedTextDataUrl } from './pasted-text';
import type { DroppedFile } from './protocol';
import type { FilePart } from './opencode-types';

const FOLLOWUP_HEADER = 'Follow-up request: ';

export type FollowupAttachment = Pick<FollowupAction, 'title' | 'prompt'>;

// Follow-ups are text attachments so drafts, queueing, and sends use the same lifecycle.
export function createFollowupAttachment(action: FollowupAttachment): DroppedFile {
  const file = createPastedText(`${FOLLOWUP_HEADER}${action.title}\n\n${action.prompt}`);
  return { ...file, relativePath: file.relativePath.replace('pasted-text-', 'followup-') };
}

export function isFollowupAttachmentFilename(filename: string): boolean {
  return /^followup-[a-f0-9]{8}\.txt$/.test(filename);
}

export function readFollowupAttachment(
  file: Pick<DroppedFile, 'relativePath' | 'pastedText'>
): FollowupAttachment | null {
  if (
    !isFollowupAttachmentFilename(file.relativePath) ||
    !file.pastedText?.startsWith(FOLLOWUP_HEADER)
  )
    return null;
  const separator = file.pastedText.indexOf('\n\n');
  if (separator < 0) return null;
  const title = parseFollowupTitle(file.pastedText.slice(FOLLOWUP_HEADER.length, separator));
  const prompt = file.pastedText.slice(separator + 2);
  return title && prompt.trim() ? { title, prompt } : null;
}

export function readFollowupFilePart(
  part: Pick<FilePart, 'mime' | 'filename' | 'url' | 'followup'>
): FollowupAttachment | null {
  if (part.mime !== 'text/plain' || !part.filename || !isFollowupAttachmentFilename(part.filename))
    return null;
  return (
    part.followup ??
    readFollowupAttachment({
      relativePath: part.filename,
      pastedText: readPastedTextDataUrl(part.url) ?? undefined,
    })
  );
}

/** Chip labels are plain text, so drop the inline code markers that buttons render. */
export function getFollowupAttachmentLabel(title: string): string {
  return title.replaceAll('`', '');
}
