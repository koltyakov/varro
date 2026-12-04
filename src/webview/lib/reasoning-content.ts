import type { ReasoningPart } from '../types';

/**
 * Whether anything follows the leading whitespace and HTML comments. While text is still arriving,
 * an unfinished comment, from its first `<`, stays hidden. In finished text it is literal content.
 */
export function hasVisibleReasoningContent(text: string, arriving = false) {
  let index = 0;
  while (true) {
    while (index < text.length && !text[index]!.trim()) index += 1;
    if (index === text.length) return false;
    if (!text.startsWith('<!--', index))
      return !arriving || !'<!--'.startsWith(text.slice(index, index + 4));
    const end = text.indexOf('-->', index + 4);
    if (end === -1) return !arriving;
    index = end + 3;
  }
}

export function isReasoningPartVisible(part: Pick<ReasoningPart, 'text' | 'time'>) {
  return hasVisibleReasoningContent(part.text, part.time.end === undefined);
}
