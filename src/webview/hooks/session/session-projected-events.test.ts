import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssistantMessage, MessageEntry, Part } from '../../types';
import { getToolFileChanges } from '../../lib/tool-file-change';
import type { ServerEvent } from '../../../shared/protocol';
import { StreamingToolContent } from '../../../extension/streaming-tool-content';

const { upsertPart, applyMessagePartDelta } = vi.hoisted(() => ({
  upsertPart: vi.fn(),
  applyMessagePartDelta: vi.fn(),
}));

/* oxlint-disable anti-slop/no-module-mocking -- These tests exercise projected-event integration with the session store. */
vi.mock('../../lib/stores/session-store', () => ({
  sessionStore: { upsertPart, applyMessagePartDelta },
}));

const { createProjectedSessionEventHandler } = await import('./session-projected-events');

const SESSION_ID = 'session-1';
const MESSAGE_ID = 'assistant-1';
const CALL_ID = 'call-1';
type EventProperties = NonNullable<ServerEvent['properties']>;

function assistantInfo(id = MESSAGE_ID): AssistantMessage {
  return {
    id,
    sessionID: SESSION_ID,
    role: 'assistant',
    time: { created: 0 },
    parentID: 'user-1',
    modelID: 'model-1',
    providerID: 'provider-1',
    mode: 'default',
    path: { cwd: '/', root: '/' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
}

type Harness = ReturnType<typeof createHarness>;

function createHarness(options: { inActiveTree?: boolean; messages?: MessageEntry[] } = {}) {
  const messages: MessageEntry[] = options.messages ?? [{ info: assistantInfo(), parts: [] }];
  const scheduleActiveMessageSync = vi.fn();
  const syncTodosFromMessages = vi.fn();

  // Reflect writes back into the local message list so later events in the same
  // lifecycle observe the part the earlier event created, as they do in the app.
  upsertPart.mockImplementation((part: Part) => {
    const entry = messages.find((message) => message.info.id === part.messageID);
    if (!entry) return;
    const index = entry.parts.findIndex((existing) => existing.id === part.id);
    if (index === -1) entry.parts.push(part);
    else entry.parts[index] = part;
  });

  const { handleEvent, applyMissedToolEvents } = createProjectedSessionEventHandler({
    isSessionInActiveTree: () => options.inActiveTree !== false,
    getMessages: () => messages,
    findAssistantMessage: (sessionId, assistantMessageID) =>
      messages.find(
        (message) =>
          message.info.sessionID === sessionId &&
          (!assistantMessageID || message.info.id === assistantMessageID)
      ) ?? null,
    findPart: (messageID, partID) =>
      messages
        .find((message) => message.info.id === messageID)
        ?.parts.find((part) => part.id === partID) ?? null,
    scheduleActiveMessageSync,
    syncTodosFromMessages,
  });

  return {
    handle: handleEvent,
    applyMissedToolEvents,
    messages,
    scheduleActiveMessageSync,
    syncTodosFromMessages,
  };
}

function currentToolPart({ messages }: Harness) {
  const part = messages[0]?.parts.find((entry) => entry.id === CALL_ID);
  if (part?.type !== 'tool') throw new Error('expected a tool part');
  return part;
}

function emit(harness: Harness, event: string, props: EventProperties = {}) {
  return harness.handle(event, {
    sessionID: SESSION_ID,
    assistantMessageID: MESSAGE_ID,
    callID: CALL_ID,
    ...props,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('projected event routing', () => {
  it('keeps native tool state bounded through input, progress, and completion without losing edit identity', () => {
    const harness = createHarness();
    const projection = new StreamingToolContent();
    const input = {
      patchText: `*** Begin Patch\n*** Add File: src/new.ts\n+${'code'.repeat(10000)}\n*** End Patch`,
    };
    for (const [name, properties] of [
      ['input.started', { name: 'apply_patch' }],
      ['input.delta', { delta: JSON.stringify(input) }],
      ['input.ended', { text: JSON.stringify(input) }],
      ['called', { input }],
      ['progress', { content: [{ type: 'text', text: 'progress'.repeat(10000) }] }],
      [
        'success',
        {
          content: [
            { type: 'text', text: 'done'.repeat(10000) },
            { type: 'file', uri: `data:image/png;base64,${'IMAGE'.repeat(10000)}` },
          ],
        },
      ],
    ] as const) {
      // SAFETY: The fixtures supply a complete native tool lifecycle with stable routing.
      const source = {
        type: `session.next.tool.${name}`,
        properties: {
          sessionID: SESSION_ID,
          assistantMessageID: MESSAGE_ID,
          callID: CALL_ID,
          ...properties,
        },
      } as ServerEvent;
      const projected = projection.project(source);
      expect(harness.handle(projected.type, projected.properties!)).toBe(true);
      expect(JSON.stringify(harness.messages).length).toBeLessThan(5000);
    }
    const part = currentToolPart(harness);
    expect(part.state.status).toBe('completed');
    expect(part.deferred).toBe(`/session/${SESSION_ID}/message/${MESSAGE_ID}/part/${CALL_ID}`);
    expect(getToolFileChanges(part.tool, part.state)).toMatchObject([
      { kind: 'added', path: 'src/new.ts', additions: 1 },
    ]);
    expect(JSON.stringify(part)).not.toContain('IMAGE');
  });
  it('ignores events without a session id or outside the active tree', () => {
    const harness = createHarness();
    expect(harness.handle('session.next.tool.called', { callID: CALL_ID })).toBe(false);

    const inactive = createHarness({ inActiveTree: false });
    expect(emit(inactive, 'session.next.tool.called')).toBe(false);
    expect(upsertPart).not.toHaveBeenCalled();
  });

  it('ignores event families it does not project', () => {
    const harness = createHarness();
    expect(emit(harness, 'session.next.step.ended')).toBe(false);
    expect(emit(harness, 'message.part.updated')).toBe(false);
  });

  it('ignores unknown events inside the projected tool family', () => {
    const harness = createHarness();
    expect(emit(harness, 'session.next.tool.unknown')).toBe(false);
    expect(upsertPart).not.toHaveBeenCalled();
  });
});

describe('projected text events', () => {
  it('preserves validated server-observed generation boundaries on text end', () => {
    const harness = createHarness();
    emit(harness, 'session.next.text.ended', {
      textID: 'text-1',
      text: 'Hello',
      time: { start: 2000, end: 4000 },
    });
    expect(harness.messages[0]?.parts[0]).toMatchObject({ time: { start: 2000, end: 4000 } });
  });

  it.each([
    undefined,
    { start: 2000 },
    { start: 4000, end: 2000 },
    { start: Number.NaN, end: 4000 },
  ])('does not synthesize missing or invalid generation timing %#', (time) => {
    const harness = createHarness();
    emit(harness, 'session.next.text.ended', {
      textID: 'text-1',
      text: 'Hello',
      timestamp: 4000,
      time,
    });
    const part = harness.messages[0]?.parts[0];
    expect(part?.type === 'text' ? part.time : undefined).toBeUndefined();
  });
  it('creates the text part on first delta and applies the delta to it', () => {
    const harness = createHarness();

    expect(emit(harness, 'session.next.text.delta', { textID: 'text-1', delta: 'Hel' })).toBe(true);

    expect(upsertPart).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'text-1', type: 'text', text: '', messageID: MESSAGE_ID })
    );
    expect(applyMessagePartDelta).toHaveBeenCalledWith(
      MESSAGE_ID,
      'text-1',
      'Hel',
      SESSION_ID,
      'text'
    );
  });

  it('falls back to the text field when a delta event omits delta', () => {
    const harness = createHarness();
    emit(harness, 'session.next.text.delta', { textID: 'text-1', text: 'whole chunk' });

    expect(applyMessagePartDelta).toHaveBeenCalledWith(
      MESSAGE_ID,
      'text-1',
      'whole chunk',
      SESSION_ID,
      'text'
    );
  });

  it('does not re-create the text part once it exists', () => {
    const harness = createHarness();
    emit(harness, 'session.next.text.delta', { textID: 'text-1', delta: 'a' });
    upsertPart.mockClear();

    emit(harness, 'session.next.text.delta', { textID: 'text-1', delta: 'b' });
    expect(upsertPart).not.toHaveBeenCalled();
  });

  it('writes the authoritative text on text.ended', () => {
    const harness = createHarness();
    emit(harness, 'session.next.text.delta', { textID: 'text-1', delta: 'partial' });
    upsertPart.mockClear();

    expect(emit(harness, 'session.next.text.ended', { textID: 'text-1', text: 'final text' })).toBe(
      true
    );
    expect(upsertPart).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'text-1', type: 'text', text: 'final text' })
    );
  });

  it('clears the part text when text.ended carries no text', () => {
    const harness = createHarness();
    emit(harness, 'session.next.text.ended', { textID: 'text-1' });

    expect(upsertPart).toHaveBeenCalledWith(expect.objectContaining({ id: 'text-1', text: '' }));
  });

  it('requires a textID', () => {
    const harness = createHarness();
    expect(emit(harness, 'session.next.text.delta', { delta: 'orphan' })).toBe(false);
    expect(upsertPart).not.toHaveBeenCalled();
  });

  it('schedules a resync instead of projecting when the assistant message is not loaded', () => {
    const harness = createHarness({ messages: [] });

    expect(emit(harness, 'session.next.text.delta', { textID: 'text-1', delta: 'a' })).toBe(false);
    expect(emit(harness, 'session.next.text.ended', { textID: 'text-1', text: 'a' })).toBe(false);
    expect(harness.scheduleActiveMessageSync).toHaveBeenCalledWith(SESSION_ID);
    expect(upsertPart).not.toHaveBeenCalled();
  });

  it('waits for the named v2 assistant instead of putting its answer on the previous step', () => {
    const harness = createHarness();

    expect(
      emit(harness, 'session.next.text.delta', {
        assistantMessageID: 'v2-assistant-1',
        textID: 'text-1',
        delta: 'hello',
      })
    ).toBe(false);
    expect(upsertPart).not.toHaveBeenCalled();
    expect(applyMessagePartDelta).not.toHaveBeenCalled();
    expect(harness.scheduleActiveMessageSync).toHaveBeenCalledWith(SESSION_ID);

    harness.messages.push({ info: assistantInfo('v2-assistant-1'), parts: [] });
    emit(harness, 'session.next.text.ended', {
      assistantMessageID: 'v2-assistant-1',
      textID: 'text-1',
      text: 'hello',
    });
    expect(harness.messages[0]?.parts).toEqual([]);
    expect(harness.messages[1]?.parts).toEqual([
      expect.objectContaining({ id: 'text-1', messageID: 'v2-assistant-1', text: 'hello' }),
    ]);
  });
});

