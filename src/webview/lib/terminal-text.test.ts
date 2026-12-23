import { describe, expect, it, vi } from 'vitest';
import { TerminalSnapshots, TerminalText, terminalText } from './terminal-text';

describe('terminal display text', () => {
  it('handles every split of CSI, SGR, and OSC with BEL, ST and C1 forms', () => {
    const raw =
      'A\t\x1b[?25l\x1b[38;5;42mB\x9b0m\r\n\x1b]8;;url\x07link\x1b]8;;\x1b\\\x9d0;title\x9c🌿';
    const expected = 'A\tB\r\nlink🌿';
    for (let split = 0; split <= raw.length; split++) {
      const stream = new TerminalText();
      expect(stream.append(raw.slice(0, split)) + stream.append(raw.slice(split))).toBe(expected);
    }
    const stream = new TerminalText();
    expect(
      raw
        .split('')
        .map((char) => stream.append(char))
        .join('')
    ).toBe(expected);
    expect(terminalText('literal \\033[31m\t[0m\n')).toBe('literal \\033[31m\t[0m\n');
  });

  it('parses each appended character once across cumulative 20,000-row snapshots', () => {
    const append = vi.spyOn(TerminalText.prototype, 'append');
    try {
      const snapshots = new TerminalSnapshots();
      const row = '\x1b[31mred\x1b[m\n';
      const raw = row.repeat(20_000);
      for (let i = 0; i < raw.length; i += 4096) snapshots.update(raw.slice(0, i));
      expect(snapshots.update(raw)).toBe('red\n'.repeat(20_000));
      expect(append.mock.calls.reduce((sum, [chunk]) => sum + chunk.length, 0)).toBe(raw.length);
      expect(snapshots.update('replaced\x1b]')).toBe('replaced');
      expect(snapshots.update('new tail')).toBe('new tail');
    } finally {
      append.mockRestore();
    }
  });
});
