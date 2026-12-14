import { describe, expect, it } from 'vitest';
import {
  isPlaceholderSessionTitle,
  isSessionTitleFallbackCandidate,
  normalizeSessionTitle,
} from './session-title';

describe('normalizeSessionTitle', () => {
  it('collapses generated timestamped new-session titles', () => {
    expect(normalizeSessionTitle('New session - 2026-04-22T17:00:10.819Z')).toBe('New Chat');
    expect(normalizeSessionTitle('New session - 2026-04-22T17:00:10+05:30')).toBe('New Chat');
    expect(normalizeSessionTitle('New session - 2026-04-22T17:00:10Z')).toBe('New Chat');
  });

  it('collapses generated timestamped child-session titles', () => {
    expect(normalizeSessionTitle('Child session - 2026-05-27T10:00:00.000Z')).toBe('New Chat');
    expect(normalizeSessionTitle('Child session - 2026-04-22T17:00:10+05:30')).toBe('New Chat');
    expect(normalizeSessionTitle('Child session - 2026-04-22T17:00:10Z')).toBe('New Chat');
  });

  it('renames the legacy empty-session title', () => {
    expect(normalizeSessionTitle('New session')).toBe('New Chat');
    expect(normalizeSessionTitle(' New session ')).toBe('New Chat');
  });

  it('returns an empty title for nullish and blank input', () => {
    expect(normalizeSessionTitle(null)).toBe('');
    expect(normalizeSessionTitle(undefined)).toBe('');
    expect(normalizeSessionTitle('')).toBe('');
    expect(normalizeSessionTitle('   ')).toBe('');
  });

  it('preserves non-generated titles after trimming', () => {
    expect(normalizeSessionTitle(' New session - onboarding notes ')).toBe(
      'New session - onboarding notes'
    );
    expect(normalizeSessionTitle('New session - 2026-04-22')).toBe('New session - 2026-04-22');
  });
});

describe('isPlaceholderSessionTitle', () => {
  it('detects empty and generated session titles', () => {
    expect(isPlaceholderSessionTitle('')).toBe(true);
    expect(isPlaceholderSessionTitle('New Chat')).toBe(true);
    expect(isPlaceholderSessionTitle('New session')).toBe(true);
    expect(isPlaceholderSessionTitle('New session - 2026-04-22T17:00:10Z')).toBe(true);
    expect(isPlaceholderSessionTitle('Fix build')).toBe(false);
  });
});

describe('image title fallback candidates', () => {
  it.each([
    'Check this!',
    'Can you please review these?',
    'Compare the attached screenshots',
    'Check this [Image 1] [Image 2]',
    'Image analysis',
  ])(
    'checks for images behind the generic title "%s" without treating it as a new chat',
    (title) => {
      expect(isSessionTitleFallbackCandidate(title)).toBe(true);
      expect(isPlaceholderSessionTitle(title)).toBe(false);
    }
  );

  it.each(['Check this deployment', 'Image analysis pipeline', 'Compare staging screenshots'])(
    'keeps the specific title "%s"',
    (title) => expect(isSessionTitleFallbackCandidate(title)).toBe(false)
  );
});