describe('projected tool input lifecycle', () => {
  it('creates a pending tool part on input.started', () => {
    const harness = createHarness();

    expect(emit(harness, 'session.next.tool.input.started', { name: 'bash' })).toBe(true);
    expect(currentToolPart(harness)).toMatchObject({
      tool: 'bash',
      state: { status: 'pending', input: {}, raw: '' },
    });
  });

  it('accumulates raw input across successive input deltas', () => {
    const harness = createHarness();
    emit(harness, 'session.next.tool.input.started', { name: 'bash' });
    emit(harness, 'session.next.tool.input.delta', { delta: '{"comm' });
    emit(harness, 'session.next.tool.input.delta', { delta: 'and":"ls"}' });

    expect(currentToolPart(harness).state).toMatchObject({
      status: 'pending',
      input: { command: 'ls' },
      raw: '{"command":"ls"}',
    });
  });

  it('does not parse or publish incomplete input fragments', () => {
    const parse = vi.spyOn(JSON, 'parse');
    const harness = createHarness();
    try {
      emit(harness, 'session.next.tool.input.started', { name: 'write' });
      upsertPart.mockClear();

      emit(harness, 'session.next.tool.input.delta', { delta: '{"content":"' });
      for (let index = 0; index < 2_000; index += 1) {
        emit(harness, 'session.next.tool.input.delta', { delta: 'x}' });
      }

      expect(parse).not.toHaveBeenCalled();
      expect(upsertPart).not.toHaveBeenCalled();

      emit(harness, 'session.next.tool.input.delta', { delta: '"}' });

      expect(parse).toHaveBeenCalledOnce();
      expect(upsertPart).toHaveBeenCalledOnce();
      expect(currentToolPart(harness).state).toMatchObject({
        status: 'pending',
        input: { content: 'x}'.repeat(2_000) },
      });
    } finally {
      parse.mockRestore();
    }
  });

  it('rebases accumulated input when an authoritative pending part replaces its raw value', () => {
    const harness = createHarness();
    emit(harness, 'session.next.tool.input.started', { name: 'bash' });
    emit(harness, 'session.next.tool.input.delta', { delta: '{"stale"' });

    const part = currentToolPart(harness);
    const message = harness.messages[0];
    if (!message) throw new Error('expected an assistant message');
    const index = message.parts.indexOf(part);
    message.parts[index] = {
      ...part,
      state: { status: 'pending', input: {}, raw: '{"command":"ls"' },
    };

    emit(harness, 'session.next.tool.input.delta', { delta: '}' });

    expect(currentToolPart(harness).state).toMatchObject({
      status: 'pending',
      input: { command: 'ls' },
      raw: '{"command":"ls"}',
    });
  });

  it('clears accumulated input when a terminal event arrives outside the active tree', () => {
    const options = { inActiveTree: true };
    const harness = createHarness(options);
    emit(harness, 'session.next.tool.input.started', { name: 'bash' });
    emit(harness, 'session.next.tool.input.delta', { delta: '{"stale":' });

    options.inActiveTree = false;
    expect(emit(harness, 'session.next.tool.failed')).toBe(false);
    options.inActiveTree = true;
    emit(harness, 'session.next.tool.input.delta', { delta: '{"fresh":true}' });

    expect(currentToolPart(harness).state).toMatchObject({
      status: 'pending',
      input: { fresh: true },
      raw: '{"fresh":true}',
    });
  });

  it('clears accumulated input when a terminal event arrives after the message unloads', () => {
    const harness = createHarness();
    emit(harness, 'session.next.tool.input.started', { name: 'bash' });
    emit(harness, 'session.next.tool.input.delta', { delta: '{"stale":' });
    const message = harness.messages[0];
    if (!message) throw new Error('expected an assistant message');

    harness.messages.length = 0;
    expect(emit(harness, 'session.next.tool.failed')).toBe(false);
    harness.messages.push(message);
    emit(harness, 'session.next.tool.input.delta', { delta: '{"fresh":true}' });

    expect(currentToolPart(harness).state).toMatchObject({
      status: 'pending',
      input: { fresh: true },
      raw: '{"fresh":true}',
    });
  });

  it('bounds pending input accumulators', () => {
    const harness = createHarness();
    for (let index = 0; index <= 256; index += 1) {
      const callID = `call-${index}`;
      emit(harness, 'session.next.tool.input.started', { callID, name: 'bash' });
      emit(harness, 'session.next.tool.input.delta', { callID, delta: '{"value":' });
    }

    emit(harness, 'session.next.tool.input.delta', { callID: 'call-0', delta: 'true}' });

    const first = harness.messages[0]?.parts.find((part) => part.id === 'call-0');
    expect(first?.type === 'tool' ? first.state : null).toMatchObject({
      status: 'pending',
      input: {},
      raw: '',
    });
  });

  it('suspends oversized pending input until an authoritative event arrives', () => {
    const harness = createHarness();
    emit(harness, 'session.next.tool.input.started', { name: 'write' });
    upsertPart.mockClear();

    emit(harness, 'session.next.tool.input.delta', {
      delta: `{"content":"${'x'.repeat(1024 * 1024)}`,
    });
    emit(harness, 'session.next.tool.input.delta', { delta: '"}' });

    expect(upsertPart).not.toHaveBeenCalled();

    emit(harness, 'session.next.tool.input.ended', {
      name: 'write',
      input: '{"content":"done"}',
    });
    expect(currentToolPart(harness).state).toMatchObject({
      status: 'pending',
      input: { content: 'done' },
      raw: '{"content":"done"}',
    });
  });

  it('exposes a completed apply_patch input before input.ended', () => {
    const harness = createHarness();
    emit(harness, 'session.next.tool.input.started', { name: 'apply_patch' });
    emit(harness, 'session.next.tool.input.delta', {
      delta: JSON.stringify({
        patchText:
          '*** Begin Patch\n*** Add File: src/new.ts\n+export const value = true;\n*** End Patch',
      }),
    });

    const part = currentToolPart(harness);
    expect(part.state).toMatchObject({
      status: 'pending',
      input: {
        patchText:
          '*** Begin Patch\n*** Add File: src/new.ts\n+export const value = true;\n*** End Patch',
      },
    });
    expect(getToolFileChanges(part.tool, part.state)).toMatchObject([
      { kind: 'added', path: 'src/new.ts' },
    ]);
  });

  it('drops an input delta that arrives before input.started', () => {
    const harness = createHarness();

    expect(emit(harness, 'session.next.tool.input.delta', { delta: '{"a":1}' })).toBe(true);
    expect(upsertPart).not.toHaveBeenCalled();
  });

  it('drops an input delta once the tool is past pending', () => {
    const harness = createHarness();
    emit(harness, 'session.next.tool.called', { name: 'bash', input: { command: 'ls' } });
    upsertPart.mockClear();

    expect(emit(harness, 'session.next.tool.input.delta', { delta: 'late' })).toBe(true);
    expect(upsertPart).not.toHaveBeenCalled();
  });

  it('parses the accumulated input on input.ended', () => {
    const harness = createHarness();
    emit(harness, 'session.next.tool.input.started', { name: 'bash' });
    emit(harness, 'session.next.tool.input.ended', { name: 'bash', input: '{"command":"ls -la"}' });

    expect(currentToolPart(harness).state).toMatchObject({
      status: 'pending',
      input: { command: 'ls -la' },
      raw: '{"command":"ls -la"}',
    });
  });

  it('keeps an empty input when input.ended carries malformed JSON', () => {
    const harness = createHarness();
    emit(harness, 'session.next.tool.input.started', { name: 'bash' });
    emit(harness, 'session.next.tool.input.ended', { name: 'bash', input: '{"command":' });

    expect(currentToolPart(harness).state).toMatchObject({
      status: 'pending',
      input: {},
      raw: '{"command":',
    });
  });

  it('carries the tool name forward from the existing part when an event omits it', () => {
    const harness = createHarness();
    emit(harness, 'session.next.tool.input.started', { name: 'bash' });
    emit(harness, 'session.next.tool.input.ended', { input: '{}' });

    expect(currentToolPart(harness).tool).toBe('bash');
  });

  it('requires a call id', () => {
    const harness = createHarness();
    expect(harness.handle('session.next.tool.called', { sessionID: SESSION_ID })).toBe(false);
    expect(
      harness.handle('session.next.tool.called', { sessionID: SESSION_ID, callID: CALL_ID })
    ).toBe(true);
    expect(
      harness.handle('session.next.tool.called', {
        sessionID: SESSION_ID,
        assistantMessageID: MESSAGE_ID,
      })
    ).toBe(false);
    expect(currentToolPart(harness).messageID).toBe(MESSAGE_ID);
  });

  it('does not attach a named tool to the previous assistant while its owner loads', () => {
    const harness = createHarness();

    expect(
      emit(harness, 'session.next.tool.input.started', {
        assistantMessageID: 'v2-assistant-1',
        name: 'apply_patch',
      })
    ).toBe(false);
    expect(upsertPart).not.toHaveBeenCalled();
    expect(harness.messages[0]?.parts).toEqual([]);
    expect(harness.scheduleActiveMessageSync).toHaveBeenCalledWith(SESSION_ID);
  });

  it('uses the latest assistant for legacy events without an explicit owner', () => {
    const harness = createHarness();

    expect(
      emit(harness, 'session.next.tool.input.started', {
        assistantMessageID: undefined,
        name: 'bash',
      })
    ).toBe(true);
    expect(currentToolPart(harness).messageID).toBe(MESSAGE_ID);
  });

  it('schedules a resync when the owning assistant message is not loaded', () => {
    const harness = createHarness({ messages: [] });

    expect(emit(harness, 'session.next.tool.called', { name: 'bash' })).toBe(false);
    expect(harness.scheduleActiveMessageSync).toHaveBeenCalledWith(SESSION_ID);
    expect(upsertPart).not.toHaveBeenCalled();
  });
});

