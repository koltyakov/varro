import { describe, expect, it } from 'vitest';
import type { EditorContext, StarterContext } from '../../../shared/protocol';
import { chatStarters } from './chat-starters';

const root = '/repo';
const project: StarterContext = {
  path: root,
  empty: false,
  branch: 'fix/login',
  defaultBranch: 'trunk',
  changed: false,
};
const editor: EditorContext = {
  workspacePath: root,
  activeFile: null,
  selection: null,
  diagnostics: [],
};

function file(relativePath: string, language = 'typescript') {
  return { path: `${root}/${relativePath}`, relativePath, language };
}

function ids(
  context: Partial<EditorContext>,
  changes: Partial<StarterContext> = {},
  live = true,
  folder: string | null = root
) {
  return chatStarters({ ...editor, ...context }, folder, live, {
    ...project,
    branch: 'trunk',
    ...changes,
  }).prompts.map((item) => item.id);
}

describe('local chat starters', () => {
  const activeFile = file('src/login.ts');
  const dirty = {
    ...activeFile,
    kind: 'dirty-buffer',
    range: { startLine: 1, endLine: 60 },
    text: 'unsaved',
    truncated: false,
  } as const;
  const error = { path: activeFile.path, severity: 'error', line: 42, message: 'private' } as const;
  const feature = { branch: 'feature/login' };

  it('caps seven distinct candidates after ranking, with no assumptions about other files', () => {
    const context = { activeFile, editorText: dirty, diagnostics: [error] };
    expect(ids(context, feature)).toEqual([
      'error.diagnose',
      'buffer.review',
      'branch.compare',
      'file.explain',
      'file.callers',
    ]);
    expect(ids(context, { ...feature, changed: true, fileStatus: 'changed' })).toEqual([
      'error.diagnose',
      'buffer.review',
      'file.impact',
      'branch.compare',
      'file.explain',
    ]);
    expect(ids({ activeFile }, { changed: true })).toEqual([
      'file.explain',
      'file.callers',
      'file.coverage',
    ]);
    expect(ids(context, feature, false)).toEqual([
      'branch.compare',
      'branch.review',
      'branch.tests',
    ]);
  });

  it('admits only the earliest overlapping error for a selection, independent of input order', () => {
    const context: EditorContext = {
      ...editor,
      activeFile,
      selection: { startLine: 20, endLine: 30 },
      diagnostics: [26, 5, 22].map((line) => ({ ...error, line })),
    };
    const changes = { ...project, changed: true, fileStatus: 'changed' } as const;
    expect(ids(context, changes)).toEqual([
      'error.diagnose',
      'selection.explain',
      'selection.edgeCases',
      'selection.simplify',
    ]);
    const first = () => chatStarters({ ...editor, ...context }, root, true, changes).prompts[0];
    expect(first()?.label).toBe('Explain the error on line 22');
    context.diagnostics.reverse();
    expect(first()?.label).toBe('Explain the error on line 22');
    context.diagnostics.push({ ...error, line: 18, endLine: 20 });
    expect(first()?.label).toBe('Explain the error on line 18');
  });

  it('suppresses ordinary comparisons throughout the conflicted folder', () => {
    const conflicts = { ...feature, changed: true, changeKind: 'conflicts' } as const;
    expect(ids({}, conflicts)).toEqual(['merge.explain', 'merge.resolve', 'merge.verify']);
    expect(ids({ activeFile }, { ...conflicts, fileStatus: 'changed' })).toEqual([
      'file.explain',
      'file.callers',
      'file.coverage',
    ]);
    expect(
      ids(
        { activeFile, editorText: dirty, diagnostics: [error] },
        { ...conflicts, fileStatus: 'conflict' }
      )
    ).toEqual(['error.diagnose', 'file.conflict', 'buffer.review', 'file.explain', 'file.callers']);
  });

  it('uses only the selected root and never borrows Git evidence in whole-workspace mode', () => {
    const workspaceFolders = [
      { path: root, name: 'App' },
      { path: '/api', name: 'API' },
    ];
    const context = { workspaceFolders, activeFile, activeWorkspacePath: root };
    const changes = { ...feature, changed: true, fileStatus: 'changed' } as const;
    const scope = (folder: string | null) =>
      chatStarters({ ...editor, ...context }, folder, true, { ...project, ...changes }).scope;
    expect(scope(null)).toBe('login.ts');
    expect(scope('/api')).toBe('login.ts');
    expect(scope(root)).toBe('login.ts · feature/login');
    expect(ids(context, changes, true, null)).toEqual([
      'file.explain',
      'file.callers',
      'file.coverage',
    ]);
    expect(ids(context, changes, true, '/api')).toEqual([
      'file.explain',
      'file.review',
      'project.plan',
    ]);
    expect(ids(context, changes, false, null)).toEqual([
      'workspace.map',
      'workspace.startOrder',
      'workspace.trace',
    ]);
    expect(ids(context, changes)).toEqual([
      'file.impact',
      'branch.compare',
      'file.explain',
      'file.callers',
      'file.coverage',
    ]);
  });

  it('deduplicates staged and general review and never pads the result', () => {
    expect(ids({}, { empty: true })).toEqual([
      'project.plan',
      'project.stack',
      'project.structure',
    ]);
    expect(ids({}, { ...feature, changed: true, changeKind: 'mixed' })).toEqual([
      'diff.staged',
      'branch.compare',
      'diff.independence',
      'diff.tests',
    ]);
    expect(ids({}, { changed: true })).toEqual(['diff.review', 'diff.summary', 'diff.tests']);
    expect(ids({}, { ...feature, defaultBranch: null })).toEqual([
      'project.entry',
      'project.setup',
      'project.tests',
    ]);
    expect(ids({ activeFile: file('src/login.test.ts') })).toEqual([
      'test.trace',
      'test.missing',
      'test.run',
      'test.flaky',
    ]);
    const { prompts } = chatStarters(editor, root, true, {
      ...project,
      branch: 'trunk',
      manifests: ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'],
    });
    expect(prompts.map((item) => item.id)).toEqual([
      'project.entry',
      'project.setup',
      'project.tests',
    ]);
    expect(prompts[2]?.label).toBe('How do I run the tests?');
  });

  it.each([
    ['src/login.test.ts', 'What cases are missing?'],
    ['auth/test_login.py', 'What cases are missing?'],
    ['auth/login_test.go', 'What cases are missing?'],
    ['src/contest.ts', 'What does this file do?'],
    ['docs/setup.md', 'Is anything out of date?'],
    ['.github/workflows/build.yml', 'When does this pipeline run?'],
    ['package.json', 'How do I build and test this?'],
    ['tsconfig.build.json', 'Which settings take effect?'],
  ])('recognizes %s even on a feature branch', (path, label) => {
    const { prompts } = chatStarters({ ...editor, activeFile: file(path) }, root, true, project);
    expect(prompts[0]?.id).toBe('branch.compare');
    expect(prompts.map((item) => item.label)).toContain(label);
    expect(new Set(prompts.map((item) => item.id)).size).toBe(prompts.length);
  });

  it('limits error suggestions to the live selection without copying diagnostic text', () => {
    const context: EditorContext = {
      ...editor,
      activeFile,
      selection: { startLine: 8, endLine: 12 },
      diagnostics: [error, { ...error, path: '/other/login.ts', line: 9 }],
    };
    expect(chatStarters(context, root, true).prompts[0]?.label).toBe(
      'Explain this code step by step'
    );
    context.diagnostics.push({ ...error, line: 10 });
    const result = chatStarters(context, root, true);
    expect(result.prompts[0]?.label).toBe('Explain the error on line 10');
    expect(result.prompts[0]?.draft).not.toContain(error.message);
    expect(chatStarters(context, root, false, project).prompts[0]?.label).toBe(
      'What changed since trunk?'
    );
  });

  it('prioritizes unsaved edits without losing the file-specific actions', () => {
    const { prompts } = chatStarters(
      {
        ...editor,
        editorText: {
          ...file('src/login.test.ts'),
          kind: 'dirty-buffer',
          range: { startLine: 1, endLine: 20 },
          truncated: false,
          text: 'private code',
        },
      },
      root,
      true,
      project
    );
    expect(prompts.map((item) => item.id)).toEqual([
      'buffer.review',
      'branch.compare',
      'test.trace',
      'test.missing',
      'test.run',
    ]);
    expect(JSON.stringify(prompts)).not.toContain('private code');
  });

  it('uses a lockfile to identify the package manager and accounts for multiple stacks', () => {
    const manifests = ['package.json', 'pnpm-lock.yaml'];
    const suggest = () =>
      chatStarters(editor, root, false, { ...project, branch: 'trunk', manifests }).prompts[2];
    expect(suggest()?.label).toContain('pnpm');
    manifests.push('pyproject.toml', 'uv.lock');
    expect(suggest()?.draft).toContain('pnpm and uv');
  });

  it('prioritizes work in progress while keeping the correct branch comparison', () => {
    const { prompts } = chatStarters(editor, root, false, { ...project, changed: true });
    expect(prompts[0]?.label).toBe('Review my local changes');
    expect(prompts[1]?.draft).toContain('merge base with the default branch (trunk)');
  });
});
