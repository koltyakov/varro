type Mode = 'text' | 'escape' | 'csi' | 'osc' | 'oscEscape';

/** Presentation only. Carry parser state, never an unbounded partial OSC payload. */
export class TerminalText {
  private mode: Mode = 'text';

  append(chunk: string): string {
    if (
      this.mode === 'text' &&
      !chunk.includes('\x1b') &&
      !chunk.includes('\x9b') &&
      !chunk.includes('\x9d') &&
      !chunk.includes('\x9c')
    )
      return chunk;
    let start = 0;
    let text = '';
    for (let i = 0; i < chunk.length; i++) {
      const code = chunk.charCodeAt(i);
      if (this.mode === 'osc' || this.mode === 'oscEscape') {
        if (code === 7 || code === 0x9c || (this.mode === 'oscEscape' && code === 92))
          this.mode = 'text';
        else this.mode = code === 27 ? 'oscEscape' : 'osc';
      } else if (code === 27 || code === 0x9b || code === 0x9d || code === 0x9c) {
        if (start < i) text += chunk.slice(start, i);
        this.mode = code === 27 ? 'escape' : code === 0x9b ? 'csi' : code === 0x9d ? 'osc' : 'text';
      } else if (this.mode === 'text') {
        continue;
      } else if (this.mode === 'escape' && code === 91) this.mode = 'csi';
      else if (this.mode === 'escape' && code === 93) this.mode = 'osc';
      else if (code < 0x20 || code > 0x7e) {
        // A malformed control must not swallow a newline or the following Unicode text.
        this.mode = 'text';
        continue;
      } else if (code >= (this.mode === 'csi' ? 0x40 : 0x30)) this.mode = 'text';
      start = i + 1;
    }
    return text + chunk.slice(start);
  }
}

export function terminalText(value: string) {
  return new TerminalText().append(value);
}

/** Live tool metadata contains cumulative snapshots. A replacement or a
 * sliding tail must start a fresh parse rather than inherit a partial escape. */
export class TerminalSnapshots {
  private parser = new TerminalText();
  private raw = '';
  private text = '';

  update(raw: string) {
    if (!raw.startsWith(this.raw)) {
      this.parser = new TerminalText();
      this.raw = '';
      this.text = '';
    }
    this.text += this.parser.append(raw.slice(this.raw.length));
    this.raw = raw;
    return this.text;
  }
}
