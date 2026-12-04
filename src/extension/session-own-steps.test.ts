/* oxlint-disable anti-slop/no-module-mocking -- The logger creates a VS Code output channel when it is imported. */
import { describe, expect, it, vi } from 'vitest';
import { MessageFileChangeScan } from '../shared/tool-file-change';
import { addOwnSteps } from './session-own-steps';
import { combineSessionStepFiles, type SessionStepRecord } from './session-step-files';

vi.mock('./logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

type ScannedMessage = Parameters<typeof MessageFileChangeScan.scan>[0][number];

const location = { projectID: 'project', directory: '/repo', checkout: '/repo' };
/** `trees` are the snapshots before and after the step that starts at `at`. */
const step = (at: number, trees: string, ...files: string[]) => ({
  location,
  startedAt: at,
  completedAt: at + 1,
  start: trees[0]!,
  end: trees[1]!,
  files: files.map((file) => `/repo/${file}`),
});
const root = (...steps: SessionStepRecord['steps'] & object): SessionStepRecord => ({
  id: 'root',
  ranShell: true,
  steps,
});

/** Records as an attached server returns them: the snapshots themselves are not on this host. */
async function readAttached(...records: SessionStepRecord[]) {
  return addOwnSteps('root', records, await combineSessionStepFiles('root', records, null));
}

function message(at: number, ...parts: Array<[tool: string, path?: string]>): ScannedMessage {
  return {
    info: { time: { created: at, completed: at + 1 }, path: { cwd: '/repo', root: '/repo' } },
    parts: parts.map(([tool, path], index) => ({
      id: `${at}-${index}`,
      sessionID: 'root',
      messageID: String(at),
      callID: `${at}-${index}`,
      type: 'tool',
      tool,
      state: {
        status: 'completed',
        input: {},
        output: '',
        title: '',
        metadata: path
          ? { files: [{ file: path, status: 'modified', additions: 1, deletions: 1 }] }
          : {},
        time: { start: at, end: at + 1 },
      },
    })),
  };
}

function list(result: Awaited<ReturnType<typeof readAttached>>, messages: ScannedMessage[]) {
  return MessageFileChangeScan.scan(
    messages,
    100,
    '/repo',
    MessageFileChangeScan.fromStepFiles(result, 100, '/repo'),
    { directory: '/repo' }
  )
    .finish()
    .changes.map(({ path, additions }) => [path.replace('/repo/', ''), additions]);
}

describe('own edits of a chat on an attached server', () => {
  it('leaves out only the edits that equal snapshots prove undone', async () => {
    const result = await readAttached(
      root(
        step(1, 'ab', 'own.js', 'g.js'),
        step(3, 'bc', 'shell.js'),
        step(5, 'ca', 'own.js', 'shell.js', 'g.js')
      )
    );

    expect(result.files).toEqual([]);
    expect(
      list(result, [
        message(1, ['write', 'own.js'], ['edit', 'g.js'], ['edit', '/other/kept.js']),
        message(5, ['bash']),
        message(8, ['edit', 'g.js']),
      ])
    ).toEqual([
      ['/other/kept.js', 1],
      ['g.js', 1],
    ]);
  });

  it('shows counts only for files that nothing else changed', async () => {
    const result = await readAttached(
      root(step(1, 'ab', 'own.js', 'mixed.js', 'kid.js'), step(3, 'bc', 'mixed.js')),
      { id: 'child', parentID: 'root', createdAt: 3, steps: [step(3, 'bc', 'kid.js')] }
    );

    expect(result.files).toEqual([
      { path: '/repo/own.js', ownSteps: [1] },
      { path: '/repo/mixed.js', ownSteps: [1, 3] },
      { path: '/repo/kid.js' },
    ]);
    expect(
      list(result, [
        message(1, ['edit', 'own.js'], ['edit', 'mixed.js'], ['edit', 'kid.js']),
        message(3, ['bash']),
      ])
    ).toEqual([
      ['own.js', 1],
      ['mixed.js', undefined],
      ['kid.js', undefined],
    ]);
  });

  describe('when a subagent changed the same file', () => {
    const parent = root(step(10, 'ab', 'shell.js'), step(20, 'bc', 'own.js'));
    const messages = [message(10, ['bash']), message(20, ['edit', 'own.js'])];
    const child = (createdAt: number): SessionStepRecord => ({
      id: 'child',
      parentID: 'root',
      createdAt,
      steps: [step(createdAt, 'cd', 'own.js')],
    });

    it('ignores a subagent behind a staged rewind, and one it started', async () => {
      const result = await readAttached({ ...parent, hiddenFrom: 40 }, child(50), {
        ...child(51),
        id: 'grandchild',
        parentID: 'child',
      });

      expect(result.truncated).toBeUndefined();
      expect(result.files).toContainEqual({ path: '/repo/own.js', ownSteps: [20] });
      expect(list(result, messages)).toContainEqual(['own.js', 1]);
    });

    it('keeps counting a visible subagent', async () => {
      const result = await readAttached(parent, child(20));

      expect(result.files).toContainEqual({ path: '/repo/own.js' });
      expect(list(result, messages)).toContainEqual(['own.js', undefined]);
    });
  });

  it('proves nothing when history is missing', async () => {
    const result = await readAttached({ ...root(step(1, 'ab', 'own.js')), unread: true });

    expect(result).toEqual({ applies: true, files: [{ path: '/repo/own.js' }], truncated: true });
  });
});
