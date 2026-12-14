import flaskIcon from 'iconoir/icons/flask.svg';
import mapIcon from 'iconoir/icons/map.svg';
import frameSelectIcon from 'iconoir/icons/frame-select.svg';
import type { EditorContext, StarterContext } from '../../../shared/protocol';
import {
  getRelativePathWithinWorkspace,
  isSameWorkspacePath,
} from '../../../shared/workspace-path';
import { getLeafPathName } from '../../lib/path-display';
import {
  codeIcon,
  emptyPageIcon,
  folderIcon,
  gitForkIcon,
  listIcon,
  pageIcon,
  searchIcon,
  terminalIcon,
} from '../../lib/ui-icons';

type Copy = [icon: string, label: string, draft: string];

const actions = {
  'selection.clarify': [
    pageIcon,
    'Make this passage clearer',
    'Rewrite the selected passage for clarity. Keep the technical meaning, links and examples intact.',
  ],
  'selection.verify': [
    searchIcon,
    'Check these claims',
    'Verify the selected statements against the code. Cite discrepancies and suggest corrected wording.',
  ],
  'selection.example': [
    listIcon,
    'Add a concrete example',
    'Write a short example that illustrates the selected passage using the actual project API.',
  ],
  'selection.explain': [
    codeIcon,
    'Explain this code step by step',
    'Explain the selected code step by step. Use one example to show how the data changes.',
  ],
  'selection.edgeCases': [
    searchIcon,
    'What edge cases could break it?',
    'What edge cases could break this selection? Show the input and expected behavior for each.',
  ],
  'selection.simplify': [
    listIcon,
    'Could this be simpler?',
    'Suggest a simpler version of the selected code that preserves its behavior. Explain the tradeoffs before editing.',
  ],
  'file.explain': [
    codeIcon,
    'What does this file do?',
    'Walk me through the current file. What is it for and how do its main parts work together?',
  ],
  'file.review': [
    searchIcon,
    'What could be improved?',
    'Review this file for mistakes, unclear assumptions and missing details. Suggest concrete improvements.',
  ],
  'file.callers': [
    searchIcon,
    'Where is it used?',
    'Where does the project use this file? Show me one path from a caller into it.',
  ],
  'file.coverage': [
    flaskIcon,
    'What tests cover it?',
    'Which tests cover the current file? Identify one important case they miss.',
  ],
  'file.conflict': [
    gitForkIcon,
    'Compare both sides of this conflict',
    'Explain both sides of the unresolved conflicts in this file and suggest a resolution that preserves their intended behavior.',
  ],
  'file.impact': [
    gitForkIcon,
    'How do my changes affect callers?',
    'Trace the local Git changes in this file to its callers. Point out behavior changes and broken assumptions.',
  ],
  'buffer.review': [
    searchIcon,
    'Review my unsaved edits',
    'Compare the attached unsaved buffer with the saved file. Flag mistakes and unintended changes.',
  ],
  'docs.accuracy': [
    searchIcon,
    'Is anything out of date?',
    'Check this document against the implementation. Cite any claims, paths or commands that no longer match.',
  ],
  'docs.prerequisites': [
    listIcon,
    'What might confuse a newcomer?',
    'Read this as a first-time contributor. Identify missing prerequisites and the first unclear step.',
  ],
  'docs.examples': [
    pageIcon,
    'Check the examples',
    'Check the examples against the current code and suggest corrections with expected output.',
  ],
  'docs.links': [
    pageIcon,
    'Check links and anchors',
    'Check local links and heading anchors in this document. Point out broken references and suggest the correct targets.',
  ],
  'ci.triggers': [
    gitForkIcon,
    'When does this pipeline run?',
    'Trace triggers, branch filters and job dependencies. Explain what runs for a pull request.',
  ],
  'ci.reproduce': [
    terminalIcon,
    'Reproduce a CI check locally',
    'Find the checks in this pipeline that I can run locally. Show the matching versions, setup and commands.',
  ],
  'ci.skipped': [
    searchIcon,
    'Why might a check be skipped?',
    'Review job conditions and path filters for cases where an important change could bypass a required check.',
  ],
  'ci.permissions': [
    listIcon,
    'Which permissions do jobs need?',
    'Match the permissions of each job in this pipeline to the steps that need them. Identify unnecessary access.',
  ],
  'manifest.build': [
    terminalIcon,
    'How do I build and test this?',
    'Use this manifest and the project documentation to find build and test commands. Include required tool versions.',
  ],
  'manifest.dependencies': [
    searchIcon,
    'Which dependencies look unused?',
    'Trace dependencies to imports, scripts and configuration. Flag likely unused entries and explain how to verify each one.',
  ],
  'manifest.versions': [
    gitForkIcon,
    'Do local and CI versions match?',
    'Compare runtime and dependency versions in this manifest with lockfiles and CI. Identify mismatches that could break a clean build.',
  ],
  'test.missing': [
    flaskIcon,
    'What cases are missing?',
    'Compare these tests with the implementation. Identify one uncovered behavior and sketch a failing test with a concrete input and assertion.',
  ],
  'test.run': [
    terminalIcon,
    'How do I run just these tests?',
    'Find the test runner and show the command to run just this test file, then a single test in it.',
  ],
  'test.flaky': [
    searchIcon,
    'Could these tests be flaky?',
    'Check these tests for timing assumptions, shared state and order dependencies. Show how to reproduce and remove any flakiness.',
  ],
  'test.trace': [
    mapIcon,
    'Trace the code under test',
    'Follow one test from setup through the implementation to its assertion. Show where mocks replace real behavior.',
  ],
  'config.overrides': [
    listIcon,
    'Which settings take effect?',
    'Trace how this configuration is loaded, including defaults, inherited settings and overrides.',
  ],
  'config.consumers': [
    searchIcon,
    'What depends on this config?',
    'Find the scripts, builds and services that use this configuration. Explain what would break if it changed.',
  ],
  'config.validate': [
    terminalIcon,
    'How can I validate it?',
    'Find a local check for this configuration and explain what output would confirm it works.',
  ],
  'workspace.map': [
    mapIcon,
    'How do these projects fit together?',
    'Map the open workspace folders. Explain what each contains and where they depend on each other.',
  ],
  'workspace.startOrder': [
    terminalIcon,
    'How do I run them together?',
    'Check setup instructions in each workspace folder. List prerequisites and startup order without running anything.',
  ],
  'workspace.trace': [
    searchIcon,
    'Trace a feature across projects',
    'Trace a feature through the relevant workspace folders. If the projects are independent, explain their boundaries.',
  ],
  'general.debug': [
    searchIcon,
    'Help me debug an error',
    'Help me understand this error and decide what to check first:\n\n',
  ],
  'general.explain': [
    codeIcon,
    'Explain a code snippet',
    'Explain what this code does in plain language:\n\n',
  ],
  'project.plan': [
    listIcon,
    'Plan a first version',
    'Help me define the smallest useful first version of this project. Ask about my goals before suggesting a plan.',
  ],
  'project.stack': [
    codeIcon,
    'Choose a tech stack',
    'Ask what I want to build and where it will run, then compare two simple technology choices.',
  ],
  'project.structure': [
    folderIcon,
    'Set up the project structure',
    'Ask what kind of project I want, then propose a minimal folder structure, a first test and a way to run it. Wait for my approval before creating files.',
  ],
  'project.entry': [
    mapIcon,
    'Where does this app start?',
    'Where does this app start? Show me the entry point and trace what loads first.',
  ],
  'project.setup': [
    terminalIcon,
    'How do I run it locally?',
    'How do I run this project locally? Check the README and scripts, then list the steps without running them.',
  ],
  'merge.explain': [
    gitForkIcon,
    'What is each side trying to do?',
    'List the unresolved conflicts. For each one, explain what changed on both sides relative to the common ancestor.',
  ],
  'merge.resolve': [
    codeIcon,
    'Plan a safe resolution',
    'Propose a resolution for each conflict that preserves the intent of both sides. Call out decisions I need to make before editing.',
  ],
  'merge.verify': [
    flaskIcon,
    'How can I verify the merge?',
    'Identify checks that exercise behavior from both sides and show how to check for leftover conflict markers.',
  ],
  'diff.review': [
    searchIcon,
    'Review my local changes',
    'Review my local changes in this folder, including new files. Flag concrete bugs and missing tests, with file and line references.',
  ],
  'diff.staged': [
    searchIcon,
    'Review my staged changes',
    'Review only the staged diff for regressions and missing tests. Cite files and lines.',
  ],
  'diff.independence': [
    gitForkIcon,
    'Is the staged work self-contained?',
    'Would the staged snapshot build and pass tests on its own? Identify missing pieces without changing the index.',
  ],
  'diff.summary': [
    listIcon,
    'Summarize my changes',
    'Group my local changes by intent. Explain the user-visible effects and flag unrelated edits that belong in a separate commit.',
  ],
  'diff.tests': [
    flaskIcon,
    'Which tests cover my changes?',
    'Match my local changes to existing tests. Show the smallest set of commands to verify them and identify one missing regression case.',
  ],
  'branch.review': [
    searchIcon,
    'Review this branch for bugs',
    'Review this branch against its merge base with the default branch. Prioritize concrete regressions and cite files and lines.',
  ],
  'branch.tests': [
    flaskIcon,
    'What should I test before merging?',
    'Compare this branch with the default branch. Identify coverage gaps and suggest focused tests for the changed behavior.',
  ],
  'branch.regression': [
    flaskIcon,
    'Would a test catch the original bug?',
    'Use the diff against the default branch to identify the bug this branch addresses. Propose a test that fails before the fix and passes after it.',
  ],
} satisfies Record<string, Copy>;

