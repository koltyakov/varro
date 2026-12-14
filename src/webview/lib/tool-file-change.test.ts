import { describe, expect, it } from 'vitest';
import type { Part, ToolPart, ToolState } from '../types';
import {
  getBoundedMessageFileChanges,
  getDiffFileChanges,
  getStepFileChanges,
  getToolChangePath,
  getToolFileChange,
  getToolFileChanges,
  getToolFileChangeSignature,
  getToolReadPath,
  isToolFileRead,
  MessageFileChangeScan,
} from './tool-file-change';
import type { UnknownRecord } from '../../shared/type-utils';
import type { SessionStepFile, SessionStepFiles } from '../../shared/protocol';
import { STEP_FILES_TOOL } from './tool-normalization';

function toolPart(tool: string, state: ToolState): Part {
  // SAFETY: The fixture provides the Part fields read by this statement.
  return {
    id: `part-${tool}`,
    sessionID: 'session-1',
    messageID: 'message-1',
    type: 'tool',
    callID: `call-${tool}`,
    tool,
    state,
  } as Part;
}

function completedState(
  input: UnknownRecord = {},
  overrides: Partial<Extract<ToolState, { status: 'completed' }>> = {}
): Extract<ToolState, { status: 'completed' }> {
  return {
    status: 'completed',
    input,
    output: '',
    title: '',
    metadata: {},
    time: { start: 0, end: 1 },
    ...overrides,
  };
}

