import { describe, expect, it } from 'vitest';
import { findDictatedRange, joinDictation } from './dictation-polish';

const dictated = (before: string, caret: number, text: string) => {
  const { start, end } = findDictatedRange({ text: before, caret }, text);
  return text.slice(start, end);
};

describe('findDictatedRange', () => {
  it('finds words inserted at the caret without the spaces around them', () => {
    expect(dictated('', 0, 'um fix it')).toBe('um fix it');
    expect(dictated('Fix this', 3, 'Fix um all of this')).toBe('um all of');
  });

  it('is not confused by words that repeat the draft', () => {
    expect(dictated('a test', 0, 'a great a test')).toBe('a great');
    expect(dictated('test ', 5, 'test test')).toBe('test');
  });

  it('keeps words whole when the caret moved before they were inserted', () => {
    expect(dictated('one three', 9, 'one two three')).toBe('two three');
    expect(dictated('one three', 9, 'one, um four three')).toBe('one, um four');
  });

  it('finds nothing when the draft is unchanged', () => {
    expect(dictated('Fix this', 3, 'Fix this')).toBe('');
  });
});

describe('joinDictation', () => {
  it.each([
    ['Earlier words', 'new ones', '', 'Earlier words new ones'],
    ['Earlier ', 'new ones', 'later', 'Earlier new ones later'],
    ['Earlier', ', then this', '. Later', 'Earlier, then this. Later'],
    ['\u4f60\u597d', '\u4e16\u754c', '', '\u4f60\u597d\u4e16\u754c'],
    ['Earlier\u200b', 'new ones', '\u200blater', 'Earlier\u200bnew ones\u200blater'],
    ['Earlier\u2060', 'new ones', '\u2060later', 'Earlier\u2060new ones\u2060later'],
  ])('puts the needed spaces around words after "%s"', (before, words, after, text) => {
    const joined = joinDictation(before, words, after);
    expect(joined.text).toBe(text);
    expect(joined.text.slice(0, joined.caret).endsWith(words)).toBe(true);
  });
});
