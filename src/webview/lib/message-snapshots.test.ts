import { createRoot, createStore, flush, untrack } from 'solid-js';
import { describe, expect, it } from 'vitest';
import type { MessageEntry } from '../types';
import { createMessageSnapshots } from './message-snapshots';
import { parseUserMessageContent } from './user-message-content';

function prompt(text: string): MessageEntry {
  return {
    info: {
      id: 'prompt',
      sessionID: 'session',
      role: 'user',
      time: { created: 0 },
      agent: 'build',
      model: { providerID: 'openai', modelID: 'gpt-5' },
    },
    parts: [{ id: 'part', sessionID: 'session', messageID: 'prompt', type: 'text', text }],
  };
}

describe('message snapshots', () => {
  it('shares one parse per prompt until its text changes', () => {
    const [state, setState] = createStore<{ entries: MessageEntry[] }>({
      entries: [prompt('Before')],
    });
    const { snapshots, dispose } = createRoot((disposeRoot) => ({
      snapshots: createMessageSnapshots(() => state.entries),
      dispose: disposeRoot,
    }));
    const parse = () => parseUserMessageContent(untrack(snapshots)[0]!.parts);
    const edit = (text: string) => {
      setState((draft) => {
        const part = draft.entries[0]?.parts[0];
        if (part?.type === 'text') part.text = text;
      });
      flush();
    };
    try {
      const before = parse();
      expect(before.messageTexts).toEqual(['Before']);
      expect(parse()).toBe(before);
      edit('After');
      expect(parse().messageTexts).toEqual(['After']);
      edit('After again');
      expect(parse().messageTexts).toEqual(['After again']);
      expect(before.messageTexts).toEqual(['Before']);
    } finally {
      dispose();
    }
  });

  it('parses arrays that are not snapshots every time', () => {
    const { parts } = prompt('Draft');
    expect(parseUserMessageContent(parts)).not.toBe(parseUserMessageContent(parts));
  });
});
