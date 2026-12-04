import { describe, expect, it } from 'vitest';
import { hasVisibleReasoningContent } from './reasoning-content';

describe('hasVisibleReasoningContent', () => {
  it.each([
    ['', false, false],
    [' \n', false, false],
    ['<!-- -->', false, false],
    ['<!-- a -->\n<!-- b -->', false, false],
    ['Prose', true, true],
    ['<!-- a --> Prose', true, true],
    ['<b>markup', true, true],
    // Finished text keeps literal markup that could still become a comment while it arrives.
    ['<', true, false],
    ['<!-', true, false],
    ['<!-- open', true, false],
    ['<!-- a --> <!', true, false],
  ])('classifies %j as finished %s and arriving %s', (text, finished, arriving) => {
    expect(hasVisibleReasoningContent(text)).toBe(finished);
    expect(hasVisibleReasoningContent(text, true)).toBe(arriving);
  });
});
