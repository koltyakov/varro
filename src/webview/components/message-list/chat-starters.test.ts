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

describe('local chat starters', () => {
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
    expect(prompts[0][1]).toBe(label);
    expect(new Set(prompts.map(([, title]) => title)).size).toBe(3);
  });

  it('limits error suggestions to the live selection without copying diagnostic text', () => {
    const activeFile = file('src/login.ts');
    const error = {
      path: activeFile.path,
      severity: 'error',
      line: 3,
      message: 'private detail',
    } as const;
    const context: EditorContext = {
      ...editor,
      activeFile,
      selection: { startLine: 8, endLine: 12 },
      diagnostics: [error, { ...error, path: '/other/login.ts', line: 9 }],
    };
    expect(chatStarters(context, root, true).prompts[0][1]).toBe('Explain this code step by step');
    context.diagnostics.push({ ...error, line: 10 });
    const result = chatStarters(context, root, true);
    expect(result.prompts[0][1]).toBe('Explain the error on line 10');
    expect(result.prompts[0][2]).not.toContain(error.message);
    expect(chatStarters(context, root, false, project).prompts[0][1]).toBe(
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
    expect(prompts[0][1]).toBe('Review my unsaved edits');
    expect(prompts[1][1]).toBe('What cases are missing?');
    expect(JSON.stringify(prompts)).not.toContain('private code');
  });

  it('uses a lockfile to identify the package manager and accounts for multiple stacks', () => {
    const manifests = ['package.json', 'pnpm-lock.yaml'];
    const suggest = () =>
      chatStarters(editor, root, false, { ...project, branch: 'trunk', manifests }).prompts[2];
    expect(suggest()[1]).toContain('pnpm');
    manifests.push('pyproject.toml', 'uv.lock');
    expect(suggest()[2]).toContain('pnpm and uv');
  });

  it('prioritizes work in progress while keeping the correct branch comparison', () => {
    const { prompts } = chatStarters(editor, root, false, { ...project, changed: true });
    expect(prompts[0][1]).toBe('Review my local changes');
    expect(prompts[1][2]).toContain('merge base with the default branch (trunk)');
  });
});