describe('projected tool execution', () => {
  it('moves the tool to running with a start time on tool.called', () => {
    const harness = createHarness();
    emit(harness, 'session.next.tool.called', {
      name: 'bash',
      input: { command: 'ls' },
      provider: { vendor: 'local' },
      timestamp: 1000,
    });

    expect(currentToolPart(harness).state).toMatchObject({
      status: 'running',
      input: { command: 'ls' },
      title: 'bash',
      metadata: { vendor: 'local' },
      time: { start: 1000 },
    });
  });

  it('parses JSON text tool input', () => {
    const harness = createHarness();
    emit(harness, 'session.next.tool.called', {
      name: 'apply_patch',
      input: JSON.stringify({
        patchText: '*** Begin Patch\n*** Add File: src/new.ts\n+content\n*** End Patch',
      }),
    });

    expect(currentToolPart(harness).state).toMatchObject({
      status: 'running',
      input: {
        patchText: '*** Begin Patch\n*** Add File: src/new.ts\n+content\n*** End Patch',
      },
    });
  });

  it('preserves parsed pending input when tool.called omits usable input', () => {
    const harness = createHarness();
    emit(harness, 'session.next.tool.input.ended', {
      name: 'write',
      input: '{"filePath":"src/new.ts","content":"value"}',
    });
    emit(harness, 'session.next.tool.called', { name: 'write', input: '' });

    expect(currentToolPart(harness).state).toMatchObject({
      status: 'running',
      input: { filePath: 'src/new.ts', content: 'value' },
    });
  });

  it('merges progress metadata into a running tool', () => {
    const harness = createHarness();
    emit(harness, 'session.next.tool.called', { name: 'bash', timestamp: 1000 });
    emit(harness, 'session.next.tool.progress', {
      progress: 'working',
      structured: { pct: 40 },
      content: [{ type: 'text', text: 'working' }],
    });

    expect(currentToolPart(harness).state).toMatchObject({
      status: 'running',
      time: { start: 1000 },
      metadata: {
        pct: 40,
        structured: { pct: 40 },
        content: [{ type: 'text', text: 'working' }],
        progress: 'working',
      },
    });
  });

  it('shows a reported title while a tool runs and after it completes', () => {
    const harness = createHarness();
    const title = () => {
      const { state } = currentToolPart(harness);
      return 'title' in state ? state.title : undefined;
    };
    emit(harness, 'session.next.tool.called', { name: 'bash', input: { command: 'npm test' } });
    emit(harness, 'session.next.tool.progress', { structured: { output: '' } });
    expect(title()).toBe('bash');

    emit(harness, 'session.next.tool.progress', { title: 'Run unit tests' });
    emit(harness, 'session.next.tool.progress', { structured: { output: 'ok' } });
    expect(currentToolPart(harness).state).toMatchObject({
      status: 'running',
      title: 'Run unit tests',
      input: { command: 'npm test' },
    });

    emit(harness, 'session.next.tool.success', { name: 'bash', title: 'Run unit tests' });
    expect(title()).toBe('Run unit tests');
  });

  it('replaces structured progress snapshots while preserving provider metadata', () => {
    const harness = createHarness();
    emit(harness, 'session.next.tool.called', {
      name: 'bash',
      provider: { vendor: 'local' },
      timestamp: 1000,
    });
    emit(harness, 'session.next.tool.progress', {
      progress: 'working',
      structured: { files: [{ relativePath: 'src/a.ts' }] },
      content: [{ type: 'text', text: 'working' }],
    });
    emit(harness, 'session.next.tool.progress', { structured: { percent: 50 } });

    const state = currentToolPart(harness).state;
    expect(state.status).toBe('running');
    if (state.status !== 'running') throw new Error('expected a running tool');
    expect(state.metadata).toEqual({
      vendor: 'local',
      percent: 50,
      structured: { percent: 50 },
      content: undefined,
      progress: undefined,
    });
  });

  it('exposes structured file progress as running file metadata', () => {
    const harness = createHarness();
    emit(harness, 'session.next.tool.called', { name: 'write', timestamp: 1000 });
    emit(harness, 'session.next.tool.progress', {
      structured: {
        files: [{ type: 'create', relativePath: 'src/new.ts' }],
      },
    });

    const part = currentToolPart(harness);
    expect(part.state).toMatchObject({
      status: 'running',
      metadata: {
        files: [{ type: 'create', relativePath: 'src/new.ts' }],
      },
    });
    expect(getToolFileChanges(part.tool, part.state)).toMatchObject([
      { kind: 'added', path: 'src/new.ts' },
    ]);
  });

  it('ignores progress for a tool that is not running', () => {
    const harness = createHarness();
    emit(harness, 'session.next.tool.input.started', { name: 'bash' });
    upsertPart.mockClear();

    expect(emit(harness, 'session.next.tool.progress', { structured: { pct: 40 } })).toBe(true);
    expect(upsertPart).not.toHaveBeenCalled();
  });

  it('completes the tool while preserving the original input and start time', () => {
    const harness = createHarness();
    emit(harness, 'session.next.tool.called', {
      name: 'bash',
      input: { command: 'ls' },
      timestamp: 1000,
    });
    emit(harness, 'session.next.tool.success', {
      name: 'bash',
      content: [{ type: 'text', text: 'file-a\nfile-b' }],
      result: 'ok',
      timestamp: 1500,
    });

    expect(currentToolPart(harness).state).toMatchObject({
      status: 'completed',
      input: { command: 'ls' },
      output: 'file-a\nfile-b',
      title: 'bash',
      metadata: { result: 'ok' },
      time: { start: 1000, end: 1500 },
    });
    expect(harness.syncTodosFromMessages).toHaveBeenCalledTimes(1);
  });

  it('serializes structured output when success carries no content text', () => {
    const harness = createHarness();
    emit(harness, 'session.next.tool.called', { name: 'read', timestamp: 1000 });
    emit(harness, 'session.next.tool.success', {
      name: 'read',
      structured: { lines: 12 },
      timestamp: 1200,
    });

    expect(currentToolPart(harness).state).toMatchObject({
      status: 'completed',
      output: JSON.stringify({ lines: 12 }, null, 2),
      metadata: { lines: 12 },
    });
  });

  it('keeps the input and start of a tool that ends before the store shows its call', () => {
    const harness = createHarness();
    const input = { filePath: 'src/main.ts' };
    // The store commits after a whole batch of events.
    const writes: Part[] = [];
    upsertPart.mockImplementation((part: Part) => writes.push(part));

    emit(harness, 'session.next.tool.called', { name: 'read', input, timestamp: 100 });
    emit(harness, 'session.next.tool.success', { timestamp: 104 });

    expect(writes.at(-1)).toMatchObject({
      tool: 'read',
      state: { status: 'completed', input, time: { start: 100, end: 104 } },
    });
  });

  it('records a zero-length window when success arrives without a prior tool part', () => {
    const harness = createHarness();
    emit(harness, 'session.next.tool.success', {
      name: 'bash',
      content: [{ type: 'text', text: 'done' }],
      timestamp: 1500,
    });

    expect(currentToolPart(harness).state).toMatchObject({
      status: 'completed',
      input: {},
      time: { start: 1500, end: 1500 },
    });
  });

  it('fails the tool while preserving the original input and start time', () => {
    const harness = createHarness();
    emit(harness, 'session.next.tool.called', {
      name: 'bash',
      input: { command: 'ls' },
      timestamp: 1000,
    });
    emit(harness, 'session.next.tool.failed', {
      name: 'bash',
      error: { message: 'permission denied' },
      timestamp: 1800,
    });

    expect(currentToolPart(harness).state).toMatchObject({
      status: 'error',
      input: { command: 'ls' },
      error: 'permission denied',
      time: { start: 1000, end: 1800 },
    });
    expect(harness.syncTodosFromMessages).toHaveBeenCalledTimes(1);
  });

  it('keeps the child session and prompt identity from a failure event', () => {
    const harness = createHarness();
    emit(harness, 'session.next.tool.called', { name: 'task', timestamp: 1000 });
    emit(harness, 'session.next.tool.failed', {
      name: 'task',
      structured: { sessionID: 'ses_child', status: 'running', childPromptID: 'msg_prompt' },
      error: { message: 'cancelled' },
      timestamp: 1800,
    });

    expect(currentToolPart(harness).state).toMatchObject({
      status: 'error',
      metadata: { sessionID: 'ses_child', status: 'running', childPromptID: 'msg_prompt' },
    });
  });

  it('uses a generic message when a failure carries no usable error', () => {
    const harness = createHarness();
    emit(harness, 'session.next.tool.called', { name: 'bash', timestamp: 1000 });
    emit(harness, 'session.next.tool.failed', { name: 'bash', timestamp: 1800 });

    expect(currentToolPart(harness).state).toMatchObject({
      status: 'error',
      error: 'Tool execution failed',
    });
  });
});

