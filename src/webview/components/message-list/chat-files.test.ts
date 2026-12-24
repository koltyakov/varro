import { describe, expect, it } from 'vitest';
import type { FileChange } from '../../lib/tool-file-change';
import type { MessageEntry, Part, ToolPart, ToolState, ToolStateCompleted } from '../../types';
import { assistantMessage, textPart, userMessage } from '../MessageList.test-utils';
import {
  filterChatFiles,
  getChatFileEvents,
  getChatFileSessionLinks,
  getChatFiles,
} from './chat-files';
import {
  claudeAgentStep,
  claudeEdit,
  claudeRead,
  claudeShell,
  claudeSubagent,
  claudeWrite,
} from './chat-files.test-utils';

function tool(id: string, name: string, state: ToolState): ToolPart {
  return {
    id,
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'tool',
    callID: id,
    tool: name,
    state,
  };
}

function completed(
  input: ToolStateCompleted['input'],
  end: number,
  extra: {
    output?: string;
    metadata?: ToolStateCompleted['metadata'];
    deferredFiles?: FileChange[];
  } = {}
): ToolState {
  return {
    status: 'completed',
    input,
    output: extra.output ?? '',
    title: '',
    metadata: extra.metadata ?? {},
    time: { start: end - 1, end },
    deferredFiles: extra.deferredFiles,
  };
}

/** A completed edit whose recorded changes are exactly `changes`. */
function change(id: string, end: number, ...changes: Array<Omit<FileChange, 'dedupeKey'>>) {
  return tool(
    id,
    'apply_patch',
    completed({}, end, {
      deferredFiles: changes.map((item) => ({ ...item, dedupeKey: `${item.kind}:${item.path}` })),
    })
  );
}

function assistant(id: string, created: number, parts: Part[], sessionID = 'session-1') {
  return {
    info: {
      ...assistantMessage(id, { sessionID, time: { created, completed: created + 1 } }),
      path: { cwd: '/repo', root: '/repo' },
    },
    parts,
  } satisfies MessageEntry;
}

function prompt(id: string, created: number, parts: Part[]): MessageEntry {
  return { info: { ...userMessage(id), time: { created } }, parts };
}

function rows(messages: readonly MessageEntry[], directory: string | null = '/repo') {
  return getChatFiles(getChatFileEvents(messages, 'session-1'), directory).map(
    ({ displayPath, attached, status, line, outside }) => ({
      displayPath,
      attached,
      status,
      line,
      outside,
    })
  );
}

