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

function shellPart(): Part {
  return {
    id: 'shell-1',
    sessionID: 'session-1',
    messageID: 'assistant-1',
    type: 'tool',
    callID: 'call-shell',
    tool: 'bash',
    state: {
      status: 'completed',
      input: { command: './generate.sh' },
      output: '',
      title: '',
      metadata: {},
      time: { start: 1, end: 2 },
    },
  };
}

function patchPart(...files: string[]): Part {
  return {
    id: 'patch-1',
    sessionID: 'session-1',
    messageID: 'assistant-1',
    type: 'patch',
    hash: 'hash',
    files,
  };
}

function coverage(from: number, through: number): SessionStepFiles['covered'] {
  return {
    through,
    directories: ['/workspace', '/tmp'],
    ranges: [{ from, through, directory: '/workspace' }],
    scratch: ['/tmp'],
  };
}

const stepFiles = vi.spyOn(client.varro.session, 'stepFiles');

/**
 * `vi.waitFor` with a 1 ms poll instead of idling 50 ms per retry. The default poll advanced fake
 * clocks by 50 ms before each check, so under fake timers the clock still moves 50 ms past the point
 * where the condition held. Under real timers the next animation frame runs, or with `quiet` the
 * full 50 ms poll window passes, for absence, count and identity checks that a defect acting a
 * frame or a few timer ticks later must still fail. The condition is then checked again.
 */
