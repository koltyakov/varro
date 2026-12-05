import { storePath } from '@solidjs/signals';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WebviewMessage } from '../../shared/protocol';
import { fixture } from '../test-fixtures';
import type { AssistantMessage, MessageEntry, Part, TextPart } from '../types';
import {
  clearMessages,
  finishMessageStreaming,
  replaceMessages,
  setState,
  upsertPart,
} from './state';

const bridgeWindow = fixture<{ __sendToExtension?: (message: WebviewMessage) => void }>(window);
let sent: WebviewMessage[] = [];

const SHOWN = 'Private paragraph one.\n\nPrivate paragraph two';

function reply(parts: Part[]): MessageEntry {
  const info: AssistantMessage = {
    id: 'assistant-1',
    sessionID: 'session-1',
    role: 'assistant',
    parentID: 'user-1',
    modelID: 'model',
    providerID: 'provider',
    mode: 'build',
    path: { cwd: '/workspace', root: '/workspace' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1 },
  };
  return { info, parts };
}

function textPart(id: string, text: string, end?: number): Part {
  const part: TextPart = {
    id,
    sessionID: 'session-1',
    messageID: 'assistant-1',
    type: 'text',
    text,
  };
  if (end !== undefined) part.time = { start: 1, end };
  return part;
}

function streamText(partId: string) {
  setState(storePath('streamingPartId', partId));
  setState(storePath('streamingText', SHOWN));
}

function loggedLines(): string[] {
  return sent.flatMap((message) =>
    message.type === 'log' && message.payload.msg.startsWith('Text stream ended by')
      ? [message.payload.msg]
      : []
  );
}

describe('text stream end diagnostics', () => {
  beforeEach(() => {
    replaceMessages([reply([textPart('text-1', ''), textPart('text-0', 'Settled')])]);
    sent = [];
    bridgeWindow.__sendToExtension = (message) => sent.push(message);
  });

  afterEach(() => {
    delete bridgeWindow.__sendToExtension;
  });

  it('reports a full-part update that ends a live stream, without its text', () => {
    streamText('text-1');
    upsertPart(textPart('text-1', 'Private paragraph one.'));

    expect(loggedLines()).toEqual([
      'Text stream ended by full-part update in session-1 message assistant-1 part text-1: ' +
        'streamingPartId cleared; text, no end time, shorter than shown; reply unfinished',
    ]);
    expect(loggedLines().join('\n')).not.toContain('Private');
  });

  it('stays quiet for updates to parts that are not streaming', () => {
    streamText('text-1');
    upsertPart(textPart('text-0', 'Settled again', 2));

    expect(loggedLines()).toEqual([]);
  });

  it('reports message completion, transcript clears, and history replacement', () => {
    streamText('text-1');
    finishMessageStreaming('assistant-1');
    streamText('text-1');
    clearMessages();
    replaceMessages([reply([textPart('text-1', '')])]);
    setState(storePath('interruptedStreamingPartId', 'text-1'));
    replaceMessages([]);

    expect(loggedLines()).toEqual([
      'Text stream ended by message completion in session-1 message assistant-1 part text-1: ' +
        'streamingPartId cleared; reply unfinished',
      'Text stream ended by transcript clear (session switch or new chat) in session-1 ' +
        'message assistant-1 part text-1: streamingPartId cleared; reply unfinished',
      'Text stream ended by history replacement in session-1 message assistant-1 part text-1: ' +
        'interrupted part cleared; reply unfinished',
    ]);
    expect(loggedLines().join('\n')).not.toContain('Private');
  });
});
