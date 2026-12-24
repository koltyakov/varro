import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DraftScope, DroppedFile } from '../../../shared/protocol';
import type { MessageEntry } from '../../types';

type SavedState = ReturnType<NonNullable<Window['__vscodeWebviewState']>['getState']>;
type Outcome = 'confirmed' | 'unconfirmed' | 'undelivered' | 'pending';
type App = Awaited<ReturnType<typeof launch>>;

// SAFETY: Tests own the optional host bootstrap state and clear it after each case.
const hostWindow = window as typeof window & {
  __initialWebviewState?: object;
};

const CHAT = 'chat';
const FILE: DroppedFile = {
  path: '/repo/a.ts',
  relativePath: 'a.ts',
  type: 'file',
  lineRanges: [{ startLine: 2, endLine: 4 }],
};

/** What the view keeps between launches. */
let saved: SavedState;
/** What OpenCode has, and the requests it was sent. */
let history: MessageEntry[];
let requests: { sessionId: string; messageId: string; text: string }[];
let outcomes: Outcome[];
let app: App | undefined;

function promptEntry(sessionID: string, id: string, text: string): MessageEntry {
  return {
    info: {
      id,
      sessionID,
      role: 'user',
      time: { created: 1 },
      agent: 'build',
      model: { providerID: 'openai', modelID: 'gpt-4o' },
    },
    parts: [{ id: `${id}-text`, sessionID, messageID: id, type: 'text', text }],
  };
}

/** Starts the app with nothing in memory, as after it was closed. */
async function launch(sessionId: string | null = CHAT, draftScope: DraftScope = 'shared') {
  vi.resetModules();
  hostWindow.__initialWebviewState = {
    draftScope,
    webviewContext: {
      surface: 'sidebar',
      viewId: 'sidebar',
      initialRoute: { type: 'new-session' },
    },
    editorContext: { workspacePath: '/repo', activeFile: null, selection: null, diagnostics: [] },
  };
  const [{ flush }, { storePath }, { render }, state, { client }, openCode, { ChatInput }, send] =
    await Promise.all([
      import('solid-js'),
      import('@solidjs/signals'),
      import('@solidjs/web'),
      import('../../lib/state'),
      import('../../lib/client'),
      import('../../hooks/useOpenCode'),
      import('../ChatInput'),
      import('../../hooks/session/session-send'),
    ]);
  const { stopPrompts } = await import('../../lib/prompt-admission');
  const edits = await import('../../lib/message-edit-state');

  const operations = new send.SessionSendOperations({
    createSession: async () => {
      state.defaultAppState.activateCreatedSession('created');
      flush();
      return 'created';
    },
    clearPendingAbort: vi.fn(),
    resetTodoSync: vi.fn(),
    syncSessionMcps: async () => {},
    sendAsync: async (session, body) => {
      const outcome = outcomes.shift() ?? 'confirmed';
      const messageId = body.messageID!;
      const text = body.parts.find((part) => part.type === 'text')?.text ?? '';
      requests.push({ sessionId: session, messageId, text });
      // OpenCode keeps the first prompt it receives under an ID.
      if (outcome !== 'undelivered' && !history.some((entry) => entry.info.id === messageId)) {
        history.push(promptEntry(session, messageId, text));
      }
      if (outcome === 'pending') await new Promise(() => {});
      if (outcome !== 'confirmed') throw new Error('Connection interrupted');
    },
    syncSession: async () => {},
    syncSessionMessages: async () => {},
    recheckSessionStatus: async () => {},
    setSessionStatusEntry: () => {},
    getMessageCount: () => 1,
    continueInterruptedSession: async () => {},
  });
  vi.spyOn(openCode, 'sendMessage').mockImplementation(operations.sendMessage);
  const lookup = vi
    .spyOn(client.session, 'messages')
    .mockImplementation(async (id) => history.filter((entry) => entry.info.sessionID === id));

  state.setConnectionInitialized(true);
  state.setState(storePath('activeSessionId', sessionId));
  flush();
  const container = document.createElement('div');
  document.body.append(container);
  const dispose = render(() => ChatInput(), container);
  flush();

  const started = {
    lookup,
    state,
    text: () => state.inputText(),
    files: () => state.state.droppedFiles.map((file) => file.path),
    type(text: string) {
      state.setInputText(text);
      flush();
    },
    attach(file: DroppedFile) {
      state.addContextFile(file);
      flush();
    },
    attachImage(id: string) {
      const url = 'data:image/png;base64,AA==';
      // The host copies images to a new folder whenever it starts.
      const path = `/tmp/${crypto.randomUUID()}/image.png`;
      const contextFile = { path, relativePath: path, type: 'file' as const };
      const image = { id, url, mime: 'image/png', filename: 'image.png', size: 1, contextFile };
      state.addClipboardImage(image);
      flush();
    },
    open(id: string) {
      state.setState(storePath('activeSessionId', id));
      flush();
    },
    async edit(messageId: string, text: string) {
      edits.startEditingMessage(messageId, CHAT, text);
      flush();
      await Promise.resolve();
      flush();
    },
    stop: () => stopPrompts([CHAT], async () => {}),
    send() {
      const button = container.querySelector<HTMLButtonElement>('[aria-label="Send (Enter)"]');
      expect(button?.disabled).toBe(false);
      button?.click();
      flush();
    },
    /** The send failed, and the draft is back in the composer. */
    async failed(text: string) {
      await vi.waitFor(() => {
        flush();
        expect(state.error()).toContain('Connection interrupted');
        expect(state.inputText()).toBe(text);
      });
    },
    async done() {
      await vi.waitFor(() => {
        flush();
        expect(state.inputText()).toBe('');
        expect(state.error()).toBeNull();
        expect(unconfirmed()).toEqual([]);
      });
    },
    close() {
      dispose();
      container.remove();
      vi.restoreAllMocks();
    },
  };
  app = started;
  return started;
}

