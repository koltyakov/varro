/* oxlint-disable anti-slop/no-module-mocking -- The logger creates a VS Code output channel when it is imported. */
import type { SessionMessageInfo } from '@opencode/client';
import { describe, expect, it, vi } from 'vitest';
import { MessageFileChangeScan } from '../shared/tool-file-change';
import { projectV2Message } from './opencode-v2-projection';
import { resolveMessageDirectories } from './session-placement';
import { addOwnSteps } from './session-own-steps';
import { combineSessionStepFiles, readV2SessionStepRecord } from './session-step-files';

vi.mock('./logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

type ScannedMessage = Parameters<typeof MessageFileChangeScan.scan>[0][number];

/** One completed native step with an edit, and optionally a shell call that makes step files apply. */
function step(at: number, file: string, additions: number, shell = false): SessionMessageInfo {
  const time = { created: at, completed: at + 0.5 };
  return {
    id: String(at),
    type: 'assistant',
    agent: 'build',
    model: { providerID: 'openai', id: 'model' },
    time,
    content: [
      {
        type: 'tool',
        id: `edit-${at}`,
        name: 'edit',
        time: { created: at, ran: at, completed: at + 0.5 },
        state: {
          status: 'completed',
          input: { path: file, oldString: 'a', newString: 'b' },
          content: [{ type: 'text', text: 'Edit applied successfully.' }],
          metadata: { files: [{ file, patch: '', status: 'modified', additions, deletions: 1 }] },
        },
      },
      ...(shell
        ? [
            {
              type: 'tool' as const,
              id: `shell-${at}`,
              name: 'shell',
              time: { created: at },
              state: { status: 'streaming' as const, input: '' },
            },
          ]
        : []),
    ],
    snapshot: { start: `start-${at}`, end: `end-${at}`, files: [file] },
  };
}

function move(at: number, previous?: string): SessionMessageInfo {
  const message: Extract<SessionMessageInfo, { type: 'location-switched' }> = {
    id: String(at),
    type: 'location-switched',
    time: { created: at },
    location: { directory: '/new' },
  };
  if (previous) message.previous = { location: { directory: previous } };
  return message;
}

/** Reads, combines, projects and scans `pages` (newest first) like the Files panel does. */
async function listFiles(
  pages: SessionMessageInfo[][],
  projection: 'historical' | 'current',
  fork: { forkID?: string; createdAt?: number } = {}
) {
  const record = await readV2SessionStepRecord(
    { id: 'root', projectID: 'project', directory: '/new', ...fork },
    async (cursor) => {
      const index = Number(cursor ?? 0);
      return {
        data: pages[index]!,
        cursor: index + 1 < pages.length ? { next: String(index + 1) } : {},
      };
    }
  );
  // The snapshots are not on this host, so nothing is covered.
  const records = [record];
  const result = addOwnSteps('root', records, await combineSessionStepFiles('root', records, null));
  expect(result.covered).toBeUndefined();

  const messages = pages.flat();
  const directories = resolveMessageDirectories(messages, '/new');
  const entries = messages
    .filter((message) => message.type === 'assistant')
    .toReversed()
    .map((message): ScannedMessage => {
      const directory = projection === 'current' ? '/new' : directories.get(message.id);
      // The webview receives the projection as JSON.
      return JSON.parse(JSON.stringify(projectV2Message(message, 'root', directory)));
    });
  const { changes, truncated } = MessageFileChangeScan.scan(
    entries,
    100,
    '/new',
    result.applies ? MessageFileChangeScan.fromStepFiles(result, 100, '/new') : undefined,
    { directory: '/new', includeWorkspaceChanges: result.applies, placements: result.placements }
  ).finish();
  return {
    rows: changes
      .map(({ path, additions }) => [path.startsWith('/') ? path : `/new/${path}`, additions])
      .toSorted(([a], [b]) => String(a).localeCompare(String(b))),
    truncated: truncated || result.truncated === true,
  };
}

describe.each(['historical', 'current'] as const)(
  'files of a moved chat with the %s folder on its messages',
  (projection) => {
    describe.each([true, false])('when it ran a shell command: %s', (shell) => {
      it.each([
        ['on one page', (entries: SessionMessageInfo[]) => [entries]],
        ['across pages', (entries: SessionMessageInfo[]) => entries.map((entry) => [entry])],
      ])('keeps old edits in the old checkout %s', async (_name, paginate) => {
        const history = [
          step(5, 'a.ts', 1, shell),
          move(4, '/old'),
          step(3, 'a.ts', 3),
          step(2, 'formerly.txt', 2),
        ];

        await expect(listFiles(paginate(history), projection)).resolves.toEqual({
          rows: [
            // The shell command in this step can also have changed the file.
            ['/new/a.ts', shell ? undefined : 1],
            ['/old/a.ts', 3],
            ['/old/formerly.txt', 2],
          ],
          truncated: false,
        });
      });

      it('does not guess where an edit ran when the move did not record it', async () => {
        await expect(
          listFiles([[step(5, 'a.ts', 1, shell), move(4), step(3, 'a.ts', 3)]], projection)
        ).resolves.toEqual({ rows: [['/new/a.ts', shell ? undefined : 1]], truncated: true });
      });
    });
  }
);

it.each(['historical', 'current'] as const)(
  'opens the files of a fork in its own folder and copied files in theirs with the %s folder',
  async (projection) => {
    const copied = (message: SessionMessageInfo, position: number) => ({
      ...message,
      id: `msg_fork_${position}`,
    });
    // The source moved from /first to /middle, then to /new after the copied messages.
    const sourceMove = { ...move(10, '/first'), location: { directory: '/middle' } };
    const history = [
      step(101, 'own.ts', 3),
      copied(step(20, 'copied.ts', 2), 2),
      copied(sourceMove, 1),
      copied(step(5, 'own.ts', 1), 0),
    ];

    await expect(
      listFiles([history], projection, { forkID: 'source', createdAt: 100 })
    ).resolves.toEqual({
      rows: [
        ['/first/own.ts', 1],
        ['/middle/copied.ts', 2],
        ['/new/own.ts', 3],
      ],
      truncated: false,
    });
  }
);