describe('chat files', () => {
  it('lists files from a queued sender only after delivery', () => {
    const info = { ...userMessage('incoming'), originSessionID: 'ses_sender' };
    const parts = [textPart('file', '[Attached file: src/attached.ts]')];
    expect(rows([{ info: { ...info, pendingDelivery: 'queue' }, parts }])).toEqual([]);
    expect(rows([{ info, parts }])).toMatchObject([{ displayPath: 'src/attached.ts' }]);
  });

  it('lists attached files first, then changed files, newest first and once per path', () => {
    const messages: MessageEntry[] = [
      prompt('user-1', 10, [
        textPart('t1', 'Look at this'),
        textPart('a1', '[Attached file: src/attached.ts]'),
        textPart('a2', '[Selection from src/selected.ts lines 12-20, 40]'),
      ]),
      assistant('assistant-1', 20, [
        tool('read-1', 'read', completed({ filePath: '/repo/src/read-only.ts' }, 21)),
        change('edit-attached', 22, {
          kind: 'edited',
          path: 'src/attached.ts',
          additions: 2,
          deletions: 1,
        }),
        change('edit-1', 30, { kind: 'edited', path: '/repo/src/edited.ts', additions: 1 }),
        change('add-1', 25, { kind: 'added', path: 'src/created.ts', additions: 4, deletions: 0 }),
      ]),
    ];
    expect(rows(messages)).toEqual([
      {
        displayPath: 'src/attached.ts',
        attached: true,
        status: { kind: 'edited', additions: 2, deletions: 1 },
        line: undefined,
        outside: false,
      },
      {
        displayPath: 'src/selected.ts',
        attached: true,
        status: undefined,
        line: 12,
        outside: false,
      },
      {
        displayPath: 'src/edited.ts',
        attached: false,
        status: { kind: 'edited', additions: 1, deletions: 0 },
        line: undefined,
        outside: false,
      },
      {
        displayPath: 'src/created.ts',
        attached: false,
        status: { kind: 'added', additions: 4, deletions: 0 },
        line: undefined,
        outside: false,
      },
    ]);
  });

  it('ignores reads, other sessions, unfinished or failed tools, folders, and pathless uploads', () => {
    const messages: MessageEntry[] = [
      prompt('user-1', 1, [
        {
          id: 'pasted',
          sessionID: 'session-1',
          messageID: 'user-1',
          type: 'file',
          mime: 'text/plain',
          filename: 'Pasted text.txt',
          url: 'varro-content:/session/session-1/message/user-1/part/pasted',
        },
        {
          id: 'mention',
          sessionID: 'session-1',
          messageID: 'user-1',
          type: 'file',
          mime: 'text/plain',
          filename: 'mentioned.ts',
          url: 'varro-content:/session/session-1/message/user-1/part/mention',
          source: {
            type: 'file',
            path: 'src/mentioned.ts',
            text: { value: '@src/mentioned.ts', start: 0, end: 17 },
          },
        },
        textPart('dir', '[Attached file: src/]'),
      ]),
      assistant('assistant-1', 2, [
        tool('read', 'read', completed({ filePath: '/repo/read.ts' }, 3)),
        tool('running', 'edit', {
          status: 'running',
          input: { filePath: '/repo/running.ts', oldString: 'a', newString: 'b' },
          time: { start: 3 },
        }),
        tool('failed', 'edit', {
          status: 'error',
          input: { filePath: '/repo/failed.ts', oldString: 'a', newString: 'b' },
          error: 'File not found',
          time: { start: 3, end: 4 },
        }),
      ]),
      assistant(
        'other-session',
        3,
        [change('other', 6, { kind: 'edited', path: '/repo/other.ts' })],
        'session-2'
      ),
    ];
    expect(rows(messages).map((file) => file.displayPath)).toEqual(['src/mentioned.ts']);
  });

  it('merges kinds and counts like the changed-files list, omitting counts it does not know', () => {
    const messages: MessageEntry[] = [
      assistant('assistant-1', 1, [
        change('twice-1', 2, { kind: 'edited', path: 'twice.ts', additions: 3, deletions: 1 }),
        change('twice-2', 3, { kind: 'edited', path: 'twice.ts', additions: 1, deletions: 1 }),
        change('partly-1', 2, { kind: 'edited', path: 'partly.ts', additions: 3 }),
        change('partly-2', 3, { kind: 'edited', path: 'partly.ts' }),
        change('new-1', 2, { kind: 'added', path: 'new.ts', additions: 2, deletions: 0 }),
        change('new-2', 3, { kind: 'edited', path: 'new.ts', additions: 1, deletions: 0 }),
        change('gone', 4, { kind: 'removed', path: 'gone.ts', deletions: 5 }),
        change('back-1', 2, { kind: 'removed', path: 'back.ts', deletions: 1 }),
        change('back-2', 3, { kind: 'edited', path: 'back.ts', additions: 1, deletions: 0 }),
        change('moved', 5, {
          kind: 'moved',
          path: 'after.ts',
          fromPath: 'before.ts',
          toPath: 'after.ts',
        }),
        tool(
          'write-new',
          'write',
          completed({ filePath: '/repo/written.ts', content: 'x\ny\n' }, 6, {
            output: 'Created file successfully: /repo/written.ts',
          })
        ),
        tool(
          'write-unknown',
          'write',
          completed({ filePath: '/repo/unknown.ts', content: 'x' }, 7)
        ),
        tool(
          'step',
          'varro_step_files',
          completed({}, 8, { metadata: { stepFiles: { matched: [{ path: 'shell.ts' }] } } })
        ),
      ]),
    ];
    expect(
      Object.fromEntries(rows(messages).map(({ displayPath, status }) => [displayPath, status]))
    ).toEqual({
      'twice.ts': { kind: 'edited', additions: 4, deletions: 2 },
      'partly.ts': { kind: 'edited' },
      'new.ts': { kind: 'added', additions: 3, deletions: 0 },
      'gone.ts': { kind: 'removed', additions: 0, deletions: 5 },
      'back.ts': { kind: 'edited', additions: 1, deletions: 1 },
      'after.ts': { kind: 'moved' },
      'written.ts': { kind: 'added', additions: 2, deletions: 0 },
      // Only paths, or a write that did not say whether the file existed: how it changed is unknown.
      'unknown.ts': { kind: undefined },
      'shell.ts': { kind: undefined },
    });
  });

  it('detects files outside the project from their own path and keeps the exact target', () => {
    const files = getChatFiles(
      getChatFileEvents(
        [
          prompt('user-1', 1, [
            textPart('a', '[Attached file: C:\\Users\\me\\notes\\plan.md]'),
            textPart('b', '[Attached file: ../shared/spec.md]'),
            textPart('c', '[Attached file: C:\\repo\\src\\inside.ts]'),
            textPart('d', '[Attached file: src/./lib/../relative.ts]'),
          ]),
        ],
        'session-1'
      ),
      'c:/repo'
    );
    expect(
      files.map(({ target, displayPath, outside }) => ({ target, displayPath, outside }))
    ).toEqual([
      { target: 'C:\\Users\\me\\notes\\plan.md', displayPath: 'plan.md', outside: true },
      { target: 'c:/shared/spec.md', displayPath: 'spec.md', outside: true },
      { target: 'C:\\repo\\src\\inside.ts', displayPath: 'src/inside.ts', outside: false },
      { target: 'c:/repo/src/relative.ts', displayPath: 'src/relative.ts', outside: false },
    ]);
    // Without a project folder nothing can be called outside it.
    expect(
      getChatFiles(
        getChatFileEvents(
          [prompt('user-2', 1, [textPart('e', '[Attached file: /elsewhere/file.md]')])],
          'session-1'
        ),
        null
      )[0]?.outside
    ).toBe(false);
  });

  it('reads claude-agent edits, writes, and subagent launches through the V2 projection', () => {
    const step = claudeAgentStep('msg_child_1', 'ses_child', 100, [
      claudeRead('read', '/repo/src/read-only.ts', 101),
      claudeEdit('edit', '/repo/src/edited.ts', 102, { additions: 3, deletions: 1 }),
      // Served history defers this call's details and keeps only its file summary.
      claudeEdit(
        'edit-large',
        '/repo/src/large.ts',
        103,
        { additions: 900, deletions: 20 },
        `@@ -1 +1 @@\n${'+line\n'.repeat(4_000)}`
      ),
      claudeWrite('write-new', '/repo/src/new.ts', 104, false),
      claudeWrite('write-over', '/repo/src/rewritten.ts', 105, true),
      claudeShell('shell', 'npm test', 106),
      claudeSubagent('subagent', 'ses_grandchild', 107),
    ]);
    expect(step.parts.find((part) => part.id === 'edit-large')).toMatchObject({
      deferred: expect.any(String),
    });
    const files = getChatFiles(getChatFileEvents([step], 'ses_child'), '/repo');
    expect(
      Object.fromEntries(files.map(({ displayPath, status }) => [displayPath, status]))
    ).toEqual({
      'src/edited.ts': { kind: 'edited', additions: 3, deletions: 1 },
      'src/large.ts': { kind: 'edited', additions: 900, deletions: 20 },
      'src/new.ts': { kind: 'added', additions: 2, deletions: 0 },
      'src/rewritten.ts': { kind: 'edited' },
    });
    expect(getChatFileEvents([step], 'ses_other')).toEqual([]);
    expect([...getChatFileSessionLinks([step], 'ses_child')]).toEqual([
      ['msg_child_1', ['ses_grandchild']],
    ]);
    expect(getChatFileSessionLinks([step], 'ses_other').size).toBe(0);
  });

  it('filters by file name or path without regex semantics', () => {
    const files = getChatFiles(
      getChatFileEvents(
        [
          prompt('user-1', 1, [
            textPart('a', '[Attached file: src/lib/a+b.ts]'),
            textPart('b', '[Attached file: /outside/docs/readme.md]'),
          ]),
        ],
        'session-1'
      ),
      '/repo'
    );
    expect(filterChatFiles(files, 'a+b').map((file) => file.displayPath)).toEqual([
      'src/lib/a+b.ts',
    ]);
    // The full path of an outside file matches even though only its name is shown.
    expect(filterChatFiles(files, 'OUTSIDE/docs').map((file) => file.displayPath)).toEqual([
      'readme.md',
    ]);
    expect(filterChatFiles(files, '  ')).toHaveLength(2);
  });
});