describe('tool file change helpers', () => {
  it('reads recorded step files, with details when loaded, and keeps them out of the scan', () => {
    const state = completedState(
      {},
      {
        metadata: {
          stepFiles: {
            matched: [
              {
                path: '/w/a.ts',
                status: 'added',
                additions: 2,
                deletions: 0,
                patch: '@@ -0,0 +1,2 @@',
              },
            ],
            others: [{ path: '/w/b.ts' }],
            otherCount: 3,
          },
        },
      }
    );
    expect(getStepFileChanges(STEP_FILES_TOOL, state)).toMatchObject({
      matched: [{ path: '/w/a.ts', kind: 'added', additions: 2, patch: '@@ -0,0 +1,2 @@' }],
      others: [{ path: '/w/b.ts', kind: 'edited' }],
      otherCount: 3,
    });
    expect(getStepFileChanges('bash', state)).toBeNull();
    expect(getToolFileChanges(STEP_FILES_TOOL, state).map((change) => change.path)).toEqual([
      '/w/a.ts',
    ]);
    expect(
      MessageFileChangeScan.scan(
        [{ info: { time: { created: 1 } }, parts: [toolPart(STEP_FILES_TOOL, state)] }],
        100,
        '/w'
      ).finish().changes
    ).toEqual([]);
  });

  it('detects file read tools and extracts read paths', () => {
    expect(isToolFileRead(' read ')).toBe(true);
    expect(isToolFileRead('functions.file_read')).toBe(true);
    expect(isToolFileRead('bash')).toBe(false);
    expect(
      getToolReadPath('file_read', {
        status: 'pending',
        input: { filePath: 'src/app.ts' },
        raw: '',
      })
    ).toBe('src/app.ts');
    expect(
      getToolReadPath('functions.file_read', {
        status: 'pending',
        input: { filePath: 'src/namespaced.ts' },
        raw: '',
      })
    ).toBe('src/namespaced.ts');
    expect(
      getToolReadPath('bash', { status: 'pending', input: { filePath: 'src/app.ts' }, raw: '' })
    ).toBeNull();
  });

  it('infers added, removed, and edited changes from tool names and metadata', () => {
    expect(getToolFileChange('create', completedState({ path: 'src/new.ts' }))).toEqual({
      kind: 'added',
      path: 'src/new.ts',
      dedupeKey: 'added:src/new.ts',
    });

    expect(
      getToolFileChange('functions.file_write', completedState({ filePath: 'src/namespaced.ts' }))
    ).toEqual({
      kind: 'edited',
      path: 'src/namespaced.ts',
      dedupeKey: 'edited:src/namespaced.ts',
    });

    expect(
      getToolFileChange(
        'delete',
        completedState({ file_path: 'src/old.ts' }, { metadata: { status: 'deleted' } })
      )
    ).toEqual({
      kind: 'removed',
      path: 'src/old.ts',
      dedupeKey: 'removed:src/old.ts',
    });

    expect(
      getToolFileChange(
        'custom_tool',
        completedState({ filename: 'src/app.ts' }, { title: 'Modified src/app.ts' })
      )
    ).toEqual({
      kind: 'edited',
      path: 'src/app.ts',
      dedupeKey: 'edited:src/app.ts',
    });
  });

  it('retains edit input content for inline rendering', () => {
    expect(
      getToolFileChange(
        'edit',
        completedState({
          filePath: 'src/app.ts',
          oldString: 'const value = 1;',
          newString: 'const value = 2;',
        })
      )
    ).toEqual({
      kind: 'edited',
      path: 'src/app.ts',
      before: 'const value = 1;',
      after: 'const value = 2;',
      dedupeKey: 'edited:src/app.ts',
    });
  });

  it('extracts nested OpenCode edit diff metadata', () => {
    expect(
      getToolFileChange(
        'edit',
        completedState(
          {
            filePath: 'src/app.ts',
            oldString: 'const value = 1;',
            newString: 'const value = 2;',
          },
          {
            metadata: {
              diff: 'rendered diff',
              filediff: {
                file: 'src/app.ts',
                patch: '@@ -1 +1 @@\n-const value = 1;\n+const value = 2;',
                additions: 1,
                deletions: 1,
              },
            },
          }
        )
      )
    ).toEqual({
      kind: 'edited',
      path: 'src/app.ts',
      before: 'const value = 1;',
      after: 'const value = 2;',
      patch: '@@ -1 +1 @@\n-const value = 1;\n+const value = 2;',
      additions: 1,
      deletions: 1,
      dedupeKey: 'edited:src/app.ts',
    });
  });

  it('detects moves from explicit paths or titles', () => {
    expect(
      getToolFileChange('rename', completedState({ fromPath: 'src/old.ts', toPath: 'src/new.ts' }))
    ).toEqual({
      kind: 'moved',
      path: 'src/new.ts',
      fromPath: 'src/old.ts',
      toPath: 'src/new.ts',
      dedupeKey: 'moved:src/old.ts->src/new.ts',
    });

    expect(
      getToolFileChange('tool', completedState({}, { title: 'Moved `src/old.ts` -> `src/new.ts`' }))
    ).toEqual({
      kind: 'moved',
      path: 'src/new.ts',
      fromPath: 'src/old.ts',
      toPath: 'src/new.ts',
      dedupeKey: 'moved:src/old.ts->src/new.ts',
    });
  });

  it('extracts OpenCode write metadata paths', () => {
    expect(
      getToolFileChange(
        'write',
        completedState(
          {},
          { metadata: { filepath: '/repo/src/app.ts', additions: 4, deletions: 1 } }
        )
      )
    ).toEqual({
      kind: 'edited',
      path: '/repo/src/app.ts',
      additions: 4,
      deletions: 1,
      dedupeKey: 'edited:/repo/src/app.ts',
    });
  });

  it('extracts multi-file apply_patch metadata', () => {
    const state = completedState(
      {},
      {
        metadata: {
          files: [
            {
              type: 'add',
              filePath: '/repo/src/new.ts',
              relativePath: 'src/new.ts',
              additions: 2,
              deletions: 0,
              patch: '@@ -0,0 +1,2 @@\n+one\n+two',
            },
            {
              type: 'update',
              filePath: '/repo/src/app.ts',
              relativePath: 'src/app.ts',
              additions: 3,
              deletions: 1,
              patch: '@@ -1 +1 @@\n-old\n+new',
            },
            {
              type: 'move',
              filePath: '/repo/src/old.ts',
              movePath: '/repo/src/renamed.ts',
              relativePath: 'src/renamed.ts',
              additions: 0,
              deletions: 0,
            },
          ],
        },
      }
    );

    expect(getToolFileChanges('apply_patch', state)).toEqual([
      {
        kind: 'added',
        path: 'src/new.ts',
        additions: 2,
        deletions: 0,
        patch: '@@ -0,0 +1,2 @@\n+one\n+two',
        dedupeKey: 'added:src/new.ts',
      },
      {
        kind: 'edited',
        path: 'src/app.ts',
        additions: 3,
        deletions: 1,
        patch: '@@ -1 +1 @@\n-old\n+new',
        dedupeKey: 'edited:src/app.ts',
      },
      {
        kind: 'moved',
        path: '/repo/src/renamed.ts',
        fromPath: '/repo/src/old.ts',
        toPath: '/repo/src/renamed.ts',
        additions: 0,
        deletions: 0,
        dedupeKey: 'moved:/repo/src/old.ts->/repo/src/renamed.ts',
      },
    ]);
    expect(getToolFileChangeSignature('apply_patch', state)).toBe(
      'added:src/new.ts|edited:src/app.ts|moved:/repo/src/old.ts->/repo/src/renamed.ts'
    );
  });

  it('extracts apply_patch file changes from running patch input', () => {
    const state: ToolState = {
      status: 'running',
      input: {
        patchText: `*** Begin Patch
*** Add File: src/new.ts
+export const value = true;
*** Update File: src/app.ts
@@
-old
+new
*** Update File: src/old.ts
*** Move to: src/renamed.ts
@@
-old
+new
*** Delete File: src/gone.ts
*** End Patch`,
      },
      title: 'apply_patch',
      metadata: {},
      time: { start: 0 },
    };

    expect(getToolFileChanges('functions.apply_patch', state)).toEqual([
      {
        kind: 'added',
        path: 'src/new.ts',
        patch: '+export const value = true;',
        patchFormat: 'headerless',
        additions: 1,
        deletions: 0,
        dedupeKey: 'added:src/new.ts',
      },
      {
        kind: 'edited',
        path: 'src/app.ts',
        patch: '@@\n-old\n+new',
        patchFormat: 'headerless',
        additions: 1,
        deletions: 1,
        dedupeKey: 'edited:src/app.ts',
      },
      {
        kind: 'moved',
        path: 'src/renamed.ts',
        fromPath: 'src/old.ts',
        toPath: 'src/renamed.ts',
        patch: '@@\n-old\n+new',
        patchFormat: 'headerless',
        additions: 1,
        deletions: 1,
        dedupeKey: 'moved:src/old.ts->src/renamed.ts',
      },
      {
        kind: 'removed',
        path: 'src/gone.ts',
        additions: 0,
        deletions: 0,
        dedupeKey: 'removed:src/gone.ts',
      },
    ]);
  });

  it('merges completed apply_patch metadata with input patches by path', () => {
    const state = completedState(
      {
        patchText: `*** Begin Patch
*** Update File: src/app.ts
@@
-old
+new
*** Update File: src/old.ts
*** Move to: src/renamed.ts
@@
-before
+after
*** Add File: src/input-only.ts
+export const inputOnly = true;
*** End Patch`,
      },
      {
        metadata: {
          files: [
            {
              type: 'update',
              filePath: '/repo/src/app.ts',
              relativePath: 'src/app.ts',
              additions: 1,
              deletions: 1,
              patch: '--- a/src/app.ts\n+++ b/src/app.ts',
            },
            {
              type: 'move',
              filePath: '/repo/src/old.ts',
              movePath: '/repo/src/renamed.ts',
              additions: 0,
              deletions: 0,
            },
          ],
        },
      }
    );

    expect(getToolFileChanges('apply_patch', state)).toEqual([
      {
        kind: 'edited',
        path: 'src/app.ts',
        patch: '@@\n-old\n+new',
        patchFormat: 'headerless',
        additions: 1,
        deletions: 1,
        dedupeKey: 'edited:src/app.ts',
      },
      {
        kind: 'moved',
        path: '/repo/src/renamed.ts',
        fromPath: '/repo/src/old.ts',
        toPath: '/repo/src/renamed.ts',
        patch: '@@\n-before\n+after',
        patchFormat: 'headerless',
        additions: 0,
        deletions: 0,
        dedupeKey: 'moved:/repo/src/old.ts->/repo/src/renamed.ts',
      },
      {
        kind: 'added',
        path: 'src/input-only.ts',
        patch: '+export const inputOnly = true;',
        patchFormat: 'headerless',
        additions: 1,
        deletions: 0,
        dedupeKey: 'added:src/input-only.ts',
      },
    ]);
  });

  it('keeps path-only apply_patch metadata without classifying generic file metadata as edits', () => {
    expect(
      getToolFileChanges(
        'apply_patch',
        completedState(
          {},
          {
            metadata: {
              files: [{ relativePath: 'assets/data.bin', additions: 0, deletions: 0 }],
            },
          }
        )
      )
    ).toEqual([
      {
        kind: 'edited',
        path: 'assets/data.bin',
        additions: 0,
        deletions: 0,
        dedupeKey: 'edited:assets/data.bin',
      },
    ]);

    expect(
      getToolFileChanges(
        'search',
        completedState(
          {},
          {
            metadata: {
              files: [{ type: 'file', filePath: '/repo/src/app.ts', relativePath: 'src/app.ts' }],
            },
          }
        )
      )
    ).toEqual([]);
  });

  it('merges source-path metadata with an input move destination', () => {
    const state = completedState(
      {
        patchText: `*** Begin Patch
*** Update File: src/old.ts
*** Move to: src/new.ts
@@
-old
+new
*** End Patch`,
      },
      {
        metadata: {
          files: [{ type: 'update', relativePath: 'src/old.ts', additions: 1, deletions: 1 }],
        },
      }
    );

    expect(getToolFileChanges('apply_patch', state)).toEqual([
      {
        kind: 'moved',
        path: 'src/new.ts',
        fromPath: 'src/old.ts',
        toPath: 'src/new.ts',
        patch: '@@\n-old\n+new',
        patchFormat: 'headerless',
        additions: 1,
        deletions: 1,
        dedupeKey: 'moved:src/old.ts->src/new.ts',
      },
    ]);
  });

  it('matches metadata one-to-one without merging a move source with a separate add', () => {
    const state = completedState(
      {
        patchText: `*** Begin Patch
*** Add File: src/a.ts
+replacement
*** Update File: src/a.ts
*** Move to: src/b.ts
@@
-original
+moved
*** End Patch`,
      },
      {
        metadata: {
          files: [
            {
              type: 'move',
              filePath: 'src/a.ts',
              movePath: 'src/b.ts',
              additions: 1,
              deletions: 1,
            },
            { type: 'add', relativePath: 'src/a.ts', additions: 1, deletions: 0 },
          ],
        },
      }
    );

    expect(getToolFileChanges('apply_patch', state)).toEqual([
      {
        kind: 'moved',
        path: 'src/b.ts',
        fromPath: 'src/a.ts',
        toPath: 'src/b.ts',
        patch: '@@\n-original\n+moved',
        patchFormat: 'headerless',
        additions: 1,
        deletions: 1,
        dedupeKey: 'moved:src/a.ts->src/b.ts',
      },
      {
        kind: 'added',
        path: 'src/a.ts',
        patch: '+replacement',
        patchFormat: 'headerless',
        additions: 1,
        deletions: 0,
        dedupeKey: 'added:src/a.ts',
      },
    ]);
  });

  it('lets explicit add and delete input kinds override untyped metadata fallbacks', () => {
    const state = completedState(
      {
        patchText: `*** Begin Patch
*** Add File: src/new.ts
+new
*** Delete File: src/gone.ts
-gone
*** End Patch`,
      },
      {
        metadata: {
          files: [
            { relativePath: 'src/new.ts', additions: 1, deletions: 0 },
            { relativePath: 'src/gone.ts', additions: 0, deletions: 1 },
          ],
        },
      }
    );

    expect(
      getToolFileChanges('apply_patch', state).map(({ kind, path }) => ({ kind, path }))
    ).toEqual([
      { kind: 'added', path: 'src/new.ts' },
      { kind: 'removed', path: 'src/gone.ts' },
    ]);
  });

  it('bounds model patch bytes and emits one explicit overflow summary', () => {
    const state: ToolState = {
      status: 'running',
      input: {
        patchText: `*** Begin Patch\n*** Add File: src/large.ts\n+${'x'.repeat(1_100_000)}\n*** Add File: src/unscanned.ts\n+late`,
      },
      title: 'apply_patch',
      metadata: {},
      time: { start: 0 },
    };

    const changes = getToolFileChanges('apply_patch', state);
    expect(changes).toHaveLength(2);
    expect(changes[0]).toMatchObject({
      kind: 'added',
      path: 'src/large.ts',
      previewStatus: 'truncated',
    });
    expect(changes[0]?.patch).toBeUndefined();
    expect(changes[1]).toMatchObject({
      isSummary: true,
      previewStatus: 'truncated',
    });
    expect(changes[1]?.previewMessage).toContain('1 MB input limit');
  });

  it('shares metadata preview budgets without hiding a valid input patch fallback', () => {
    const largePatch = `@@\n+${'x'.repeat(300 * 1024)}`;
    const metadataOnly = getToolFileChanges(
      'apply_patch',
      completedState(
        {},
        {
          metadata: {
            files: Array.from({ length: 3 }, (_, index) => ({
              type: 'update',
              relativePath: `src/metadata-${index}.ts`,
              patch: largePatch,
            })),
          },
        }
      )
    );

    expect(metadataOnly).toHaveLength(3);
    expect(metadataOnly.every((change) => change.patch === undefined)).toBe(true);
    expect(metadataOnly.every((change) => change.previewStatus === 'truncated')).toBe(true);
    expect(metadataOnly[2]?.previewMessage).toContain('total inline patch content limit');

    const merged = getToolFileChanges(
      'apply_patch',
      completedState(
        {
          patchText: `*** Begin Patch
*** Update File: src/app.ts
@@
-old
+new
*** End Patch`,
        },
        {
          metadata: {
            files: [{ type: 'update', relativePath: 'src/app.ts', patch: largePatch }],
          },
        }
      )
    );
    expect(merged[0]).toMatchObject({ path: 'src/app.ts', patch: '@@\n-old\n+new' });
    expect(merged[0]?.previewStatus).toBeUndefined();
  });

  it('keeps truncated input state when its patch replaces metadata context', () => {
    const merged = getToolFileChanges(
      'apply_patch',
      completedState(
        {
          patchText: `*** Begin Patch
*** Update File: src/app.ts
@@
-old
+${'x'.repeat(300 * 1024)}
*** End Patch`,
        },
        {
          metadata: {
            files: [
              {
                type: 'update',
                relativePath: 'src/app.ts',
                patch: '@@ -1 +1 @@\n context only',
                before: 'old',
                after: 'new',
              },
            ],
          },
        }
      )
    );

    expect(merged[0]).toMatchObject({
      path: 'src/app.ts',
      patch: '@@\n-old',
      before: 'old',
      after: 'new',
      previewStatus: 'truncated',
    });
    expect(merged[0]?.previewMessage).toContain('file patch section exceeds');
  });

  it.each([
    { source: 'metadata', metadataCount: 65, patchCount: 0, patchStart: 0 },
    { source: 'patch input', metadataCount: 0, patchCount: 65, patchStart: 0 },
    { source: 'both sources', metadataCount: 65, patchCount: 65, patchStart: 0 },
    { source: 'merged file count', metadataCount: 40, patchCount: 40, patchStart: 40 },
  ])(
    'shows one file-edit omission warning for $source',
    ({ metadataCount, patchCount, patchStart }) => {
      const changes = getToolFileChanges(
        'apply_patch',
        completedState(
          {
            patchText: [
              '*** Begin Patch',
              ...Array.from(
                { length: patchCount },
                (_, index) => `*** Add File: src/file-${patchStart + index}.ts\n+line ${index}`
              ),
              '*** End Patch',
            ].join('\n'),
          },
          {
            metadata: {
              files: Array.from({ length: metadataCount }, (_, index) => ({
                type: 'add',
                relativePath: `src/file-${index}.ts`,
              })),
            },
          }
        )
      );

      expect(changes.filter((change) => !change.isSummary)).toHaveLength(64);
      expect(changes.filter((change) => change.isSummary)).toEqual([
        expect.objectContaining({
          previewStatus: 'truncated',
          previewMessage: 'Additional file edits were omitted after 64 files',
        }),
      ]);
    }
  );

  it('caps file count and total stored section work', () => {
    const manyFilesPatch = [
      '*** Begin Patch',
      ...Array.from(
        { length: 70 },
        (_, index) => `*** Add File: src/file-${index}.ts\n+line ${index}`
      ),
      '*** End Patch',
    ].join('\n');
    const manyFiles = getToolFileChanges('apply_patch', {
      status: 'running',
      input: { patchText: manyFilesPatch },
      title: 'apply_patch',
      metadata: {},
      time: { start: 0 },
    });

    expect(manyFiles.filter((change) => !change.isSummary)).toHaveLength(64);
    expect(manyFiles.at(-1)).toMatchObject({ isSummary: true, previewStatus: 'truncated' });
    expect(manyFiles.at(-1)?.previewMessage).toContain('after 64 files');

    const oversizedSection = getToolFileChanges('apply_patch', {
      status: 'running',
      input: {
        patchText: [
          '*** Begin Patch',
          '*** Add File: src/oversized-section.ts',
          ...Array.from({ length: 2_100 }, (_, index) => `+line ${index}`),
          '*** Add File: src/after-section.ts',
          '+after',
          '*** End Patch',
        ].join('\n'),
      },
      title: 'apply_patch',
      metadata: {},
      time: { start: 0 },
    });

    expect(oversizedSection).toHaveLength(2);
    expect(oversizedSection[0]).toMatchObject({
      path: 'src/oversized-section.ts',
      previewStatus: 'truncated',
    });
    expect(oversizedSection[0]?.previewMessage).toContain('file patch section exceeds');
    expect(oversizedSection[1]).toMatchObject({
      path: 'src/after-section.ts',
      patch: '+after',
    });

    const sectionLines = Array.from({ length: 1_200 }, (_, index) => `+line ${index}`).join('\n');
    const storedWork = getToolFileChanges('apply_patch', {
      status: 'running',
      input: {
        patchText: [
          '*** Begin Patch',
          ...Array.from(
            { length: 4 },
            (_, index) => `*** Add File: src/section-${index}.ts\n${sectionLines}`
          ),
          '*** End Patch',
        ].join('\n'),
      },
      title: 'apply_patch',
      metadata: {},
      time: { start: 0 },
    });

    expect(storedWork).toHaveLength(4);
    expect(storedWork[3]).toMatchObject({
      path: 'src/section-3.ts',
      previewStatus: 'truncated',
    });
    expect(storedWork[3]?.previewMessage).toContain('total inline patch content limit');
  });

  it('does not treat a truncation summary as a singular file change', () => {
    const createSummaryOnlyState = () =>
      completedState(
        {},
        {
          metadata: {
            files: Array.from({ length: 65 }, () => ({})),
          },
        }
      );
    const directState = createSummaryOnlyState();
    const pluralFirstState = createSummaryOnlyState();

    expect(getToolFileChange('apply_patch', directState)).toBeNull();
    expect(getToolFileChanges('apply_patch', pluralFirstState)).toEqual([
      expect.objectContaining({ isSummary: true, previewStatus: 'truncated' }),
    ]);
    expect(getToolFileChange('apply_patch', pluralFirstState)).toBeNull();
  });

  it('returns null when there is no recognizable file change', () => {
    expect(getToolFileChange('bash', completedState({ command: 'pwd' }))).toBeNull();
    expect(getToolFileChange('tool', completedState({}, { title: 'Updated value' }))).toBeNull();
  });

  it('does not mistake URLs or plain dotted strings for file paths', () => {
    expect(
      getToolFileChange('tool', completedState({}, { title: 'Updated https://example.com' }))
    ).toBeNull();
    expect(
      getToolFileChange('tool', completedState({}, { title: 'Updated example.com' }))
    ).toBeNull();
  });

  it('does not mistake edit words in read paths or search titles for file changes', () => {
    expect(
      getToolFileChanges(
        'read',
        completedState(
          { filePath: 'src/webview/lib/message-edit-state.ts' },
          { title: 'src/webview/lib/message-edit-state.ts' }
        )
      )
    ).toEqual([]);

    expect(
      getToolFileChanges(
        'grep',
        completedState(
          { path: 'src/webview/components', pattern: 'Editing message|editing-message' },
          { title: 'Editing message|editing-message' }
        )
      )
    ).toEqual([]);
  });

  it('reuses cached results for the same tool state object', () => {
    const state = completedState({ path: 'src/app.ts' }, { title: 'Edited src/app.ts' });
    const first = getToolFileChange('edit', state);
    const second = getToolFileChange('edit', state);
    expect(second).toBe(first);
  });

  it('extracts the change path from tool parts', () => {
    const part: ToolPart = {
      id: 'part-1',
      sessionID: 'session-1',
      messageID: 'message-1',
      type: 'tool',
      callID: 'call-1',
      tool: 'edit',
      state: completedState({ path: 'src/app.ts' }),
    };

    expect(getToolChangePath(part)).toBe('src/app.ts');
  });

  it('collects deduplicated file changes across messages including diff summaries', () => {
    // SAFETY: The fixture provides the Part fields read by this statement.
    const messages = [
      {
        info: {
          summary: { diffs: [{ file: 'src/app.ts', before: '', after: 'x', additions: 5 }] },
        },
        parts: [],
      },
      {
        parts: [
          toolPart(
            'edit',
            completedState({ path: 'src/app.ts', additions: 2, deletions: 1 }, { title: 'Edited' })
          ),
          toolPart('edit', completedState({ path: 'src/util.ts', additions: 3 })),
          // A patch part records only the path, so the file could be new or deleted.
          { type: 'patch', files: ['src/touched.ts'] } as Part,
        ],
      },
    ];

    expect(getBoundedMessageFileChanges(messages, Number.POSITIVE_INFINITY).changes).toEqual([
      {
        kind: 'added',
        path: 'src/app.ts',
        additions: 7,
        deletions: 1,
        dedupeKey: 'added:src/app.ts',
      },
      {
        kind: 'edited',
        path: 'src/util.ts',
        additions: 3,
        dedupeKey: 'edited:src/util.ts',
      },
      {
        kind: 'edited',
        path: 'src/touched.ts',
        kindUnknown: true,
        dedupeKey: 'edited:src/touched.ts',
      },
    ]);
  });

  it('builds file changes from a session diff summary, inferring kind', () => {
    expect(
      getDiffFileChanges([
        { file: 'src/new.ts', before: '', after: 'export {}', additions: 1, deletions: 0 },
        { file: 'src/app.ts', before: 'a', after: 'b', additions: 2, deletions: 2 },
        { file: 'src/gone.ts', before: 'x', after: '', additions: 0, deletions: 3 },
      ])
    ).toEqual([
      {
        kind: 'added',
        path: 'src/new.ts',
        additions: 1,
        deletions: 0,
        dedupeKey: 'added:src/new.ts',
      },
      {
        kind: 'edited',
        path: 'src/app.ts',
        additions: 2,
        deletions: 2,
        dedupeKey: 'edited:src/app.ts',
      },
      {
        kind: 'removed',
        path: 'src/gone.ts',
        additions: 0,
        deletions: 3,
        dedupeKey: 'removed:src/gone.ts',
      },
    ]);
  });

  it('uses the recorded status of a diff summary that has no file content', () => {
    expect(
      getDiffFileChanges([
        { file: 'src/new.ts', status: 'added', additions: 1, deletions: 0 },
        { file: 'src/gone.ts', status: 'deleted', additions: 0, deletions: 3 },
        { file: 'src/app.ts', status: 'modified', additions: 2, deletions: 2 },
      ]).map((change) => change.kind)
    ).toEqual(['added', 'removed', 'edited']);
  });

  it('merges absolute and relative paths and drops directory entries', () => {
    const workspace = '/repo';
    // SAFETY: The fixture provides the Part fields read by this statement.
    const messages = [
      {
        parts: [
          // Directory-level change that should be filtered out.
          toolPart('create', completedState({ path: 'src' })),
          toolPart(
            'edit',
            completedState({ path: '/repo/src/app.ts', additions: 4, deletions: 2 })
          ),
        ],
      },
      // Same file reported by a patch part using the relative path.
      { parts: [{ type: 'patch', files: ['src/app.ts'] } as Part] },
    ];

    expect(
      getBoundedMessageFileChanges(messages, Number.POSITIVE_INFINITY, workspace).changes
    ).toEqual([
      {
        kind: 'edited',
        path: 'src/app.ts',
        additions: 4,
        deletions: 2,
        dedupeKey: 'edited:src/app.ts',
      },
    ]);
  });

  it('drops standalone directory entries while keeping edited files', () => {
    const messages = [
      {
        parts: [
          // Pre-existing directory reported as a change; no line counts.
          toolPart('create', completedState({ path: 'src/extension' })),
          toolPart('edit', completedState({ path: 'src/webview/App.tsx', additions: 3 })),
          // Extensionless file that carries real edits stays.
          toolPart('edit', completedState({ path: 'Makefile', additions: 1, deletions: 1 })),
        ],
      },
    ];

    expect(
      getBoundedMessageFileChanges(messages, Number.POSITIVE_INFINITY).changes.map(
        (change) => change.path
      )
    ).toEqual(['src/webview/App.tsx', 'Makefile']);
  });

  it('collects large file summaries without quadratic path matching', () => {
    const diffs = Array.from({ length: 10_000 }, (_, index) => ({
      file: `node_modules/package-${index}/index.js`,
      additions: 1,
      deletions: 0,
    }));
    const startedAt = performance.now();

    const changes = getBoundedMessageFileChanges(
      [{ info: { summary: { diffs } }, parts: [] }],
      Number.POSITIVE_INFINITY
    ).changes;

    expect(changes).toHaveLength(10_000);
    expect(changes[9_999]?.path).toBe('node_modules/package-9999/index.js');
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });

  it('stops bounded message scans after the first omitted unique file', () => {
    const diffs = Array.from({ length: 1_000 }, (_, index) => ({
      file: `generated/file-${index}.ts`,
      additions: 1,
      deletions: 0,
    }));
    Object.defineProperty(diffs, 101, {
      get: () => {
        throw new Error('bounded scan read beyond the truncation point');
      },
    });

    const result = getBoundedMessageFileChanges([{ info: { summary: { diffs } }, parts: [] }], 100);

    expect(result.truncated).toBe(true);
    expect(result.changes).toHaveLength(100);
    expect(result.changes.at(-1)?.path).toBe('generated/file-99.ts');
  });

  it('resumes a prefix scan exactly like one pass without changing the prefix', () => {
    const workspace = '/repo';
    const messages = [
      { parts: [toolPart('edit', completedState({ path: '/repo/src/app.ts', additions: 4 }))] },
      { parts: [toolPart('create', completedState({ path: 'src' }))] },
      // SAFETY: The fixture provides the Part fields read by this statement.
      { parts: [{ type: 'patch', files: ['src/app.ts', 'src/new.ts'] } as Part] },
      { parts: [toolPart('edit', completedState({ path: 'src/app.ts', deletions: 2 }))] },
      { parts: [toolPart('edit', completedState({ path: 'src/late.ts', additions: 1 }))] },
    ];

    for (const limit of [Number.POSITIVE_INFINITY, 1, 2]) {
      const whole = getBoundedMessageFileChanges(messages, limit, workspace);
      expect(whole.changes.length).toBeGreaterThan(0);
      expect(whole.truncated).toBe(limit < 3);
      for (let split = 0; split <= messages.length; split += 1) {
        const prefix = MessageFileChangeScan.scan(messages.slice(0, split), limit, workspace);
        const prefixResult = structuredClone(prefix.finish());
        const resumed = MessageFileChangeScan.scan(
          messages.slice(split),
          limit,
          workspace,
          prefix
        ).finish();

        expect(resumed).toEqual(whole);
        expect(prefix.finish()).toEqual(prefixResult);
      }
    }
  });

  it('does not count directory entries against the bounded change budget', () => {
    const messages = [
      {
        parts: [
          toolPart('create', completedState({ path: 'src' })),
          toolPart('create', completedState({ path: 'dist' })),
          toolPart('edit', completedState({ path: 'src/a.ts', additions: 1 })),
          toolPart('edit', completedState({ path: 'src/b.ts', additions: 2 })),
        ],
      },
    ];

    const result = getBoundedMessageFileChanges(messages, 2);

    expect(result.truncated).toBe(false);
    expect(result.changes.map((change) => change.path)).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('does not count ancestor directory entries with counts or dotted names against the budget', () => {
    const messages = [
      {
        parts: [
          toolPart('edit', completedState({ path: 'src/generated', additions: 10 })),
          toolPart('edit', completedState({ path: 'src/generated/a.ts', additions: 1 })),
          toolPart('edit', completedState({ path: 'cache.v1', additions: 5 })),
          toolPart('edit', completedState({ path: 'cache.v1/b.ts', additions: 2 })),
        ],
      },
    ];

    const result = getBoundedMessageFileChanges(messages, 2);

    expect(result.truncated).toBe(false);
    expect(result.changes.map((change) => change.path)).toEqual([
      'src/generated/a.ts',
      'cache.v1/b.ts',
    ]);
  });

  describe('applied edits', () => {
    const failed = (tool: string, input: UnknownRecord, error: string) =>
      toolPart(tool, { status: 'error', input, error, metadata: {}, time: { start: 0, end: 1 } });
    const write = (path: string, content: string, output: string, metadata: UnknownRecord = {}) =>
      toolPart('write', completedState({ path, content }, { output, metadata }));
    const created = (path: string, content: string) =>
      write(path, content, `Created file successfully: ${path}`);
    const overwrote = (path: string, content: string) =>
      write(path, content, `Wrote file successfully: ${path}`);
    const collect = (...parts: Part[]) =>
      getBoundedMessageFileChanges([{ parts }], 100, '/repo', { directory: '/repo' }).changes;

    it('leaves out edits that failed, were rejected, or have not finished', () => {
      const input = { path: 'a.ts', content: 'text' };

      expect(
        collect(
          failed('edit', { path: 'a.ts', oldString: 'x', newString: 'y' }, 'oldString not found'),
          failed('write', input, 'The user rejected permission to use this specific tool call.'),
          toolPart('write', { status: 'pending', input, raw: '' }),
          toolPart('write', { status: 'running', input, metadata: {}, time: { start: 0 } })
        )
      ).toEqual([]);
    });

    it('counts only the successful edit after a failed one', () => {
      expect(
        collect(
          failed('edit', { path: 'a.ts', additions: 9 }, 'oldString not found'),
          toolPart('edit', completedState({ path: 'a.ts', additions: 2, deletions: 1 }))
        )
      ).toMatchObject([{ path: 'a.ts', kind: 'edited', additions: 2, deletions: 1 }]);
    });

    it('keeps the files a failed patch had already changed', () => {
      const input = {
        patchText: `*** Begin Patch
*** Add File: /repo/new.ts
+one
*** Delete File: gone.ts
*** Update File: locked.ts
@@
-a
+b
*** End Patch`,
      };

      expect(
        collect(
          failed(
            'patch',
            input,
            'Failed to write locked.ts: EACCES. Completed before failure: new.ts, gone.ts'
          )
        ).map(({ path, kind }) => [path, kind])
      ).toEqual([
        ['/repo/new.ts', 'added'],
        ['gone.ts', 'removed'],
      ]);
      expect(collect(failed('patch', input, 'Failed to write /repo/new.ts: EACCES'))).toEqual([]);
    });

    it.each([
      ['one\ntwo\n', 2],
      ['one\ntwo', 2],
      ['one\r\ntwo\r\n', 2],
      ['\n', 1],
      ['', 0],
    ])('reports a v2 write that created %j as added', (content, additions) => {
      const [change] = collect(created('new.ts', content));

      expect(change).toMatchObject({ kind: 'added', additions, deletions: 0 });
      expect(change!.kindUnknown).toBeUndefined();
      expect(change!.countsUnknown).toBeUndefined();
    });

    it('classifies a deferred write on completion without changing the running summary', () => {
      const deferredFiles = getToolFileChanges('write', {
        status: 'running',
        input: { path: 'new.ts', content: 'one\ntwo\n' },
        time: { start: 1 },
      });
      const completed = (output: string) => completedState({}, { deferredFiles, output });
      const createdState = completed('Created file successfully: new.ts');
      expect(getToolFileChange('write', createdState)).toMatchObject({
        kind: 'added',
        additions: 2,
        deletions: 0,
        dedupeKey: deferredFiles[0]!.dedupeKey,
      });
      expect(deferredFiles[0]?.kind).toBe('edited');
      expect(
        collect(toolPart('write', completed('Wrote file successfully: new.ts')))
      ).toMatchObject([{ kind: 'edited', countsUnknown: true }]);
    });

    it('uses the recorded `exists` of a v1 write', () => {
      const output = 'Wrote file successfully.';

      expect(
        collect(
          write('new.ts', 'one\n', output, { exists: false }),
          write('old.ts', 'one\n', output, { exists: true })
        )
      ).toMatchObject([
        { path: 'new.ts', kind: 'added', additions: 1, deletions: 0 },
        { path: 'old.ts', kind: 'edited', countsUnknown: true },
      ]);
    });

    it('does not guess the status or counts of a write whose result says neither', () => {
      const [change] = collect(write('a.ts', 'one\n', 'Wrote file successfully.'));

      expect(change).toMatchObject({ kindUnknown: true, countsUnknown: true });
      expect(change!.additions).toBeUndefined();
    });

    it('does not count an overwrite of earlier content', () => {
      const edit = toolPart('edit', completedState({ path: 'a.ts', additions: 3, deletions: 1 }));

      for (const parts of [
        [overwrote('a.ts', 'one\n')],
        [edit, overwrote('a.ts', 'one\n')],
        [overwrote('a.ts', 'one\n'), edit],
      ]) {
        expect(collect(...parts)).toMatchObject([{ kind: 'edited', countsUnknown: true }]);
      }
    });

    it('keeps a file added when the chat rewrites or edits it', () => {
      expect(collect(created('a.ts', 'one\n'), overwrote('a.ts', 'one\ntwo\n'))).toMatchObject([
        { kind: 'added', additions: 2, deletions: 0 },
      ]);
      expect(
        collect(
          created('a.ts', 'one\n'),
          toolPart('edit', completedState({ path: 'a.ts', additions: 1, deletions: 0 }))
        )
      ).toMatchObject([{ kind: 'added', additions: 2, deletions: 0 }]);
    });

    it.each(['Makefile', 'Dockerfile', 'docker/Dockerfile', 'LICENSE'])(
      'keeps %s without an extension or line counts',
      (path) => {
        expect(collect(overwrote(path, 'all:\n'))).toMatchObject([
          { path, kind: 'edited', countsUnknown: true },
        ]);
        expect(collect(created(path, ''))).toMatchObject([
          { path, kind: 'added', additions: 0, deletions: 0 },
        ]);
        expect(collect(write(path, 'all:\n', 'Wrote file successfully.'))).toMatchObject([
          { path, kindUnknown: true },
        ]);
      }
    );

    it('keeps an empty file that a patch added without an extension', () => {
      const files = [{ file: 'EMPTY', status: 'added', patch: '', additions: 0, deletions: 0 }];

      expect(collect(toolPart('patch', completedState({}, { metadata: { files } })))).toMatchObject(
        [{ path: 'EMPTY', kind: 'added' }]
      );
    });

    it('keeps that evidence when a scan resumes', () => {
      const prefix = MessageFileChangeScan.scan(
        [{ parts: [overwrote('Makefile', 'all:\n')] }],
        100,
        '/repo'
      );
      const resumed = MessageFileChangeScan.scan(
        [{ parts: [overwrote('Makefile', 'test:\n')] }],
        100,
        '/repo',
        prefix
      );

      expect(resumed.finish().changes.map((change) => change.path)).toEqual(['Makefile']);
    });

    it('does not change the identity a transcript card keeps while the write finishes', () => {
      const input = { path: 'a.ts', content: 'one\n' };
      const running: ToolState = { status: 'running', input, metadata: {}, time: { start: 0 } };
      const finished = completedState(input, { output: 'Created file successfully: a.ts' });

      expect(getToolFileChangeSignature('write', finished)).toBe(
        getToolFileChangeSignature('write', running)
      );
      expect(getToolFileChange('write', running)).toMatchObject({ kind: 'edited', path: 'a.ts' });
    });
  });

  describe('recorded files and path identity', () => {
    const edit = (path: string, input: UnknownRecord = { additions: 3, deletions: 1 }) =>
      toolPart('edit', completedState({ path, ...input }));
    const message = (parts: Part[], created: number, completed: number, cwd?: string) => ({
      info: { time: { created, completed }, path: cwd ? { cwd, root: cwd } : undefined },
      parts,
    });
    const covered = (
      ...ranges: Array<[from: number, through: number, directory: string]>
    ): SessionStepFiles['covered'] => ({
      through: Math.max(...ranges.map((range) => range[1])),
      directories: [...ranges.map((range) => range[2]), '/tmp'],
      ranges: ranges.map(([from, through, directory]) => ({ from, through, directory })),
      scratch: ['/tmp'],
    });
    const collect = (
      files: SessionStepFile[],
      messages: Parameters<typeof MessageFileChangeScan.scan>[0] = [],
      coverage?: SessionStepFiles['covered'],
      directory = '/repo'
    ) =>
      MessageFileChangeScan.scan(
        messages,
        100,
        '/repo',
        MessageFileChangeScan.fromStepFiles(
          { applies: true, files, covered: coverage },
          100,
          '/repo'
        ),
        { directory }
      ).finish().changes;
    const rows = (changes: ReturnType<typeof collect>) =>
      changes.map(({ path, kind, additions = 0, deletions = 0 }) => [
        path,
        kind,
        additions,
        deletions,
      ]);

    it('keeps recorded files with the same name in different folders apart', () => {
      const changes = collect([
        { path: '/repo/foo.ts' },
        { path: '/second/foo.ts' },
        { path: '/third/foo.ts' },
      ]);

      expect(changes.map((change) => change.path)).toEqual([
        '/repo/foo.ts',
        '/second/foo.ts',
        '/third/foo.ts',
      ]);
      expect(changes.every((change) => change.kindUnknown)).toBe(true);
    });

    it('does not merge a newer edit in another folder into a recorded file', () => {
      expect(
        rows(
          collect(
            [{ path: '/repo/sub/x.ts', status: 'added', additions: 10, deletions: 0 }],
            [message([edit('/other/sub/x.ts')], 5, 6, '/repo')],
            covered([1, 4, '/repo'])
          )
        )
      ).toEqual([
        ['/repo/sub/x.ts', 'added', 10, 0],
        ['/other/sub/x.ts', 'edited', 3, 1],
      ]);
    });

    it.each([
      ['its message directory', '/repo/packages/app', '/repo'],
      ['the chat directory', undefined, '/repo/packages/app'],
    ])('resolves a relative edit against %s', (_name, cwd, directory) => {
      const changes = collect(
        [
          { path: '/repo/x.ts', status: 'added', additions: 1, deletions: 0 },
          { path: '/repo/packages/app/x.ts', status: 'added', additions: 5, deletions: 0 },
        ],
        [message([edit('./x.ts'), edit('../lib/y.ts')], 5, 6, cwd)],
        covered([1, 4, '/repo']),
        directory
      );

      expect(rows(changes).slice(0, 2)).toEqual([
        ['/repo/x.ts', 'added', 1, 0],
        ['/repo/packages/app/x.ts', 'added', 8, 1],
      ]);
      expect(changes).toHaveLength(3);
      // A row opens relative to the chat, so another base must stay visible in its path.
      expect(changes[2]!.path).toBe(cwd ? '/repo/packages/lib/y.ts' : '../lib/y.ts');
    });

    it('resolves completed v1 patches against the project root', () => {
      const changes = getBoundedMessageFileChanges(
        [
          {
            info: { path: { cwd: '/repo/packages/app', root: '/repo' } },
            parts: [
              edit('/repo/packages/app/x.ts'),
              toolPart(
                'apply_patch',
                completedState(
                  {},
                  {
                    metadata: {
                      files: [{ type: 'update', relativePath: 'packages/app/x.ts', additions: 2 }],
                    },
                  }
                )
              ),
            ],
          },
        ],
        100,
        '/repo',
        { directory: '/repo/packages/app' }
      ).changes;

      // `packages/app/x.ts` would open a wrong file from the chat's own directory.
      expect(changes).toMatchObject([
        { path: '/repo/packages/app/x.ts', kind: 'edited', additions: 5 },
      ]);
    });

    it('matches Windows files without regard to case and keeps drives apart', () => {
      const changes = MessageFileChangeScan.scan(
        [message([edit('SRC\\App.ts'), edit('D:\\repo\\src\\app.ts')], 5, 6)],
        100,
        'C:\\Repo',
        MessageFileChangeScan.fromStepFiles(
          { applies: true, files: [{ path: 'C:/Repo/src/app.ts', status: 'added', additions: 1 }] },
          100,
          'C:\\Repo'
        ),
        { directory: 'c:\\repo' }
      ).finish().changes;

      expect(changes.map((change) => [change.path, change.kind, change.additions])).toEqual([
        ['C:/Repo/src/app.ts', 'added', 4],
        ['D:\\repo\\src\\app.ts', 'edited', 3],
      ]);
    });

    it('binds an unresolved relative path to only one absolute file', () => {
      const changes = getBoundedMessageFileChanges(
        [{ parts: [edit('src/a.ts'), edit('/one/src/a.ts'), edit('/two/src/a.ts')] }],
        100
      ).changes;

      expect(changes.map((change) => [change.path, change.additions])).toEqual([
        ['src/a.ts', 6],
        ['/two/src/a.ts', 3],
      ]);
    });

    it('shows both sides of a file that became a folder, and of a folder that became a file', () => {
      const files: SessionStepFile[] = [
        { path: '/repo/old', status: 'removed', additions: 0, deletions: 1 },
        { path: '/repo/old/new.ts', status: 'added', additions: 2, deletions: 0 },
        { path: '/repo/dir/a.ts', status: 'removed', additions: 0, deletions: 3 },
        { path: '/repo/dir', status: 'added', additions: 4, deletions: 0 },
        { path: '/repo/bare' },
        { path: '/repo/bare/child' },
      ];

      for (const ordered of [files, files.toReversed()]) {
        expect(collect(ordered).map((change) => change.path)).toEqual(
          ordered.map((file) => file.path)
        );
      }
    });

    it('keeps those replacements when newer edits make them', () => {
      expect(
        rows(
          collect(
            [
              { path: '/repo/old', status: 'removed', additions: 0, deletions: 1 },
              { path: '/repo/dir/a.ts', status: 'removed', additions: 0, deletions: 3 },
            ],
            [message([edit('old/new.ts'), edit('dir')], 5, 6, '/repo')],
            covered([1, 4, '/repo'])
          )
        )
      ).toEqual([
        ['/repo/old', 'removed', 0, 1],
        ['/repo/dir/a.ts', 'removed', 0, 3],
        ['old/new.ts', 'edited', 3, 1],
        ['dir', 'edited', 3, 1],
      ]);
    });

    it('skips only edits whose whole message and resolved path were recorded', () => {
      const changes = collect(
        [{ path: '/repo/src/net.ts', status: 'added', additions: 10, deletions: 0 }],
        [
          message([edit('before.ts')], 2, 3, '/repo'),
          message([edit('overlap.ts')], 8, 10, '/repo'),
          message(
            [edit('undone.ts'), edit('src/net.ts'), edit('../other/a.ts'), edit('/tmp/scratch.md')],
            9,
            10,
            '/repo'
          ),
          message([edit('gap.ts')], 11, 12, '/repo'),
          message([edit('later.ts')], 21, 22, '/repo'),
        ],
        covered([9, 10, '/repo'], [20, 21, '/repo'])
      );

      expect(changes.map((change) => change.path)).toEqual([
        '/repo/src/net.ts',
        'before.ts',
        'overlap.ts',
        '../other/a.ts',
        'gap.ts',
        'later.ts',
      ]);
      expect(changes[0]).toMatchObject({ kind: 'added', additions: 10, deletions: 0 });
    });

    it('resolves covered edits against the folder the chat used at the time', () => {
      expect(
        rows(
          collect(
            [
              { path: '/old/a.ts', ownSteps: [2] },
              { path: '/repo/a.ts', status: 'added', additions: 1 },
            ],
            // V2 reports the current folder for every message.
            [message([edit('a.ts')], 2, 3, '/repo'), message([edit('a.ts')], 6, 7, '/repo')],
            covered([1, 4, '/old'], [5, 8, '/repo'])
          )
        )
      ).toEqual([
        ['/old/a.ts', 'edited', 3, 1],
        ['/repo/a.ts', 'added', 1, 0],
      ]);
    });

    describe('after the chat moved', () => {
      // V2 projects the current folder onto every message.
      const oldEdit = (path: string) => message([edit(path)], 2, 3, '/repo');
      const scan = (
        files: SessionStepFile[],
        messages: ReturnType<typeof message>[],
        placements: SessionStepFiles['placements'],
        coverage?: SessionStepFiles['covered']
      ) =>
        MessageFileChangeScan.scan(
          messages,
          100,
          '/repo',
          MessageFileChangeScan.fromStepFiles(
            { applies: true, files, covered: coverage },
            100,
            '/repo'
          ),
          { directory: '/repo', placements }
        ).finish();
      const moved = [
        { from: 1, through: 4, directory: '/old' },
        { from: 5, through: 8, directory: '/repo' },
      ];

      it('keeps an old edit in its own checkout when that checkout has no readable snapshots', () => {
        expect(
          rows(
            scan([{ path: '/old/formerly.txt', ownSteps: [2] }], [oldEdit('formerly.txt')], moved)
              .changes
          )
        ).toEqual([['/old/formerly.txt', 'edited', 3, 1]]);
      });

      it('does not add an old edit to the same file in the new checkout', () => {
        const files: SessionStepFile[] = [
          { path: '/repo/a.ts', status: 'edited', additions: 1, deletions: 0 },
          { path: '/old/a.ts', ownSteps: [2] },
        ];
        const messages = [oldEdit('a.ts'), message([edit('a.ts')], 6, 7, '/repo')];

        expect(rows(scan(files, messages, moved, covered([5, 8, '/repo'])).changes)).toEqual([
          ['/repo/a.ts', 'edited', 1, 0],
          ['/old/a.ts', 'edited', 3, 1],
        ]);
        // The old folder is all that an edit-only chat needs.
        expect(
          rows(
            getBoundedMessageFileChanges(messages, 100, '/repo', {
              directory: '/repo',
              placements: moved,
            }).changes
          )
        ).toEqual([
          ['/old/a.ts', 'edited', 3, 1],
          ['a.ts', 'edited', 3, 1],
        ]);
      });

      it('leaves out a relative edit from an unknown folder and says so', () => {
        const result = scan(
          [{ path: '/repo/a.ts', status: 'edited', additions: 1, deletions: 0 }],
          [
            message([edit('a.ts'), edit('/old/b.ts')], 2, 3, '/repo'),
            message([edit('later.ts')], 9, 10, '/repo'),
          ],
          [{ from: 1, through: 4 }]
        );

        expect(rows(result.changes)).toEqual([
          ['/repo/a.ts', 'edited', 1, 0],
          ['/old/b.ts', 'edited', 3, 1],
          ['later.ts', 'edited', 3, 1],
        ]);
        expect(result.truncated).toBe(true);
      });
    });

    it('uses a comparison that spans steps outside the covered ranges', () => {
      const result = MessageFileChangeScan.scan(
        [
          message([edit('net.ts'), edit('undone.ts'), edit('other.ts')], 3, 4, '/repo'),
          message([edit('net.ts')], 8, 12, '/repo'),
          message([edit('undone.ts')], 11, 12, '/repo'),
        ],
        100,
        '/repo',
        MessageFileChangeScan.fromStepFiles(
          {
            applies: true,
            files: [{ path: '/repo/net.ts', status: 'added', additions: 10, deletions: 0 }],
            compared: [
              { path: '/repo/net.ts', from: 1, through: 10 },
              { path: '/repo/undone.ts', from: 1, through: 10 },
            ],
          },
          100,
          '/repo'
        ),
        { directory: '/repo' }
      ).finish().changes;

      expect(result).toMatchObject([
        // The second edit only overlaps the comparison, so its share is unknown.
        { path: '/repo/net.ts', kind: 'added', additions: 10, countsUnknown: true },
        { path: 'other.ts', kind: 'edited', additions: 3 },
        { path: 'undone.ts', kind: 'edited', additions: 3 },
      ]);
    });

    it('adds every covered edit to a file recorded only by path', () => {
      const [change] = collect(
        [{ path: '/repo/a.ts', ownSteps: [2] }],
        [message([edit('a.ts'), edit('a.ts')], 2, 3, '/repo')],
        covered([1, 4, '/repo'])
      );

      expect(change).toMatchObject({ kind: 'edited', additions: 6, deletions: 2 });
      expect(change!.kindUnknown).toBeUndefined();
    });

    describe('when a file recorded only by path was also changed by something else', () => {
      const unknown = { path: '/repo/a.ts', kindUnknown: true, countsUnknown: true };
      const own = message([edit('a.ts')], 2, 3, '/repo');
      const tool = (name: string) => toolPart(name, completedState());

      it.each([
        ['a subagent or unread history', undefined, [own]],
        ['a step with another tool', [2, 5], [own, message([tool('bash')], 5, 6)]],
        ['an older message that is not loaded', [1, 2], [own]],
        ['a shell command in the same step', [2], [message([edit('a.ts'), tool('bash')], 2, 3)]],
        ['an unknown tool in the same step', [2], [message([edit('a.ts'), tool('render')], 2, 3)]],
      ])('shows no status or counts for %s', (_name, ownSteps, messages) => {
        const [change] = collect([{ path: '/repo/a.ts', ownSteps }], messages);

        expect(change).toMatchObject(unknown);
        expect(change!.additions).toBeUndefined();
        expect(change!.deletions).toBeUndefined();
      });

      it('shows them once every recorded step is explained, also across resumed scans', () => {
        const seed = MessageFileChangeScan.fromStepFiles(
          { applies: true, files: [{ path: '/repo/a.ts', ownSteps: [2, 5] }] },
          100,
          '/repo'
        );
        const options = { directory: '/repo' };
        const first = MessageFileChangeScan.scan([own], 100, '/repo', seed, options);
        const second = MessageFileChangeScan.scan(
          // A newer edit adds to them.
          [message([edit('a.ts'), tool('read')], 5, 6), message([edit('a.ts')], 8, 9)],
          100,
          '/repo',
          first,
          options
        );

        expect(second.finish().changes).toMatchObject([{ kind: 'edited', additions: 9 }]);
        expect(second.finish().changes[0]!.countsUnknown).toBeUndefined();
        // The resumed scan is not changed.
        expect(first.finish().changes).toMatchObject([unknown]);
      });

      it('does not take the counts of one turn as the net change', () => {
        const summary = { diffs: [{ file: 'a.ts', status: 'added', additions: 4, deletions: 0 }] };

        expect(collect([{ path: '/repo/a.ts' }], [{ info: { summary }, parts: [] }])).toEqual([
          expect.objectContaining({ path: '/repo/a.ts', kindUnknown: true }),
        ]);
      });
    });

    it('lets edits, but not patch parts, decide the status of a recorded path', () => {
      // SAFETY: The fixture provides the Part fields read by this statement.
      const patch = { type: 'patch', files: ['/repo/added.ts'] } as Part;

      expect(collect([{ path: '/repo/added.ts' }], [{ parts: [patch] }])).toMatchObject([
        { path: '/repo/added.ts', kindUnknown: true },
      ]);
      for (const parts of [
        [patch, edit('/repo/added.ts')],
        [edit('/repo/added.ts'), patch],
      ]) {
        const [change] = collect(
          [{ path: '/repo/added.ts', ownSteps: [2] }],
          [message(parts, 2, 3)]
        );
        expect(change).toMatchObject({ kind: 'edited', additions: 3, deletions: 1 });
        expect(change!.kindUnknown).toBeUndefined();
      }
    });

    it('leaves out workspace-wide observations when only edit tools count', () => {
      const messages = [
        // SAFETY: The fixture provides the Part fields read by this statement.
        {
          info: { summary: { diffs: [{ file: 'manual.ts', additions: 1, deletions: 0 }] } },
          parts: [{ type: 'patch', files: ['/repo/other.ts'] } as Part, edit('/repo/own.ts')],
        },
      ];

      expect(
        getBoundedMessageFileChanges(messages, 100, '/repo', {
          includeWorkspaceChanges: false,
        }).changes.map((change) => change.path)
      ).toEqual(['/repo/own.ts']);
    });
  });
});