type Action = keyof typeof actions | 'error.diagnose' | 'branch.compare' | 'project.tests';
type Base = [Action, Action, Action];
interface Starters {
  title: string;
  scope: string;
  icon: string;
  prompts: { id: Action; icon: string; label: string; draft: string }[];
}

const groups: Action[][] = [
  ['diff.staged', 'diff.review'],
  ['test.missing', 'file.coverage', 'diff.tests', 'branch.regression', 'branch.tests'],
  ['test.run', 'project.tests'],
];

// One target per list. Candidates arrive in rank order, so a preferred alias
// replaces the copy in the original slot without moving anything else.
function rank(candidates: (Action | undefined)[]) {
  const ranked = new Map<Action, Action>();
  for (const id of candidates) {
    if (!id) continue;
    const group = groups.find((ids) => ids.includes(id));
    const key = group?.[0] ?? id;
    const prior = ranked.get(key);
    if (!prior || (group && group.indexOf(id) < group.indexOf(prior))) ranked.set(key, id);
  }
  return [...ranked.values()].slice(0, 5);
}

const tooling = new Map(
  Object.entries({
    'package-lock.json': 'npm',
    'pnpm-lock.yaml': 'pnpm',
    'bun.lock': 'Bun',
    'bun.lockb': 'Bun',
    'yarn.lock': 'Yarn',
    'uv.lock': 'uv',
    'Cargo.toml': 'Cargo',
    'go.mod': 'Go',
    Gemfile: 'Bundler',
    'pom.xml': 'Maven',
    'build.gradle': 'Gradle',
    'build.gradle.kts': 'Gradle',
    'composer.json': 'Composer',
    'Package.swift': 'Swift',
    'pubspec.yaml': 'Dart',
    'CMakeLists.txt': 'CMake',
    'global.json': '.NET',
  })
);