async function waitFor<T>(
  callback: () => T | Promise<T>,
  options: { timeout?: number; quiet?: boolean } = {}
) {
  await vi.waitFor(callback, { timeout: options.timeout, interval: 1 });
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(50);
  else
    await new Promise<void>((resolve) => {
      // jsdom's frame timer can stall after a fake-timer test; never wait more than two frames.
      setTimeout(resolve, options.quiet ? 50 : 34);
      if (!options.quiet && !vi.isMockFunction(requestAnimationFrame))
        requestAnimationFrame(() => resolve());
    });
  flushSolid();
  return callback();
}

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
    const info = assistantMessage();
    if (info.role === 'assistant') info.path.cwd = '/workspace/packages/app';
    applyState(storePath('messages', [{ info, parts: [fileEditPart('src/app.ts')] }]));

    mountView(() => <ChangedFilesList />);
    container?.querySelector<HTMLButtonElement>('.todo-block-header')?.click();
    flushSolid();
    expect(container?.querySelector('.changed-files-file-icon')).toBeInstanceOf(HTMLImageElement);
    const row = container?.querySelector('.changed-files-row-button');
    expect(row?.getAttribute('title')).toContain('Open current Git diff or file:');
    expect(row?.lastElementChild?.classList.contains('changed-files-badge')).toBe(true);
    container?.querySelector<HTMLButtonElement>('.changed-files-row-button')?.click();
    flushSolid();

    expect(send).toHaveBeenCalledWith({
      type: 'vscode/open',
      payload: {
        path: 'src/app.ts',
        kind: 'file',
        view: 'workspace-diff',
        sessionID: 'session-1',
        directory: '/workspace/packages/app',
      },
    });
  });

  it('hides the line total when an overwrite has no counts', () => {
    const overwrite = fileEditPart('src/over.ts');
    if (overwrite.type === 'tool' && overwrite.state.status === 'completed') {
      overwrite.tool = 'write';
      overwrite.state.input = { path: 'src/over.ts', content: 'new\n' };
      overwrite.state.output = 'Wrote file successfully: src/over.ts';
    }
    applyState(storePath('activeSessionId', 'session-1'));
    applyState(storePath('sessions', [session()]));
    applyState(
      storePath('messages', [
        { info: assistantMessage(), parts: [fileEditPart('src/app.ts'), overwrite] },
      ])
    );

    mountView(() => <ChangedFilesList />);
    expect(container?.querySelector('.todo-block-count')?.textContent).toBe('2');
    expect(container?.querySelector('.changed-files-lines')).toBeNull();
    container?.querySelector<HTMLButtonElement>('.todo-block-header')?.click();
    flushSolid();
    expect(container?.querySelectorAll('.changed-files-item-lines')).toHaveLength(1);
    expect(container?.querySelectorAll('.changed-files-badge')).toHaveLength(2);
  });

  it('lists an edit once it is applied and never when it is rejected', () => {
    const part = (state: Extract<Part, { type: 'tool' }>['state']): Part => ({
      id: 'tool-1',
      sessionID: 'session-1',
      messageID: 'assistant-1',
      type: 'tool',
      callID: 'call-1',
      tool: 'write',
      state,
    });
    const input = { path: 'src/out.js', content: 'one\ntwo\n' };
    const show = (next: Part) =>
      applyState(storePath('messages', [{ info: assistantMessage(), parts: [next] }]));
    applyState(storePath('activeSessionId', 'session-1'));
    applyState(storePath('sessions', [session()]));
    mountView(() => <ChangedFilesList />);

    show(part({ status: 'running', input, metadata: {}, time: { start: 1 } }));
    expect(container?.textContent).not.toContain('Files');

    show(part({ status: 'error', input, error: 'Rejected', time: { start: 1, end: 2 } }));
    expect(container?.textContent).not.toContain('Files');

    show(
      part({
        status: 'completed',
        input,
        output: 'Created file successfully: src/out.js',
        title: 'write',
        metadata: {},
        time: { start: 1, end: 2 },
      })
    );
    expect(container?.querySelector('.changed-files-lines')?.textContent).toBe('+2 -0');
    container?.querySelector<HTMLButtonElement>('.todo-block-header')?.click();
    flushSolid();
    expect(container?.querySelector('.changed-files-badge')?.textContent).toBe('A');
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
      await waitFor(() => expect(stepFiles).toHaveBeenCalled());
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
          files: [
            { path: '/workspace/src/app.ts', ownSteps: [1] },
            { path: '/workspace/src/shell.ts' },
          ],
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

    it('shows no badge or counts for a file that a subagent or shell command also changed', async () => {
      await mountWithStepFiles({ applies: true, files: [{ path: '/workspace/src/app.ts' }] }, [
        fileEditPart('src/app.ts'),
      ]);

      expect(count()).toBe('1');
      expect(container?.querySelector('.changed-files-lines')).toBeNull();
      expand();
      expect(rows()).toEqual(['src/app.ts']);
      expect(container?.querySelector('.changed-files-item-lines')).toBeNull();
      expect(container?.querySelector('.changed-files-badge')).toBeNull();
    });

    it('drops undone edits of a running chat on an attached server, but keeps others', async () => {
      const summary = {
        additions: 9,
        deletions: 9,
        files: 1,
        diffs: [{ file: 'unrelated.ts', before: 'a', after: 'b', additions: 9, deletions: 9 }],
      };
      let respond!: (result: SessionStepFiles) => void;
      stepFiles.mockReturnValue(new Promise((resolve) => (respond = resolve)));
      applyState(storePath('activeSessionId', 'session-1'));
      applyState(storePath('sessions', [session({ summary })]));
      applyState(storePath('sessionStatus', 'session-1', { type: 'busy' }));
      const undone = [fileEditPart('src/own.ts'), fileEditPart('src/g.ts')];
      applyState(storePath('messages', [{ info: assistantMessage(), parts: undone }]));
      mountView(() => <ChangedFilesList />);
      await waitFor(() => expect(stepFiles).toHaveBeenCalled());
      expect(count()).toBe('2');

      // Without the server's snapshots there is no covered range, only equal endpoints.
      respond({
        applies: true,
        files: [],
        compared: [
          { path: '/workspace/src/own.ts', from: 1, through: 8 },
          { path: '/workspace/src/g.ts', from: 1, through: 8 },
        ],
      });
      await waitFor(
        () => {
          flushSolid();
          expect(container?.textContent).not.toContain('Files');
        },
        { quiet: true }
      );

      const newer = assistantMessage('assistant-2');
      newer.time = { created: 9, completed: 10 };
      applyState(
        storePath('messages', [
          {
            info: assistantMessage(),
            parts: [...undone, fileEditPart('/other-repo/kept.ts')],
          },
          { info: newer, parts: [fileEditPart('src/g.ts', 'session-1', 'assistant-2')] },
        ])
      );
      expect(count()).toBe('2');
      expect(container?.querySelector('.changed-files-lines')?.textContent).toBe('+6 -2');
      expand();
      expect(rows()).toEqual(['kept.ts', 'src/g.ts']);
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
          covered: coverage(1, 2),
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
          covered: coverage(0, 1),
        },
        [fileEditPart('src/new.ts'), fileEditPart('src/running.ts')]
      );

      expect(count()).toBe('2');
      expect(container?.querySelector('.changed-files-lines')?.textContent).toBe('+16 -2');
      expand();
      expect(container?.querySelector('.changed-files-badge')?.textContent).toBe('A');
    });

    it('is empty when every covered edit was undone', async () => {
      await mountWithStepFiles({ applies: true, files: [], covered: coverage(1, 2) }, [
        fileEditPart('src/app.ts'),
      ]);

      expect(container?.textContent).not.toContain('Files');
    });

    it('keeps an edit older than the first snapshot', async () => {
      await mountWithStepFiles({ applies: true, files: [], covered: coverage(9, 10) }, [
        fileEditPart('src/old.ts'),
      ]);

      expect(count()).toBe('1');
    });

    it('does not replace a complete empty result with workspace changes while busy', async () => {
      const summary = {
        additions: 4,
        deletions: 1,
        files: 1,
        diffsTruncated: true,
        diffs: [{ file: 'unrelated.ts', before: '', after: 'x', additions: 4, deletions: 1 }],
      };
      let respond!: (result: SessionStepFiles) => void;
      stepFiles.mockReturnValue(new Promise((resolve) => (respond = resolve)));
      applyState(storePath('activeSessionId', 'session-1'));
      applyState(storePath('sessions', [session({ summary })]));
      applyState(storePath('sessionStatus', 'session-1', { type: 'busy' }));
      mountView(() => <ChangedFilesList />);
      await waitFor(() => expect(stepFiles).toHaveBeenCalled());
      expand();
      // Nothing is known yet, so the summary bridges the gap.
      expect(rows()).toEqual(['unrelated.ts']);

      respond({ applies: true, files: [], covered: coverage(1, 2) });
      await waitFor(
        () => {
          flushSolid();
          expect(container?.textContent).not.toContain('Files');
        },
        { quiet: true }
      );

      const running = assistantMessage();
      running.time = { created: 3 };
      applyState(storePath('messages', [{ info: running, parts: [fileEditPart('src/new.ts')] }]));
      expect(count()).toBe('1');
      expect(rows()).toEqual(['src/new.ts']);
    });

    it.each([
      ['without coverage', { applies: true, files: [] }],
      ['with missing history', { applies: true, files: [], covered: undefined, truncated: true }],
    ] satisfies Array<[string, SessionStepFiles]>)(
      'keeps the busy summary for an empty result %s',
      async (_name, result) => {
        await mountWithStepFiles(result);
        applyState(
          storePath('sessions', [
            session({
              summary: {
                additions: 4,
                deletions: 1,
                files: 1,
                diffs: [
                  { file: 'src/app.ts', before: 'a', after: 'b', additions: 4, deletions: 1 },
                ],
              },
            }),
          ])
        );
        applyState(storePath('sessionStatus', 'session-1', { type: 'busy' }));
        expand();

        expect(rows()).toEqual(['src/app.ts']);
      }
    );

    it.each([true, false])(
      'opens an old edit in the folder the chat has left (applies: %s)',
      async (applies) => {
        const send = vi.fn();
        window.__sendToExtension = send;
        await mountWithStepFiles(
          {
            applies,
            files: applies ? [{ path: '/old/src/app.ts', ownSteps: [1] }] : [],
            placements: [{ from: 1, through: 2, directory: '/old' }],
          },
          [fileEditPart('src/app.ts')]
        );

        expect(count()).toBe('1');
        expect(container?.querySelector('.changed-files-lines')?.textContent).toBe('+3 -1');
        expand();
        container?.querySelector<HTMLButtonElement>('.changed-files-row-button')?.click();
        expect(send).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'vscode/open',
            payload: expect.objectContaining({ path: '/old/src/app.ts' }),
          })
        );
      }
    );

    it('ignores v1 patch parts in a chat that ran no shell command or subagent', async () => {
      applyState(storePath('activeSessionId', 'session-1'));
      applyState(storePath('sessions', [session()]));
      applyState(
        storePath('messages', [{ info: assistantMessage(), parts: [patchPart('/workspace/m.ts')] }])
      );
      mountView(() => <ChangedFilesList />);
      await waitFor(() => expect(stepFiles).toHaveBeenCalled(), { quiet: true });
      flushSolid();

      expect(container?.textContent).not.toContain('Files');
    });

    it('shows v1 shell patches without a status before and after step files load', async () => {
      let respond!: (result: SessionStepFiles) => void;
      stepFiles.mockReturnValue(new Promise((resolve) => (respond = resolve)));
      applyState(storePath('activeSessionId', 'session-1'));
      applyState(storePath('sessions', [session()]));
      applyState(
        storePath('messages', [
          { info: assistantMessage(), parts: [shellPart(), patchPart('/workspace/made.ts')] },
        ])
      );
      mountView(() => <ChangedFilesList />);
      flushSolid();
      expect(count()).toBe('1');
      expand();
      expect(container?.querySelector('.changed-files-badge')).toBeNull();

      respond({ applies: true, files: [{ path: '/workspace/made.ts' }] });
      await waitFor(() => expect(stepFiles).toHaveBeenCalled(), { quiet: true });
      await Promise.resolve();
      flushSolid();
      expect(count()).toBe('1');
      expect(container?.querySelector('.changed-files-badge')).toBeNull();
      expect(container?.querySelector('.changed-files-lines')).toBeNull();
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
      await waitFor(() => expect(stepFiles).toHaveBeenCalled());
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

    describe('after history is removed', () => {
      const recorded: SessionStepFiles = {
        applies: true,
        files: [{ path: '/workspace/src/a.ts' }],
      };
      beforeEach(() => void vi.useFakeTimers());
      afterEach(() => void vi.useRealTimers());
      const settle = async (ms: number) => {
        await vi.advanceTimersByTimeAsync(ms);
        flushSolid();
      };

      it.each([
        ['session.next.revert.committed', 'session-1'],
        ['session.next.revert.committed', 'child-1'],
        ['session.next.revert.staged', 'child-1'],
        ['session.next.revert.cleared', 'session-1'],
        ['message.removed', 'session-1'],
        ['message.removed', 'child-1'],
        ['message.part.removed', 'child-1'],
      ])('re-reads an idle chat on %s for %s', async (type, sessionID) => {
        await mountWithStepFiles(recorded);
        expect(count()).toBe('1');
        stepFiles.mockClear().mockResolvedValue({ applies: false, files: [] });

        emit(type, 'unrelated');
        await settle(5_000);
        expect(stepFiles).not.toHaveBeenCalled();

        emit(type, sessionID);
        emit(type, sessionID);
        await settle(5_000);
        expect(stepFiles).toHaveBeenCalledTimes(1);
        expect(container?.textContent).not.toContain('Files');
      });

      it('re-reads when a subagent is deleted, also after it left the session list', async () => {
        await mountWithStepFiles(recorded);
        stepFiles.mockClear().mockResolvedValue({ applies: false, files: [] });
        const remove = (id: string) =>
          window.dispatchEvent(
            new MessageEvent('message', {
              data: {
                type: 'server/event',
                payload: { type: 'session.deleted', properties: { info: { id } } },
              },
            })
          );

        remove('unrelated');
        await settle(5_000);
        expect(stepFiles).not.toHaveBeenCalled();

        applyState(
          storePath('sessions', (sessions) => sessions.filter(({ id }) => id !== 'child-1'))
        );
        remove('child-1');
        await settle(5_000);
        expect(stepFiles).toHaveBeenCalledTimes(1);
        expect(container?.textContent).not.toContain('Files');
      });

      it('discards a read that started before the removal', async () => {
        await mountWithStepFiles({ applies: false, files: [] });
        let respond!: (result: SessionStepFiles) => void;
        stepFiles.mockClear().mockReturnValueOnce(new Promise((resolve) => (respond = resolve)));
        emit('session.next.step.ended', 'session-1');
        await settle(2_000);
        expect(stepFiles).toHaveBeenCalledTimes(1);

        emit('session.next.revert.committed', 'session-1');
        // A slow read throttles ordinary refreshes, but must not delay this one.
        await settle(10_000);
        respond(recorded);
        await settle(0);
        expect(container?.textContent).not.toContain('Files');

        stepFiles.mockResolvedValue({ applies: true, files: [{ path: '/workspace/src/kept.ts' }] });
        await settle(2_000);
        expect(stepFiles).toHaveBeenCalledTimes(2);
        expand();
        expect(rows()).toEqual(['src/kept.ts']);
      });

      it('keeps the last files after a failed refresh, but not after a removal', async () => {
        await mountWithStepFiles(recorded, [fileEditPart('src/own.ts')]);
        stepFiles.mockRejectedValue(new Error('unavailable'));

        emit('session.next.step.ended', 'session-1');
        await settle(5_000);
        expect(count()).toBe('2');

        emit('session.next.revert.committed', 'session-1');
        await settle(5_000);
        expect(count()).toBe('1');
        expand();
        expect(rows()).toEqual(['src/own.ts']);
      });

      it('does not bring removed files back when the chat is busy again', async () => {
        await mountWithStepFiles(recorded);
        applyState(storePath('sessionStatus', 'session-1', { type: 'busy' }));
        stepFiles.mockResolvedValue({ applies: false, files: [] });

        emit('session.next.revert.committed', 'session-1');
        await settle(5_000);
        expect(container?.textContent).not.toContain('Files');
      });

      it('hides edits behind a staged rewind and re-reads when v1 reports it', async () => {
        await mountWithStepFiles(recorded, [fileEditPart('src/own.ts')]);
        expect(count()).toBe('2');
        stepFiles.mockClear().mockResolvedValue({ applies: false, files: [] });
        const setRevert = (id: string, revert?: Session['revert']) =>
          applyState(
            storePath('sessions', (sessions) =>
              sessions.map((entry) => (entry.id === id ? { ...entry, revert } : entry))
            )
          );

        setRevert('session-1', { messageID: 'assistant-1' });
        await settle(5_000);
        expect(stepFiles).toHaveBeenCalledTimes(1);
        expect(container?.textContent).not.toContain('Files');

        setRevert('session-1');
        await settle(5_000);
        expect(stepFiles).toHaveBeenCalledTimes(2);
        expect(count()).toBe('1');

        setRevert('child-1', { messageID: 'child-message' });
        await settle(5_000);
        expect(stepFiles).toHaveBeenCalledTimes(3);
      });

      it('stages, clears and commits a rewind between the copied messages of a fork', async () => {
        const entry = (id: string, path: string) => ({
          info: assistantMessage(id),
          parts: [fileEditPart(path, 'session-1', id)],
        });
        const prompt: Message = {
          id: 'msg_0a_20',
          sessionID: 'session-1',
          role: 'user',
          time: { created: 1 },
          agent: 'build',
          model: { providerID: 'provider-1', modelID: 'model-1' },
        };
        const kept = entry('msg_0a_9', 'src/kept.ts');
        const history = [
          kept,
          { info: prompt, parts: [] },
          entry('msg_0a_100', 'src/rewound.ts'),
          entry('msg_0b', 'src/new.ts'),
        ];
        const setRevert = (messageID?: string) =>
          applyState(
            storePath('sessions', [session(messageID ? { revert: { messageID } } : undefined)])
          );
        await mountWithStepFiles({ applies: false, files: [] });
        applyState(storePath('messages', history));
        expand();
        expect(rows()).toEqual(['src/kept.ts', 'src/new.ts', 'src/rewound.ts']);

        setRevert('msg_0a_20');
        emit('session.next.revert.staged', 'session-1');
        await settle(5_000);
        expect(rows()).toEqual(['src/kept.ts']);

        setRevert();
        emit('session.next.revert.cleared', 'session-1');
        await settle(5_000);
        expect(rows()).toEqual(['src/kept.ts', 'src/new.ts', 'src/rewound.ts']);

        setRevert('msg_0a_20');
        await settle(5_000);
        applyState(storePath('messages', [kept]));
        setRevert();
        emit('session.next.revert.committed', 'session-1');
        await settle(5_000);
        expect(rows()).toEqual(['src/kept.ts']);
      });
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
