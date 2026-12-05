/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-chained-type-assertions -- SAFETY: Fixtures are partial native messages that the projection validates. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionMessageInfo } from '@opencode/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STEP_FILES_TOOL } from '../shared/tool-normalization';
import type { UnknownRecord } from '../shared/type-utils';
import { projectV2Event } from './opencode-v2-events';
import { projectV2Message } from './opencode-v2-projection';
import {
  addV2StepFiles,
  createCommandMatcher,
  findV2StepPlacement,
  loadStepFileDetails,
  OpenCodeV2StepFiles,
} from './opencode-v2-step-files';
import { projectDeferredPart } from './message-content';

// oxlint-disable-next-line anti-slop/no-module-mocking -- Snapshot diagnostics must not create a real VS Code output channel in unit tests.
vi.mock('./logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const temporaryDirectories: string[] = [];
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const placement = { projectID: 'project', directory: '/work/repo' };

function shell(id: string, command: string, extra: UnknownRecord = {}) {
  return {
    type: 'tool',
    id,
    name: 'shell',
    time: { created: 1 },
    state: {
      status: 'completed',
      input: { command, ...extra },
      content: [{ type: 'text', text: '' }],
    },
  };
}

function step(
  content: unknown[],
  files: string[],
  providerID = 'claude-agent',
  snapshot: UnknownRecord = { start: 'a'.repeat(40), end: 'b'.repeat(40) }
): SessionMessageInfo {
  return {
    id: 'msg_1',
    type: 'assistant',
    agent: 'build',
    model: { providerID, id: 'opus' },
    time: { created: 1, completed: 9 },
    content,
    snapshot: { ...snapshot, files },
  } as unknown as SessionMessageInfo;
}

function stepFilesOf(parts: UnknownRecord[]) {
  const part = parts.find((candidate) => candidate.tool === STEP_FILES_TOOL);
  return (part?.state as { metadata: { stepFiles: UnknownRecord } } | undefined)?.metadata
    .stepFiles;
}

describe('createCommandMatcher', () => {
  const names = (command: string, path: string, directory = '/work/repo') =>
    createCommandMatcher({ command, directory })(path);

  it('matches paths that the command names, relative or absolute', () => {
    expect(names("sed -i 's/a/b/' src/a.ts", '/work/repo/src/a.ts')).toBe(true);
    expect(names("python3 -c \"open('src/a.ts','w')\"", '/work/repo/src/a.ts')).toBe(true);
    expect(names('cat > ./src/a.ts <<EOF', '/work/repo/src/a.ts')).toBe(true);
    expect(names('perl -pi -e 1 /work/repo/src/a.ts', '/work/repo/src/a.ts')).toBe(true);
    expect(names('git apply <<P\n--- a/src/a.ts\n+++ b/src/a.ts\nP', '/work/repo/src/a.ts')).toBe(
      true
    );
    expect(names('cd src && sed -i x a.ts', '/work/repo/src/a.ts')).toBe(true);
    expect(names('sed -i x src/a.ts.', '/work/repo/src/a.ts')).toBe(true);
  });

  it('does not match other files that contain the path', () => {
    expect(names('sed -i x src/a.tsx', '/work/repo/src/a.ts')).toBe(false);
    expect(names('cp src/a.ts.bak elsewhere', '/work/repo/src/a.ts')).toBe(false);
    expect(names('sed -i x lib/src/a.ts', '/work/repo/src/a.ts')).toBe(false);
    expect(names('sed -i x $ROOT/src/a.ts', '/work/repo/src/a.ts')).toBe(false);
    expect(names('npm run fmt', '/work/repo/src/a.ts')).toBe(false);
  });

  it('matches Windows paths in either separator and letter case', () => {
    expect(names('notepad .\\Src\\A.ts', 'C:/Repo/src/a.ts', 'C:/Repo')).toBe(true);
  });
});

describe('addV2StepFiles', () => {
  it('splits the recorded files after the step tools for claude-agent', () => {
    const message = step(
      [shell('call_1', 'sed -i x src/a.ts && python3 -c \'w("b")\'')],
      ['src/a.ts', 'src/b.ts', 'node_modules/x/index.js']
    );
    const projected = projectV2Message(message, 'ses_1', '/work/repo');
    addV2StepFiles(projected.parts, message, 'ses_1', placement);

    expect(projected.parts.map((part) => part.tool ?? part.type)).toEqual([
      'bash',
      STEP_FILES_TOOL,
    ]);
    expect(stepFilesOf(projected.parts)).toEqual({
      matched: [{ path: '/work/repo/src/a.ts' }],
      others: [{ path: '/work/repo/src/b.ts' }],
      otherCount: 1,
      snapshot: {
        projectID: 'project',
        checkout: '/work/repo',
        start: 'a'.repeat(40),
        end: 'b'.repeat(40),
      },
    });
  });

  it('leaves every other provider unchanged', () => {
    for (const providerID of ['openai', 'anthropic', 'claude-agent-local']) {
      const message = step([shell('call_1', 'sed -i x src/a.ts')], ['src/a.ts'], providerID);
      const projected = projectV2Message(message, 'ses_1', '/work/repo');
      const before = structuredClone(projected.parts);
      addV2StepFiles(projected.parts, message, 'ses_1', placement);
      expect(projected.parts).toEqual(before);
    }
  });

  it('needs a shell command, and omits files that edit tools already reported', () => {
    const edit = {
      type: 'tool',
      id: 'call_2',
      name: 'edit',
      time: { created: 1 },
      state: {
        status: 'completed',
        input: { path: 'src/a.ts', oldString: 'a', newString: 'b' },
        content: [{ type: 'text', text: '' }],
      },
    };
    const withoutShell = step([edit], ['src/a.ts']);
    const parts = projectV2Message(withoutShell, 'ses_1', '/work/repo').parts;
    addV2StepFiles(parts, withoutShell, 'ses_1', placement);
    expect(stepFilesOf(parts)).toBeUndefined();

    const both = step([edit, shell('call_1', 'npm test')], ['src/a.ts']);
    const bothParts = projectV2Message(both, 'ses_1', '/work/repo').parts;
    addV2StepFiles(bothParts, both, 'ses_1', placement);
    expect(stepFilesOf(bothParts)).toBeUndefined();
  });

  it('resolves recorded paths against the checkout of a subfolder session', () => {
    const message = step([shell('call_1', 'sed -i x a.ts')], ['packages/app/a.ts']);
    const parts = projectV2Message(message, 'ses_1', '/work/repo/packages/app').parts;
    addV2StepFiles(parts, message, 'ses_1', {
      ...placement,
      directory: '/work/repo/packages/app',
      subpath: 'packages/app',
    });
    expect(stepFilesOf(parts)?.matched).toEqual([{ path: '/work/repo/packages/app/a.ts' }]);
  });

  it('finds the folder of a message before a move, and nothing for an unknown one', () => {
    const moved = {
      id: 'msg_move',
      type: 'location-switched',
      location: { directory: '/work/next' },
      previous: { location: { directory: '/work/repo' }, projectID: 'project', subpath: 'x' },
    } as unknown as SessionMessageInfo;
    const current = { directory: '/work/next', projectID: 'project' };
    expect(findV2StepPlacement('/work/repo', current, [moved])?.subpath).toBe('x');
    expect(findV2StepPlacement('/elsewhere', current, [moved])).toBeUndefined();
  });

  it('sends only paths to the transcript and loads nothing without snapshots', () => {
    const message = step([shell('call_1', 'sed -i x src/a.ts')], ['src/a.ts']);
    const parts = projectV2Message(message, 'ses_1', '/work/repo').parts;
    addV2StepFiles(parts, message, 'ses_1', placement);
    const summary = projectDeferredPart(parts.at(-1)!, '/work/repo');
    expect(summary.deferred).toContain('/part/msg_1%3Astep-files');
    expect(JSON.stringify(summary)).not.toContain('snapshot');

    const without = step([shell('call_1', 'sed -i x src/a.ts')], ['src/a.ts'], 'claude-agent', {});
    const withoutParts = projectV2Message(without, 'ses_1', '/work/repo').parts;
    addV2StepFiles(withoutParts, without, 'ses_1', placement);
    expect(projectDeferredPart(withoutParts.at(-1)!, '/work/repo').deferred).toBeUndefined();
  });
});

describe('live step files', () => {
  const events = (
    tracker: OpenCodeV2StepFiles,
    providerID: string,
    command = 'sed -i x src/a.ts'
  ) => {
    const base = { sessionID: 'ses_1', assistantMessageID: 'msg_1' };
    const sequence: Array<[string, UnknownRecord]> = [
      [
        'session.step.started',
        { ...base, model: { providerID, id: 'opus' }, snapshot: 'a'.repeat(40) },
      ],
      ['session.tool.input.started', { ...base, id: 'call_1', name: 'shell' }],
      ['session.tool.called', { ...base, id: 'call_1', input: { command } }],
      ['session.tool.success', { ...base, id: 'call_1', metadata: {} }],
    ];
    for (const [type, data] of sequence) tracker.observe(type, data, 5);
    const ended = {
      id: 'evt_9',
      type: 'session.step.ended',
      created: 9,
      data: { ...base, finish: 'tool-calls', snapshot: 'b'.repeat(40), files: ['src/a.ts'] },
    };
    tracker.observe('session.step.ended', ended.data, ended.created);
    return projectV2Event(ended, {
      takeStepFiles: (messageID) => tracker.takeFinished(messageID),
    }) as UnknownRecord[];
  };

  it('publishes the files before the step-end event for claude-agent', () => {
    const tracker = new OpenCodeV2StepFiles();
    tracker.setPlacement('ses_1', placement);
    const projected = events(tracker, 'claude-agent');
    expect(projected.map((event) => event.type)).toEqual([
      'message.part.updated',
      'session.next.step.ended',
    ]);
    const part = (projected[0]!.properties as { part: UnknownRecord }).part;
    expect(part).toMatchObject({ id: 'msg_1:step-files', tool: STEP_FILES_TOOL });
    expect(stepFilesOf([part])).toMatchObject({
      matched: [{ path: '/work/repo/src/a.ts' }],
      snapshot: { start: 'a'.repeat(40), end: 'b'.repeat(40) },
    });
    expect(tracker.takeFinished('msg_1')).toBeNull();
  });

  it('does not track or add anything for other providers', () => {
    const tracker = new OpenCodeV2StepFiles();
    tracker.setPlacement('ses_1', placement);
    const projected = events(tracker, 'openai');
    expect(projected.map((event) => event.type)).toEqual(['session.next.step.ended']);
  });

  it('waits for history when the session folder is unknown', () => {
    const projected = events(new OpenCodeV2StepFiles(), 'claude-agent');
    expect(projected.map((event) => event.type)).toEqual(['session.next.step.ended']);
  });
});

describe('loadStepFileDetails', { timeout: 30_000 }, () => {
  it('adds status, line counts, and patches from the step snapshots', async () => {
    const data = mkdtempSync(join(tmpdir(), 'varro-step-diff-'));
    temporaryDirectories.push(data);
    const checkout = join(data, 'repo');
    mkdirSync(checkout);
    const hash = createHash('sha1').update(realpathSync.native(checkout)).digest('hex');
    const gitDirectory = join(data, 'snapshot', 'project', hash);
    mkdirSync(gitDirectory, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync('git', [`--git-dir=${gitDirectory}`, `--work-tree=${checkout}`, ...args], {
        cwd: checkout,
        encoding: 'utf8',
      }).trim();
    git('init', '--quiet');
    writeFileSync(join(checkout, 'a.ts'), 'one\ntwo\n');
    writeFileSync(join(checkout, 'b.ts'), 'same\n');
    git('add', '--all');
    const start = git('write-tree');
    writeFileSync(join(checkout, 'a.ts'), 'one\nchanged\nthree\n');
    writeFileSync(join(checkout, 'c.ts'), 'new\n');
    git('add', '--all');
    const end = git('write-tree');
    const root = checkout.replaceAll('\\', '/');
    const part = {
      id: 'msg_1:step-files',
      type: 'tool',
      tool: STEP_FILES_TOOL,
      state: {
        status: 'completed',
        metadata: {
          stepFiles: {
            matched: [{ path: `${root}/a.ts` }, { path: `${root}/b.ts` }],
            others: [{ path: `${root}/c.ts` }],
            otherCount: 1,
            snapshot: { projectID: 'project', checkout: root, start, end },
          },
        },
      },
    };

    const loaded = stepFilesOf([await loadStepFileDetails(part, data)]) as {
      matched: UnknownRecord[];
      others: UnknownRecord[];
    };
    expect(loaded.matched[0]).toMatchObject({
      path: `${root}/a.ts`,
      status: 'edited',
      additions: 2,
      deletions: 1,
    });
    expect(loaded.matched[0]!.patch).toMatch(/^diff --git a\/a\.ts b\/a\.ts\n[\s\S]*\+changed\n/);
    // Recorded, but unchanged by the end of the step.
    expect(loaded.matched[1]).toEqual({ path: `${root}/b.ts` });
    expect(loaded.others[0]).toMatchObject({ path: `${root}/c.ts`, status: 'added' });
    expect(JSON.stringify(loaded)).not.toContain('snapshot');

    // Without the store, such as on a remote server, the paths stay.
    const remote = stepFilesOf([await loadStepFileDetails(part, null)]);
    expect(remote?.matched).toEqual([{ path: `${root}/a.ts` }, { path: `${root}/b.ts` }]);
  });
});
