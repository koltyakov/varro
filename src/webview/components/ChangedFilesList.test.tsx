import { flush as flushSolid } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import { ChangedFilesList } from './ChangedFilesList';
import { resetDefaultAppState, setShowChangedFiles, setState } from '../lib/state';
import type { Message, Part, Session } from '../types';
import type { SessionStepFiles } from '../../shared/protocol';
import { client } from '../lib/client';

let container: HTMLDivElement | null = null;
let cleanup: (() => void) | undefined;

function mountView(view: Parameters<typeof render>[0]) {
  cleanup = render(view, container!);
  flushSolid();
}

function applyState(setter: Parameters<typeof setState>[0]) {
  setState(setter);
  flushSolid();
}

function session(overrides?: Partial<Session>): Session {
  return {
    id: 'session-1',
    projectID: 'project-1',
    directory: '/workspace',
    title: 'Session',
    version: '1',
    time: { created: 1, updated: 2 },
    ...overrides,
  };
}

function assistantMessage(id = 'assistant-1', sessionID = 'session-1'): Message {
  return {
    id,
    sessionID,
    role: 'assistant',
    time: { created: 1, completed: 2 },
    parentID: 'user-1',
    modelID: 'model-1',
    providerID: 'provider-1',
    mode: 'default',
    path: { cwd: '/workspace', root: '/workspace' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
}

function fileEditPart(path: string, sessionID = 'session-1', messageID = 'assistant-1'): Part {
  return {
    id: 'tool-1',
    sessionID,
    messageID,
    type: 'tool',
    callID: 'call-1',
    tool: 'edit',
    state: {
      status: 'completed',
      input: { path, additions: 3, deletions: 1 },
      output: '',
      title: 'Edited file',
      metadata: {},
      time: { start: 1, end: 2 },
    },
  };
}

function largeFileEditPart(path: string): Part {
  const part = fileEditPart(path);
  if (part.type === 'tool' && part.state.status === 'completed') {
    part.state.input = { path, additions: 3_392, deletions: 30_098 };
  }
  return part;
}

const stepFiles = vi.spyOn(client.varro.session, 'stepFiles');

describe('ChangedFilesList', () => {
  beforeEach(() => {
    stepFiles.mockReset().mockResolvedValue({ applies: false, files: [] });
    resetDefaultAppState();
    flushSolid();
    setShowChangedFiles(true);
    flushSolid();
    delete window.__sendToExtension;
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    cleanup?.();
    flushSolid();
    cleanup = undefined;
    container?.remove();
    flushSolid();
    container = null;
    delete window.__sendToExtension;
    resetDefaultAppState();
    flushSolid();
  });

  it('keeps authoritative session summary files visible while the session is busy', () => {
    applyState(storePath('activeSessionId', 'session-1'));
    applyState(
      storePath('sessions', [
        session({
          summary: {
            additions: 4,
            deletions: 1,
            files: 1,
            diffs: [
              { file: 'src/app.ts', before: '', after: 'updated', additions: 4, deletions: 1 },
            ],
          },
        }),
      ])
    );
    applyState(storePath('sessionStatus', 'session-1', { type: 'busy' }));

    mountView(() => <ChangedFilesList />);

    expect(container?.textContent).toContain('Files');
    expect(container?.textContent).toContain('1');
    expect(container?.textContent).toContain('+4');
    expect(container?.textContent).toContain('-1');
  });

  it('hides changed files until the setting is enabled', async () => {
    setShowChangedFiles(false);
    flushSolid();
    applyState(storePath('activeSessionId', 'session-1'));
    applyState(storePath('sessions', [session()]));
    applyState(
      storePath('messages', [{ info: assistantMessage(), parts: [fileEditPart('src/app.ts')] }])
    );

    mountView(() => <ChangedFilesList />);

    expect(container?.textContent).not.toContain('Files');

    setShowChangedFiles(true);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container?.textContent).toContain('Files');
  });

  it('keeps message-derived files visible while the same session is busy', async () => {
    applyState(storePath('activeSessionId', 'session-1'));
    applyState(storePath('sessions', [session()]));
    applyState(
      storePath('messages', [{ info: assistantMessage(), parts: [fileEditPart('src/app.ts')] }])
    );

    mountView(() => <ChangedFilesList />);
    await Promise.resolve();
    flushSolid();

    expect(container?.textContent).toContain('Files');
    expect(container?.textContent).toContain('1');
    expect(container?.textContent).toContain('+3');
    expect(container?.textContent).toContain('-1');

    applyState(storePath('sessionStatus', 'session-1', { type: 'busy' }));
    await Promise.resolve();
    flushSolid();

    expect(container?.textContent).toContain('Files');
    expect(container?.textContent).toContain('1');
    expect(container?.textContent).toContain('+3');
    expect(container?.textContent).toContain('-1');
  });

  it('compacts large line counts in the header', () => {
    applyState(storePath('activeSessionId', 'session-1'));
    applyState(storePath('sessions', [session()]));
    applyState(
      storePath('messages', [
        { info: assistantMessage(), parts: [largeFileEditPart('src/app.ts')] },
      ])
    );

    mountView(() => <ChangedFilesList />);

    expect(container?.querySelector('.changed-files-lines')?.textContent).toContain('+3392');
    expect(container?.querySelector('.changed-files-lines')?.textContent).toContain('-30K');
  });

  it('caps large file lists and hides incomplete line totals', () => {
    applyState(storePath('activeSessionId', 'session-1'));
    applyState(storePath('sessions', [session()]));
    applyState(
      storePath('messages', [
        {
          info: assistantMessage(),
          parts: Array.from({ length: 101 }, (_, index) =>
            fileEditPart(`node_modules/package-${index}/index.js`)
          ),
        },
      ])
    );

    mountView(() => <ChangedFilesList />);

    expect(container?.querySelector('.todo-block-count')?.textContent).toBe('Details omitted');
    expect(container?.querySelector('.changed-files-lines')).toBeNull();
    container?.querySelector<HTMLButtonElement>('.todo-block-header')?.click();
    flushSolid();
    expect(container?.querySelectorAll('.changed-files-row')).toHaveLength(100);
  });

  it('shows a trimmed-summary notice when no file rows were retained', () => {
    applyState(storePath('activeSessionId', 'session-1'));
    applyState(storePath('sessions', [session()]));
    applyState(
      storePath('messages', [
        {
          info: {
            id: 'user-1',
            sessionID: 'session-1',
            role: 'user',
            time: { created: 1 },
            agent: 'build',
            model: { providerID: 'provider-1', modelID: 'model-1' },
            summary: { diffs: [], diffsTruncated: true },
          },
          parts: [],
        },
      ])
    );

    mountView(() => <ChangedFilesList />);

    expect(container?.querySelector('.todo-block-count')?.textContent).toBe('Details omitted');
    expect(container?.querySelector('.changed-files-lines')).toBeNull();
  });

  it('opens nested-session file rows with their exact directory', () => {
    const send = vi.fn();
    window.__sendToExtension = send;
    applyState(storePath('activeSessionId', 'session-1'));
    applyState(storePath('sessions', [session({ directory: '/workspace/packages/app' })]));
    applyState(
      storePath('messages', [{ info: assistantMessage(), parts: [fileEditPart('src/app.ts')] }])
    );

    mountView(() => <ChangedFilesList />);
    container?.querySelector<HTMLButtonElement>('.todo-block-header')?.click();
    flushSolid();
    expect(container?.querySelector('.changed-files-file-icon')).toBeInstanceOf(HTMLImageElement);
    const row = container?.querySelector('.changed-files-row-button');
    expect(row?.lastElementChild?.classList.contains('changed-files-badge')).toBe(true);
    container?.querySelector<HTMLButtonElement>('.changed-files-row-button')?.click();
    flushSolid();

    expect(send).toHaveBeenCalledWith({
      type: 'vscode/open',
      payload: {
        path: 'src/app.ts',
        kind: 'file',
        view: 'diff',
        sessionID: 'session-1',
        directory: '/workspace/packages/app',
      },
    });
  });

  it('orders files by total line changes and then by path', () => {
    const zPart = fileEditPart('src/z.ts');
    const bPart = fileEditPart('src/b.ts');
    const aPart = fileEditPart('src/a.ts');
    if (zPart.type === 'tool') zPart.state.input = { path: 'src/z.ts', additions: 1 };
    if (bPart.type === 'tool') bPart.state.input = { path: 'src/b.ts', additions: 4 };
    if (aPart.type === 'tool') aPart.state.input = { path: 'src/a.ts', deletions: 4 };

    applyState(storePath('activeSessionId', 'session-1'));
    applyState(storePath('sessions', [session()]));
    applyState(
      storePath('messages', [
        {
          info: assistantMessage(),
          parts: [zPart, bPart, aPart],
        },
      ])
    );

    mountView(() => <ChangedFilesList />);
    container?.querySelector<HTMLButtonElement>('.todo-block-header')?.click();
    flushSolid();

    expect(
      [...(container?.querySelectorAll('.changed-files-path') ?? [])].map(
        (item) => item.textContent
      )
    ).toEqual(['src/a.ts', 'src/b.ts', 'src/z.ts']);
  });

  it('hides backend summary files for an idle session that made no edits', () => {
    // The backend session summary can carry workspace-wide git changes (manual
    // edits, sibling-session writes). A read-only session must not surface them.
    applyState(storePath('activeSessionId', 'session-1'));
    applyState(
      storePath('sessions', [
        session({
          summary: {
            additions: 9,
            deletions: 4,
            files: 2,
            diffs: [
              { file: 'src/manual.ts', before: '', after: 'x', additions: 5, deletions: 1 },
              { file: 'src/sibling.ts', before: '', after: 'y', additions: 4, deletions: 3 },
            ],
          },
        }),
      ])
    );

    mountView(() => <ChangedFilesList />);

    expect(container?.textContent).not.toContain('Files');
  });

  it('restricts the files board to files the session actually edited', async () => {
    // A writing session: the agent edited src/app.ts, but the backend summary
    // also includes a manually-edited file. Only the session's own edit shows.
    applyState(storePath('activeSessionId', 'session-1'));
    applyState(
      storePath('sessions', [
        session({
          summary: {
            additions: 9,
            deletions: 4,
            files: 2,
            diffs: [
              { file: 'src/app.ts', before: '', after: 'x', additions: 4, deletions: 1 },
              { file: 'src/manual.ts', before: '', after: 'y', additions: 5, deletions: 3 },
            ],
          },
        }),
      ])
    );
    applyState(
      storePath('messages', [{ info: assistantMessage(), parts: [fileEditPart('src/app.ts')] }])
    );

    mountView(() => <ChangedFilesList />);
    await Promise.resolve();
    flushSolid();

    expect(container?.textContent).toContain('Files');
    expect(container?.textContent).toContain('1');
    expect(container?.textContent).toContain('+3');
    expect(container?.textContent).toContain('-1');
    expect(container?.textContent).not.toContain('+9');
  });

  it('only aggregates active-session messages and drops stale messages during a switch', async () => {
    applyState(storePath('activeSessionId', 'session-1'));
    applyState(
      storePath('sessions', [session(), session({ id: 'session-2', title: 'Other session' })])
    );
    applyState(
      storePath('messages', [
        { info: assistantMessage(), parts: [fileEditPart('src/active.ts')] },
        {
          info: assistantMessage('assistant-2', 'session-2'),
          parts: [fileEditPart('src/other.ts', 'session-2', 'assistant-2')],
        },
      ])
    );

    mountView(() => <ChangedFilesList />);
    container?.querySelector<HTMLButtonElement>('.todo-block-header')?.click();
    flushSolid();

    expect(container?.textContent).toContain('active.ts');
    expect(container?.textContent).not.toContain('other.ts');
    expect(container?.querySelector('.todo-block-count')?.textContent).toBe('1');

    applyState(
      storePath('messages', (messages) =>
        messages.filter(({ info }) => info.sessionID === 'session-1')
      )
    );
    applyState(storePath('activeSessionId', 'session-2'));
    await Promise.resolve();
    flushSolid();

    expect(container?.textContent).not.toContain('Files');
  });

  describe('recorded step files', () => {
    async function mountWithStepFiles(result: SessionStepFiles, parts: Part[] = []) {
      stepFiles.mockResolvedValue(result);
      applyState(storePath('activeSessionId', 'session-1'));
      applyState(
        storePath('sessions', [
          session(),
          session({ id: 'child-1', parentID: 'session-1', title: 'Subagent' }),
        ])
      );
      applyState(storePath('editorContext', 'workspacePath', '/workspace'));
      applyState(storePath('messages', [{ info: assistantMessage(), parts }]));
      mountView(() => <ChangedFilesList />);
      await vi.waitFor(() => expect(stepFiles).toHaveBeenCalled());
      await Promise.resolve();
      flushSolid();
    }
    const count = () => container?.querySelector('.todo-block-count')?.textContent;
    const expand = () => {
      container?.querySelector<HTMLButtonElement>('.todo-block-header')?.click();
      flushSolid();
    };
    const rows = () =>
      [...(container?.querySelectorAll('.changed-files-path') ?? [])].map((row) => row.textContent);
    const emit = (type: string, sessionID: string) =>
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'server/event', payload: { type, properties: { sessionID } } },
        })
      );

    it('counts files that only subagents or shell commands changed', async () => {
      await mountWithStepFiles({
        applies: true,
        files: [{ path: '/workspace/src/subagent.ts' }, { path: '/workspace/Makefile' }],
      });

      expect(stepFiles).toHaveBeenCalledWith('session-1', {
        directory: '/workspace',
        signal: expect.any(AbortSignal),
      });
      expect(count()).toBe('2');
      expand();
      expect(rows()).toEqual(['Makefile', 'src/subagent.ts']);
    });

    it('merges step files with the same file edited by the chat itself', async () => {
      await mountWithStepFiles(
        {
          applies: true,
          files: [{ path: '/workspace/src/app.ts' }, { path: '/workspace/src/shell.ts' }],
        },
        [fileEditPart('src/app.ts'), fileEditPart('/tmp/notes.md')]
      );

      expect(count()).toBe('3');
      // The shell edit has no line counts, so a header total would cover only some files.
      expect(container?.querySelector('.changed-files-lines')).toBeNull();
      expand();
      expect(rows()).toEqual(['notes.md', 'src/app.ts', 'src/shell.ts']);
      expect(container?.querySelectorAll('.changed-files-item-lines')).toHaveLength(2);
      // The shell edit could be a new file, so it must not claim to be modified.
      expect(container?.querySelectorAll('.changed-files-badge')).toHaveLength(2);
    });

    it('shows net status and counts instead of adding up covered edits', async () => {
      await mountWithStepFiles(
        {
          applies: true,
          files: [
            { path: '/workspace/src/new.ts', status: 'added', additions: 10, deletions: 0 },
            { path: '/workspace/src/old.ts', status: 'removed', additions: 0, deletions: 4 },
            { path: '/workspace/logo.png', status: 'added' },
          ],
          covered: { through: 2, directories: ['/workspace', '/tmp'] },
        },
        [
          fileEditPart('src/new.ts'),
          fileEditPart('/workspace/src/temporary.ts'),
          fileEditPart('/tmp/notes.md'),
          fileEditPart('/other-repo/kept.ts'),
        ]
      );

      expect(count()).toBe('4');
      expect(container?.querySelector('.changed-files-lines')?.textContent).toBe('+13 -5');
      expand();
      expect(
        [...container!.querySelectorAll('.changed-files-item')].map((row) => [
          row.querySelector('.changed-files-path')?.textContent,
          row.querySelector('.changed-files-item-lines')?.textContent.trim(),
          row.querySelector('.changed-files-badge')?.textContent,
        ])
      ).toEqual([
        ['src/new.ts', '+10', 'A'],
        // Another repository is outside the snapshots, so its edit still counts.
        ['kept.ts', '+3 -1', 'M'],
        ['src/old.ts', '-4', 'D'],
        ['logo.png', undefined, 'A'],
      ]);
    });

    it('adds edits newer than the recorded steps without changing a new file to modified', async () => {
      await mountWithStepFiles(
        {
          applies: true,
          files: [{ path: '/workspace/src/new.ts', status: 'added', additions: 10, deletions: 0 }],
          covered: { through: 1, directories: ['/workspace'] },
        },
        [fileEditPart('src/new.ts'), fileEditPart('src/running.ts')]
      );

      expect(count()).toBe('2');
      expect(container?.querySelector('.changed-files-lines')?.textContent).toBe('+16 -2');
      expand();
      expect(container?.querySelector('.changed-files-badge')?.textContent).toBe('A');
    });

    it('is empty when every covered edit was undone', async () => {
      await mountWithStepFiles(
        { applies: true, files: [], covered: { through: 2, directories: ['/workspace'] } },
        [fileEditPart('src/app.ts')]
      );

      expect(container?.textContent).not.toContain('Files');
    });

    it('keeps counting only the chat edits when step files do not apply', async () => {
      await mountWithStepFiles({ applies: false, files: [{ path: '/workspace/src/manual.ts' }] }, [
        fileEditPart('src/app.ts'),
      ]);

      expect(count()).toBe('1');
      expect(container?.querySelector('.changed-files-lines')?.textContent).toBe('+3 -1');
    });

    it.each([
      ['no files were recorded', () => Promise.resolve({ applies: true, files: [] })],
      ['the request fails', () => Promise.reject(new Error('unavailable'))],
    ])('keeps counting the chat edits when %s', async (_name, respond) => {
      stepFiles.mockImplementation(respond);
      applyState(storePath('activeSessionId', 'session-1'));
      applyState(storePath('sessions', [session()]));
      applyState(
        storePath('messages', [{ info: assistantMessage(), parts: [fileEditPart('src/app.ts')] }])
      );
      mountView(() => <ChangedFilesList />);
      await vi.waitFor(() => expect(stepFiles).toHaveBeenCalled());
      await Promise.resolve();
      flushSolid();

      expect(count()).toBe('1');
      expect(container?.querySelector('.changed-files-lines')?.textContent).toBe('+3 -1');
    });

    it('does not read step files while the panel is disabled', async () => {
      setShowChangedFiles(false);
      flushSolid();
      applyState(storePath('activeSessionId', 'session-1'));
      mountView(() => <ChangedFilesList />);
      await Promise.resolve();

      expect(stepFiles).not.toHaveBeenCalled();
    });

    it('refreshes once for a burst of subagent steps and ignores other chats', async () => {
      vi.useFakeTimers();
      try {
        await mountWithStepFiles({ applies: true, files: [{ path: '/workspace/src/a.ts' }] });
        stepFiles.mockClear().mockResolvedValue({
          applies: true,
          files: [{ path: '/workspace/src/a.ts' }, { path: '/workspace/src/b.ts' }],
        });

        emit('session.next.step.ended', 'unrelated');
        await vi.advanceTimersByTimeAsync(5_000);
        expect(stepFiles).not.toHaveBeenCalled();

        emit('session.next.step.ended', 'child-1');
        emit('session.next.step.ended', 'child-1');
        await vi.advanceTimersByTimeAsync(5_000);
        flushSolid();
        expect(stepFiles).toHaveBeenCalledTimes(1);
        expect(count()).toBe('2');
      } finally {
        vi.useRealTimers();
      }
    });

    it('drops step files when another chat opens', async () => {
      await mountWithStepFiles({ applies: true, files: [{ path: '/workspace/src/a.ts' }] });
      expect(count()).toBe('1');
      stepFiles.mockReturnValue(new Promise(() => {}));

      applyState(storePath('activeSessionId', 'session-2'));

      expect(container?.textContent).not.toContain('Files');
    });
  });
});