const unconfirmed = () =>
  Object.entries(saved).flatMap(([key, value]) =>
    key.startsWith('varro.unconfirmedSend:') ? [value] : []
  );

async function relaunch(...args: Parameters<typeof launch>) {
  app?.close();
  return launch(...args);
}

/** Sends a draft whose confirmation gets lost, and closes the app once it is back in the composer. */
async function sendAndClose(text: string, outcome: Outcome = 'unconfirmed') {
  outcomes = [outcome];
  const first = await launch();
  first.type(text);
  first.send();
  await first.failed(text);
  first.close();
}

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  saved = {};
  history = [];
  requests = [];
  outcomes = [];
  hostWindow.__vscodeWebviewState = {
    getState: () => saved,
    setState: (next) => {
      saved = structuredClone(next);
    },
  };
});

afterEach(() => {
  app?.close();
  app = undefined;
  delete hostWindow.__initialWebviewState;
  delete hostWindow.__vscodeWebviewState;
  vi.unstubAllGlobals();
});

describe('sending a restored draft after a restart', () => {
  it.each(['shared', 'perSession'] as const)(
    'does not repeat a received prompt with %s drafts',
    async (scope) => {
      outcomes = ['unconfirmed'];
      const first = await launch(CHAT, scope);
      first.type('Only once');
      first.send();
      await first.failed('Only once');

      const second = await relaunch(CHAT, scope);
      expect(second.text()).toBe('Only once');
      second.send();

      await second.done();
      expect(second.lookup).toHaveBeenCalledOnce();
      expect(requests).toHaveLength(1);
    }
  );

  it('sends a prompt that did not arrive under its original message ID', async () => {
    await sendAndClose('Only once', 'undelivered');

    const second = await launch();
    second.send();

    await second.done();
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
  });

  it('keeps the draft and its message ID while the chat cannot be checked', async () => {
    await sendAndClose('Only once');

    const second = await launch();
    second.lookup.mockRejectedValueOnce(new Error('Connection interrupted: still offline'));
    second.send();
    await second.failed('Only once');
    expect(unconfirmed()).toEqual([expect.objectContaining({ messageId: requests[0]?.messageId })]);

    const third = await relaunch();
    third.send();

    await third.done();
    expect(requests).toHaveLength(1);
  });

  it('saves the message ID before the request leaves', async () => {
    outcomes = ['pending'];
    const first = await launch();
    first.type('Only once');
    const draft = { ...saved };
    first.send();
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(first.text()).toBe('');
    expect(unconfirmed()).toEqual([
      expect.objectContaining({ sessionId: CHAT, messageId: requests[0]?.messageId }),
    ]);

    // A host can return the draft of an interrupted send, as Varro Remote does.
    saved = { ...saved, ...draft };
    const second = await relaunch();
    second.send();

    await second.done();
    expect(requests).toHaveLength(1);
  });

  it('recognizes the first prompt of a new chat', async () => {
    outcomes = ['unconfirmed'];
    const first = await launch(null);
    first.type('Start here');
    first.send();
    await first.failed('Start here');

    const second = await relaunch('created');
    second.send();

    await second.done();
    expect(requests).toHaveLength(1);
  });

  it('recognizes a draft by its files', async () => {
    outcomes = ['unconfirmed'];
    const first = await launch();
    first.attach(FILE);
    first.type('Explain this');
    first.send();
    await first.failed('Explain this');
    expect(first.files()).toEqual([FILE.path]);

    const second = await relaunch();
    expect(second.files()).toEqual([FILE.path]);
    second.send();

    await second.done();
    expect(second.files()).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  it.each(['returned', 'did not return'] as const)(
    'recognizes a draft whose image %s',
    async (image) => {
      outcomes = ['unconfirmed'];
      const first = await launch();
      first.attachImage('image');
      first.type('Describe this');
      first.send();
      await first.failed('Describe this');

      const second = await relaunch();
      if (image === 'returned') second.attachImage('image');
      second.send();

      await second.done();
      expect(requests).toHaveLength(1);
    }
  );

  it('recognizes an edited message, though the edit itself is not restored', async () => {
    history = [promptEntry(CHAT, 'original', 'Before')];
    const first = await launch();
    first.type('After');
    await first.edit('original', 'After');
    outcomes = ['unconfirmed'];
    first.send();
    await first.failed('After');

    const second = await relaunch();
    expect(second.text()).toBe('After');
    second.send();

    await second.done();
    expect(requests).toHaveLength(1);
  });

  it.each([
    'edited',
    'cleared and typed again',
    'given another file',
    'given another image',
    'sent in another chat',
    'stopped',
  ] as const)('sends a new prompt when the restored draft was %s', async (change) => {
    await sendAndClose('Continue');

    const second = await launch();
    let text = 'Continue';
    if (change === 'edited') second.type((text = 'Continue with tests'));
    if (change === 'cleared and typed again') {
      second.type('');
      second.type(text);
    }
    if (change === 'given another file') second.attach(FILE);
    if (change === 'given another image') second.attachImage('other');
    if (change === 'sent in another chat') second.open('other');
    if (change === 'stopped') await second.stop();
    second.send();

    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]?.text).toContain(text);
    expect(requests[1]?.messageId).not.toBe(requests[0]?.messageId);
    expect(second.lookup).not.toHaveBeenCalled();
  });

  it.each(['shared', 'perSession'] as const)(
    'sends the same text as a new prompt when no draft was restored with %s drafts',
    async (scope) => {
      outcomes = ['pending'];
      const first = await launch(CHAT, scope);
      first.type('Continue');
      first.send();
      // The app closes before the confirmation can clear the message ID.
      await vi.waitFor(() => expect(unconfirmed()).toHaveLength(1));

      const second = await relaunch('other', scope);
      second.open(CHAT);
      expect(second.text()).toBe('');
      expect(unconfirmed()).toEqual([]);
      second.type('Continue');
      second.send();

      await vi.waitFor(() => expect(requests).toHaveLength(2));
      expect(requests[1]?.messageId).not.toBe(requests[0]?.messageId);
      expect(second.lookup).not.toHaveBeenCalled();
    }
  );
});