describe('tool events of a step that has not loaded', () => {
  const input = { command: 'npm test' };
  const missTool = () => {
    const harness = createHarness({ messages: [] });
    emit(harness, 'session.next.tool.called', { name: 'bash', input, timestamp: 100 });
    emit(harness, 'session.next.tool.success', {
      content: [{ type: 'text', text: 'event' }],
      timestamp: 250,
    });
    return harness;
  };
  const loadStep = (harness: Harness, state?: Extract<Part, { type: 'tool' }>['state']) => {
    harness.messages.push({
      info: assistantInfo(),
      parts: state
        ? [
            {
              id: CALL_ID,
              callID: CALL_ID,
              sessionID: SESSION_ID,
              messageID: MESSAGE_ID,
              type: 'tool',
              tool: 'bash',
              state,
            },
          ]
        : [],
    });
  };

  it('waits for the load that brings the step', () => {
    const harness = missTool();

    harness.messages.push({ info: assistantInfo('assistant-0'), parts: [] });
    expect(harness.applyMissedToolEvents(SESSION_ID)).toBe(false);
    expect(upsertPart).not.toHaveBeenCalled();

    harness.messages.length = 0;
    loadStep(harness, { status: 'running', input, time: { start: 100 } });
    expect(harness.applyMissedToolEvents('another-session')).toBe(false);
    expect(harness.applyMissedToolEvents(SESSION_ID)).toBe(true);
    expect(currentToolPart(harness).state).toMatchObject({
      status: 'completed',
      input,
      output: 'event',
      time: { start: 100, end: 250 },
    });
    expect(harness.syncTodosFromMessages).toHaveBeenCalledOnce();
    expect(harness.applyMissedToolEvents(SESSION_ID)).toBe(false);
  });

  it('keeps a loaded history that is newer than the events', () => {
    const harness = missTool();
    loadStep(harness, {
      status: 'completed',
      input,
      output: 'history',
      title: 'bash',
      metadata: {},
      time: { start: 100, end: 250 },
    });

    expect(harness.applyMissedToolEvents(SESSION_ID)).toBe(false);
    expect(upsertPart).not.toHaveBeenCalled();
  });

  it('does not restart a tool that the loaded history already shows running', () => {
    const harness = createHarness({ messages: [] });
    emit(harness, 'session.next.tool.called', { name: 'bash', input, timestamp: 100 });
    loadStep(harness, {
      status: 'running',
      input,
      metadata: { progress: 'half' },
      time: { start: 100 },
    });

    expect(harness.applyMissedToolEvents(SESSION_ID)).toBe(false);
    expect(upsertPart).not.toHaveBeenCalled();
  });

  it('forgets a missed event once a newer one reaches the loaded step', () => {
    const harness = createHarness({ messages: [] });
    emit(harness, 'session.next.tool.called', { name: 'bash', input, timestamp: 100 });
    loadStep(harness);
    emit(harness, 'session.next.tool.success', { timestamp: 250 });
    upsertPart.mockClear();

    expect(harness.applyMissedToolEvents(SESSION_ID)).toBe(false);
    expect(upsertPart).not.toHaveBeenCalled();
    expect(currentToolPart(harness).state).toMatchObject({
      status: 'completed',
      input,
      time: { start: 100, end: 250 },
    });
  });
});
