import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DraftScope, DroppedFile } from '../../../shared/protocol';
import type { MessageEntry } from '../../types';

type SavedState = ReturnType<NonNullable<Window['__vscodeWebviewState']>['getState']>;
/** `pending` arrives, `stalled` does not. OpenCode answers neither before the app closes. */
type Outcome = 'confirmed' | 'unconfirmed' | 'undelivered' | 'pending' | 'stalled';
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
/** Holds back the steps before a request leaves. */
let preparing: 'session' | 'mcp' | undefined;
let finishPreparing: (() => void) | undefined;
/** Runs once OpenCode has accepted a prompt, while its history is still loading. */
let afterAdmission: (() => Promise<void>) | undefined;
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

const historyOf = async (id: string) => history.filter((entry) => entry.info.sessionID === id);

/** Starts the app with nothing in memory, as after it was closed. */
async function launch(
  sessionId: string | null = CHAT,
  draftScope: DraftScope = 'shared',
  { connected = true, readHistory = historyOf } = {}
) {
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
  const feedback = await import('../chat/SessionActionFeedback');
  const notify = vi.spyOn(feedback, 'showSessionActionFeedback');
  const { stopPrompts } = await import('../../lib/prompt-admission');
  const edits = await import('../../lib/message-edit-state');

  const operations = new send.SessionSendOperations({
    createSession: async () => {
      if (preparing === 'session') await new Promise(() => {});
      state.defaultAppState.activateCreatedSession('created');
      flush();
      return 'created';
    },
    clearPendingAbort: vi.fn(),
    resetTodoSync: vi.fn(),
    syncSessionMcps: async () => {
      if (preparing === 'mcp') await new Promise<void>((resolve) => (finishPreparing = resolve));
    },
    sendAsync: async (session, body) => {
      const outcome = outcomes.shift() ?? 'confirmed';
      const messageId = body.messageID!;
      const text = body.parts.find((part) => part.type === 'text')?.text ?? '';
      requests.push({ sessionId: session, messageId, text });
      // OpenCode keeps the first prompt it receives under an ID.
      const arrives = outcome !== 'undelivered' && outcome !== 'stalled';
      if (arrives && !history.some((entry) => entry.info.id === messageId)) {
        history.push(promptEntry(session, messageId, text));
      }
      if (outcome === 'pending' || outcome === 'stalled') await new Promise(() => {});
      if (outcome !== 'confirmed') throw new Error('Connection interrupted');
    },
    syncSession: async () => {
      await afterAdmission?.();
    },
    syncSessionMessages: async () => {},
    recheckSessionStatus: async () => {},
    isSessionRunning: async () => false,
    setSessionStatusEntry: () => {},
    getMessageCount: () => 1,
    continueInterruptedSession: async () => {},
  });
  vi.spyOn(openCode, 'sendMessage').mockImplementation(operations.sendMessage);
  const lookup = vi.spyOn(client.session, 'messages').mockImplementation(readHistory);

  state.setConnectionInitialized(connected);
  state.setState(storePath('activeSessionId', sessionId));
  flush();
  const container = document.createElement('div');
  document.body.append(container);
  const dispose = render(() => ChatInput(), container);
  flush();

  const started = {
    lookup,
    notify,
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
    connect() {
      state.setConnectionInitialized(true);
      flush();
    },
    setScope(scope: DraftScope) {
      state.setState(storePath('draftScope', scope));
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
    /** The chat is answering, so Enter queues. */
    queue() {
      state.setState(storePath('sessionStatus', { [CHAT]: { type: 'busy' } }));
      flush();
      container
        .querySelector('.rich-composer')
        ?.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
        );
      flush();
    },
    editQueued(id: string | null) {
      if (id)
        state.setState(storePath('queuedMessages', [{ id, sessionId: CHAT, text: 'Queued' }]));
      state.setQueuedMessageEdit(id ? { id, sessionId: CHAT } : null);
      flush();
    },
    queued: () => state.state.queuedMessages.map((message) => message.text),
    async returned(text: string) {
      await vi.waitFor(() => {
        flush();
        expect(state.inputText()).toBe(text);
        expect(sending()).toEqual([]);
      });
    },
    /** The interrupted send was looked up, and did not come back. */
    async settled(text = '') {
      await vi.waitFor(() => expect(sending()).toEqual([]));
      flush();
      expect(state.inputText()).toBe(text);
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

/** Prompts that OpenCode has not confirmed, as kept for the next launch. */
const sending = () => saved['varro.inputDraft:sending'] ?? [];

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
  preparing = undefined;
  finishPreparing = undefined;
  afterAdmission = undefined;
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
    expect(second.text()).toBe('Only once');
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
});

describe('closing the app during a send', () => {
  const scopes = ['shared', 'perSession'] as const;

  /** Sends a prompt that OpenCode never answers. */
  async function sendAndWait(outcome: 'pending' | 'stalled', scope?: DraftScope) {
    outcomes = [outcome];
    const first = await launch(CHAT, scope);
    first.type('Continue');
    first.send();
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(first.text()).toBe('');
    return first;
  }

  it.each(scopes)('returns a prompt that did not arrive with %s drafts', async (scope) => {
    await sendAndWait('stalled', scope);

    const second = await relaunch(CHAT, scope);
    await second.returned('Continue');
    second.send();
    await second.done();
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);

    const third = await relaunch(CHAT, scope);
    await third.settled();
  });

  it.each(scopes)('leaves out a prompt that did arrive with %s drafts', async (scope) => {
    await sendAndWait('pending', scope);

    const second = await relaunch('other', scope);
    second.open(CHAT);
    await second.settled();
    expect(second.lookup).toHaveBeenCalledOnce();

    // Typing the same text later asks for something new.
    second.type('Continue');
    second.send();
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]?.messageId).not.toBe(requests[0]?.messageId);
    expect(second.lookup).toHaveBeenCalledOnce();
  });

  it.each(['is not connected', 'does not answer'] as const)(
    'returns the prompt with its message ID when OpenCode %s',
    async (problem) => {
      await sendAndWait('pending');

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const second = await relaunch(CHAT, 'shared', {
          connected: problem === 'does not answer',
          readHistory: () => new Promise(() => {}),
        });
        await vi.advanceTimersByTimeAsync(4_000);
        expect(second.text()).toBe('');
        expect(sending()).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1_000);
        await second.returned('Continue');
      } finally {
        vi.useRealTimers();
      }

      const third = await relaunch();
      expect(third.text()).toBe('Continue');
      third.send();
      await third.done();
      expect(requests).toHaveLength(1);
    }
  );

  it.each(['pending', 'stalled'] as const)(
    'keeps newer text when the prompt is %s',
    async (outcome) => {
      const first = await sendAndWait(outcome);
      first.type('Something newer');

      const second = await relaunch();
      expect(second.text()).toBe('Something newer');
      if (outcome === 'pending') await second.settled('Something newer');
      else await second.returned('Continue\n\nSomething newer');
    }
  );

  it.each(['other text', 'the same text', 'a file'] as const)(
    'waits for an answer before it returns a prompt next to %s',
    async (newer) => {
      const first = await sendAndWait('pending');
      const text = { 'other text': 'Something newer', 'the same text': 'Continue', 'a file': '' }[
        newer
      ];
      if (text) first.type(text);
      else first.attach(FILE);

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const second = await relaunch(CHAT, 'shared', { connected: false });
        await vi.advanceTimersByTimeAsync(6_000);
        expect(second.text()).toBe(text);
        expect(sending()).toHaveLength(1);
        second.connect();
        await second.settled(text);
        expect(unconfirmed()).toEqual([]);
        expect(second.files()).toEqual(text ? [] : [FILE.path]);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('waits for an answer before it returns a file next to another one', async () => {
    outcomes = ['pending'];
    const first = await launch();
    first.attach(FILE);
    first.send();
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    first.attach({ ...FILE, path: '/repo/b.ts', relativePath: 'b.ts' });
    expect(first.files()).toEqual(['/repo/b.ts']);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const second = await relaunch(CHAT, 'shared', { connected: false });
      await vi.advanceTimersByTimeAsync(6_000);
      expect(second.files()).toEqual(['/repo/b.ts']);
      expect(sending()).toHaveLength(1);
      second.connect();
      await second.settled();
      expect(second.files()).toEqual(['/repo/b.ts']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends the same file again if it was attached again before OpenCode answered', async () => {
    outcomes = ['pending'];
    const first = await launch();
    first.attach(FILE);
    first.send();
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    first.attach(FILE);

    const second = await relaunch();
    await second.settled();
    expect(second.files()).toEqual([FILE.path]);
    second.send();
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]?.messageId).not.toBe(requests[0]?.messageId);
  });

  it('keeps the same text typed again in a chat that is no longer open', async () => {
    preparing = 'mcp';
    outcomes = ['pending'];
    const first = await launch(CHAT, 'perSession');
    first.type('Continue');
    first.send();
    await vi.waitFor(() => expect(finishPreparing).toBeDefined());
    first.type('Continue');
    first.open('other');
    finishPreparing?.();
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    preparing = undefined;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const second = await relaunch(CHAT, 'perSession', { connected: false });
      await vi.advanceTimersByTimeAsync(6_000);
      expect(second.text()).toBe('Continue');
      second.connect();
      await second.settled('Continue');
      second.send();
      await vi.waitFor(() => expect(requests).toHaveLength(2));
      expect(requests[1]?.messageId).not.toBe(requests[0]?.messageId);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps asking about a prompt that cannot return yet', async () => {
    const first = await sendAndWait('stalled');
    first.type('Something newer');

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let answers = false;
      const second = await relaunch(CHAT, 'shared', {
        readHistory: (id: string) => (answers ? historyOf(id) : new Promise(() => {})),
      });
      await vi.advanceTimersByTimeAsync(6_000);
      expect(second.text()).toBe('Something newer');
      expect(sending()).toHaveLength(1);
      answers = true;
      await vi.advanceTimersByTimeAsync(15_000);
      await second.returned('Continue\n\nSomething newer');
      expect(second.lookup).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not add a prompt to a queued one that is being edited', async () => {
    await sendAndWait('stalled');

    let answer!: (entries: MessageEntry[]) => void;
    const second = await relaunch(CHAT, 'shared', {
      readHistory: () => new Promise<MessageEntry[]>((resolve) => (answer = resolve)),
    });
    await vi.waitFor(() => expect(second.lookup).toHaveBeenCalledOnce());
    second.editQueued('queued');
    second.type('Queued, but better');
    answer([]);
    await new Promise((resolve) => setTimeout(resolve));
    expect(second.text()).toBe('Queued, but better');
    expect(sending()).toHaveLength(1);

    second.type('');
    second.editQueued(null);
    await vi.waitFor(() => expect(second.lookup).toHaveBeenCalledTimes(2));
    answer([]);
    await second.returned('Continue');
  });

  it('keeps the message ID of a prompt that has another one queued behind it', async () => {
    const first = await sendAndWait('pending');
    first.type('Then this');
    first.queue();
    await vi.waitFor(() => expect(first.queued()).toEqual(['Then this']));
    expect(unconfirmed()).toEqual([]);

    const second = await relaunch();
    await second.settled();
    expect(second.lookup).toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  });

  it('sends the same text again if it was typed again before OpenCode answered', async () => {
    const first = await sendAndWait('pending');
    first.type('Continue');

    const second = await relaunch();
    await second.settled('Continue');
    second.send();
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]?.messageId).not.toBe(requests[0]?.messageId);
  });

  it('keeps the same text typed again after OpenCode accepted the prompt', async () => {
    let loading = false;
    afterAdmission = () => {
      loading = true;
      return new Promise(() => {});
    };
    const first = await launch();
    first.type('Continue');
    first.send();
    await vi.waitFor(() => expect(loading).toBe(true));
    first.type('Continue');

    afterAdmission = undefined;
    const second = await relaunch();
    await second.settled('Continue');
    second.send();
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]?.messageId).not.toBe(requests[0]?.messageId);
  });

  it('returns the prompt only to the draft it was sent from', async () => {
    await sendAndWait('stalled', 'shared');

    const second = await relaunch(CHAT, 'perSession');
    second.attach(FILE);
    expect(second.lookup).not.toHaveBeenCalled();
    second.setScope('shared');
    await second.returned('Continue');
    expect(second.files()).toEqual([]);
    second.setScope('perSession');
    expect(second.text()).toBe('');
    expect(second.files()).toEqual([FILE.path]);
  });

  it('returns files, and says when an image is missing', async () => {
    outcomes = ['stalled'];
    const first = await launch();
    first.attach(FILE);
    first.attachImage('image');
    first.type('Describe this');
    first.send();
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    const second = await relaunch();
    await second.returned('Describe this');
    expect(second.files()).toEqual([FILE.path]);
    expect(second.notify).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('not all of its attachments'),
      'warning'
    );
    second.send();
    await second.done();
    expect(requests[1]?.messageId).toBe(requests[0]?.messageId);
  });

  it('returns files to the same text typed without them', async () => {
    outcomes = ['stalled'];
    const first = await launch();
    first.attach(FILE);
    first.type('Explain this');
    first.send();
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    first.type('Explain this');
    expect(first.files()).toEqual([]);

    const second = await relaunch();
    await second.returned('Explain this');
    expect(second.files()).toEqual([FILE.path]);
  });

  it('returns an edited message', async () => {
    history = [promptEntry(CHAT, 'original', 'Before')];
    outcomes = ['stalled'];
    const first = await launch();
    first.type('After');
    await first.edit('original', 'After');
    first.send();
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    const second = await relaunch();
    await second.returned('After');
    second.send();
    await second.done();
    expect(requests[1]).toEqual(requests[0]);
  });

  it.each(['session', 'mcp'] as const)(
    'returns a prompt whose request never left because of the %s step',
    async (step) => {
      const sessionId = step === 'session' ? null : CHAT;
      preparing = step;
      const first = await launch(sessionId, 'perSession');
      first.attach(FILE);
      first.type('Start here');
      first.send();
      expect(first.text()).toBe('');

      preparing = undefined;
      const second = await relaunch(sessionId, 'perSession');
      await second.returned('Start here');
      expect(second.files()).toEqual([FILE.path]);
      expect(second.lookup).not.toHaveBeenCalled();
      expect(second.notify).not.toHaveBeenCalled();
      second.send();
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      expect(requests[0]?.text).toContain('Start here');
      await second.done();
    }
  );

  it.each(scopes)('returns the first prompt of a new chat with %s drafts', async (scope) => {
    outcomes = ['stalled'];
    const first = await launch(null, scope);
    first.type('Start here');
    first.send();
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    const second = await relaunch('created', scope);
    await second.returned('Start here');
    second.send();
    await second.done();
    expect(requests[1]).toEqual(requests[0]);

    const third = await relaunch(null, scope);
    await third.settled();
  });
});
