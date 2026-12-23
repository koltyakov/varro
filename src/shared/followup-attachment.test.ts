import { describe, expect, it } from 'vitest';
import {
  createFollowupAttachment,
  getFollowupAttachmentLabel,
  readFollowupAttachment,
  readFollowupFilePart,
} from './followup-attachment';
import { createPastedText, pastedTextDataUrl } from './pasted-text';
import { isPromptTextAttachmentName } from './prompt-text-attachments';

const action = { title: 'Fix `parse()`', prompt: 'Fix the parser.\n\nThen add a test.' };

describe('follow-up attachments', () => {
  it('round-trips the title and full prompt through drafts and sent file parts', () => {
    const file = createFollowupAttachment(action);
    expect(isPromptTextAttachmentName(file.relativePath)).toBe(true);
    expect(readFollowupAttachment(file)).toEqual(action);
    const part = {
      mime: 'text/plain',
      filename: file.relativePath,
      url: pastedTextDataUrl(file.pastedText!),
    };
    expect(readFollowupFilePart(part)).toEqual(action);
    expect(readFollowupFilePart({ ...part, url: 'varro-content:/part', followup: action })).toEqual(
      action
    );
    expect(getFollowupAttachmentLabel(action.title)).toBe('Fix parse()');
  });

  it('does not mislabel ordinary pastes or malformed content', () => {
    const file = createFollowupAttachment(action);
    expect(readFollowupAttachment(createPastedText(file.pastedText!))).toBeNull();
    expect(readFollowupAttachment({ ...file, pastedText: 'ordinary text' })).toBeNull();
    expect(
      readFollowupAttachment({ ...file, pastedText: 'Follow-up request: Title\n\n ' })
    ).toBeNull();
  });
});