function testPrompt(manifests: string[] = []): Copy {
  const tools = new Set(manifests.map((name) => tooling.get(name)).filter(Boolean));
  const managers = ['npm', 'pnpm', 'Bun', 'Yarn'].filter((tool) => tools.has(tool));
  if (manifests.includes('package.json') && !managers.length) tools.add('JavaScript');
  if (
    !tools.has('uv') &&
    (manifests.includes('pyproject.toml') || manifests.includes('requirements.txt'))
  )
    tools.add('Python');
  if (tools.size > 1 && managers.length <= 1)
    return [
      flaskIcon,
      'How do I test each part?',
      `Check which tools this project uses for ${[...tools].toSorted().join(' and ')}. Show how to run each test suite and what CI runs together.`,
    ];
  const [tool] = tools;
  if (tool && tools.size === 1)
    return [
      flaskIcon,
      `How do I run the ${tool} tests?`,
      `Check the ${tool} project files and CI for the test runner. Show the exact commands for the full suite and one test file, including any setup.`,
    ];
  return [
    flaskIcon,
    'How do I run the tests?',
    'How do I run the tests? Show me the commands for the full suite and for one test file.',
  ];
}

interface FileActions {
  base: Base;
  extra?: Action;
}

function fileActions(path: string, prose: boolean): FileActions {
  const name = getLeafPathName(path);
  if (prose)
    return { base: ['docs.accuracy', 'docs.prerequisites', 'docs.examples'], extra: 'docs.links' };
  if (/(?:^|[\\/])(?:\.github[\\/]workflows[\\/].+\.ya?ml|\.gitlab-ci\.ya?ml)$/i.test(path))
    return { base: ['ci.triggers', 'ci.reproduce', 'ci.skipped'], extra: 'ci.permissions' };
  if (
    /^(?:package\.json|pyproject\.toml|cargo\.toml|go\.mod|pom\.xml|build\.gradle(?:\.kts)?|composer\.json|gemfile|pubspec\.yaml)$/i.test(
      name
    )
  )
    return { base: ['manifest.build', 'manifest.dependencies', 'manifest.versions'] };
  if (
    /(?:^|[\\/])(?:__tests__|tests?|spec|e2e)[\\/]/i.test(path) ||
    /^test[_.]|(?:\.(?:spec|test|e2e)|_test)(?:\.[^.]+)?$|Tests?\.(?:java|kt|cs|swift)$/i.test(name)
  )
    return { base: ['test.missing', 'test.run', 'test.flaky'], extra: 'test.trace' };
  if (
    /^(?:tsconfig(?:\..*)?\.json|.*\.config\.[^.]+|dockerfile(?:\..*)?|(?:docker-)?compose\.ya?ml|makefile)$/i.test(
      name
    )
  )
    return { base: ['config.overrides', 'config.consumers', 'config.validate'] };
  return { base: ['file.explain', 'file.callers', 'file.coverage'] };
}

export function chatStarters(
  editor: EditorContext,
  folderPath: string | null,
  live: boolean,
  project?: StarterContext
): Starters {
  const folders = editor.workspaceFolders ?? [];
  const file = live ? (editor.editorText ?? editor.activeFile) : null;
  const git = isSameWorkspacePath(project?.path, folderPath) ? project : undefined;
  const branch = git?.branch;
  const base = git?.defaultBranch;
  const conflicts = git?.changeKind === 'conflicts' || git?.fileStatus === 'conflict';
  const compare = !conflicts && branch && base && branch !== base ? 'branch.compare' : undefined;
  let errorLine: number | undefined;

  function copy(id: Action): Copy {
    if (id === 'error.diagnose')
      return [
        searchIcon,
        `Explain the error on line ${errorLine}`,
        `Trace the error at line ${errorLine} in the current file to its cause. Suggest the smallest fix and a check that would catch it again.`,
      ];
    if (id === 'branch.compare' && base)
      return file
        ? [
            gitForkIcon,
            'What changed here on this branch?',
            `Check whether this file changed since the merge base with the default branch (${base}). Explain any committed behavior changes and how callers are affected.`,
          ]
        : [
            gitForkIcon,
            base.length > 20 ? 'Compare with the default branch' : `What changed since ${base}?`,
            `Summarize this branch's changes since its merge base with the default branch (${base}). Separate any uncommitted changes.`,
          ];
    if (id === 'project.tests') return testPrompt(git?.manifests);
    if (id === 'project.setup' && git?.manifests?.includes('Dockerfile'))
      return [
        terminalIcon,
        'How do I run it in Docker?',
        'Check the Dockerfile and project docs. Show the local build and run commands, required environment variables and exposed ports.',
      ];
    if (id === 'branch.compare')
      throw new Error('Branch comparison requires a known default branch');
    return actions[id];
  }
  function list(
    title: string,
    scope: string,
    icon: string,
    starting: Base,
    extras: (Action | undefined)[] = []
  ): Starters {
    const prompts = rank([...extras, ...starting]).map((id) => {
      const [source, label, draft] = copy(id);
      return { id, icon: source, label, draft };
    });
    return { title, scope, icon, prompts };
  }

  if (file) {
    const name = getLeafPathName(file.relativePath || file.path || '');
    const prose =
      /^(?:markdown|asciidoc|restructuredtext)$/i.test(file.language) ||
      /^(?:readme(?:\..*)?|.*\.(?:mdx?|rst))$/i.test(name);
    const selection =
      editor.editorText?.kind === 'selection' ? editor.editorText.range : editor.selection;
    for (const item of editor.diagnostics) {
      if (item.severity !== 'error' || !isSameWorkspacePath(item.path, file.path)) continue;
      if (
        selection &&
        (item.line > selection.endLine || (item.endLine ?? item.line) < selection.startLine)
      )
        continue;
      errorLine = Math.min(errorLine ?? Infinity, item.line);
    }
    const diagnose = errorLine !== undefined ? 'error.diagnose' : undefined;
    if (selection) {
      const { startLine, endLine } = selection;
      const lines =
        startLine === endLine ? `Line ${startLine}` : `Lines ${startLine} to ${endLine}`;
      return list(
        'Ask about this selection',
        `${name} · ${lines}`,
        frameSelectIcon,
        prose
          ? ['selection.clarify', 'selection.verify', 'selection.example']
          : ['selection.explain', 'selection.edgeCases', 'selection.simplify'],
        [diagnose]
      );
    }
    const buffer =
      editor.editorText?.kind === 'dirty-buffer' && file.path ? 'buffer.review' : undefined;
    const root =
      folderPath ??
      folders.find((item) => getRelativePathWithinWorkspace(file.path, item.path) !== null)?.path;
    const relative = getRelativePathWithinWorkspace(file.path, root);
    if (!relative)
      return list(
        'Start with this file',
        name,
        pageIcon,
        ['file.explain', 'file.review', 'project.plan'],
        [diagnose, buffer]
      );
    const specific = fileActions(relative, prose);
    return list(
      'Ask about this file',
      branch ? `${name} · ${branch}` : name,
      pageIcon,
      specific.base,
      [
        diagnose,
        git?.fileStatus === 'conflict' ? 'file.conflict' : undefined,
        buffer,
        !conflicts && git?.fileStatus === 'changed' ? 'file.impact' : undefined,
        compare,
        specific.extra,
      ]
    );
  }
  if (!folderPath && folders.length > 1)
    return list(
      'Explore this workspace',
      `${folders.length} folders · ${folders.map((folder) => folder.name).join(', ')}`,
      folderIcon,
      ['workspace.map', 'workspace.startOrder', 'workspace.trace']
    );
  if (!folderPath)
    return list('What are you working on?', 'No folder open', emptyPageIcon, [
      'general.debug',
      'general.explain',
      'project.plan',
    ]);
  const name =
    folders.find((item) => isSameWorkspacePath(item.path, folderPath))?.name ||
    getLeafPathName(folderPath);
  const scope = branch ? `${name} · ${branch}` : name;
  if (conflicts)
    return list('Resolve merge conflicts', scope, gitForkIcon, [
      'merge.explain',
      'merge.resolve',
      'merge.verify',
    ]);
  if (git?.empty)
    return list('What should we build?', scope, folderIcon, [
      'project.plan',
      'project.stack',
      'project.structure',
    ]);
  if (git?.changed)
    return list(
      'Review your changes',
      scope,
      gitForkIcon,
      [
        'diff.review',
        git.changeKind === 'mixed' ? 'diff.independence' : 'diff.summary',
        'diff.tests',
      ],
      [git.changeKind ? 'diff.staged' : 'diff.review', compare]
    );
  if (compare && branch)
    return list('Explore this branch', scope, gitForkIcon, [
      'branch.compare',
      'branch.review',
      /^(?:bugfix|fix|hotfix)\//i.test(branch) ? 'branch.regression' : 'branch.tests',
    ]);
  return list('Where should we start?', scope, folderIcon, [
    'project.entry',
    'project.setup',
    'project.tests',
  ]);
}
