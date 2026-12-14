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

type Prompt = [icon: string, label: string, draft: string];

interface Starters {
  title: string;
  scope: string;
  icon: string;
  prompts: [Prompt, Prompt, Prompt];
}

const TOOL_MARKERS = new Map(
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

function testPrompt(manifests: string[] = []): Prompt {
  const tools = new Set(manifests.map((name) => TOOL_MARKERS.get(name)).filter(Boolean));
  if (
    manifests.includes('package.json') &&
    !['npm', 'pnpm', 'Bun', 'Yarn'].some((tool) => tools.has(tool))
  )
    tools.add('JavaScript');
  if (
    !manifests.includes('uv.lock') &&
    (manifests.includes('pyproject.toml') || manifests.includes('requirements.txt'))
  )
    tools.add('Python');
  if (tools.size > 1)
    return [
      flaskIcon,
      'How do I test each part?',
      `I see signs of ${[...tools].join(' and ')}. Check which tools the project actually uses. Show how to run each test suite and what CI runs together.`,
    ];
  const [tool] = tools;
  return tool
    ? [
        flaskIcon,
        `How do I run the ${tool} tests?`,
        `Check the ${tool} project files and CI for the test runner. Show the exact commands for the full suite and one test file, including any setup.`,
      ]
    : [
        flaskIcon,
        'How do I run the tests?',
        'How do I run the tests? Show me the commands for the full suite and for one test file.',
      ];
}

function filePrompts(path: string, language: string): Starters['prompts'] | undefined {
  const name = getLeafPathName(path);
  if (
    /^(?:markdown|asciidoc|restructuredtext)$/.test(language) ||
    /^(?:readme(?:\..*)?|.*\.(?:mdx?|rst))$/i.test(name)
  )
    return [
      [
        searchIcon,
        'Is anything out of date?',
        'Check this document against the implementation. Cite any claims, paths or commands that no longer match.',
      ],
      [
        listIcon,
        'What might confuse a newcomer?',
        'Read this as a first-time contributor. Identify missing prerequisites and the first unclear step.',
      ],
      [
        pageIcon,
        'Check the examples',
        'Check the examples in this document against the current code and suggest corrections with expected output.',
      ],
    ];
  if (/(?:^|[\\/])\.github[\\/]workflows[\\/]|(?:^|[\\/])\.gitlab-ci\.ya?ml$/i.test(path))
    return [
      [
        gitForkIcon,
        'When does this pipeline run?',
        'Trace the triggers, branch filters and job dependencies in this pipeline. Explain what runs for a pull request.',
      ],
      [
        terminalIcon,
        'Reproduce a CI check locally',
        'Find the checks in this pipeline that I can run locally. Show the matching versions, setup and commands.',
      ],
      [
        searchIcon,
        'Why might a check be skipped?',
        'Review job conditions and path filters for cases where an important change could bypass a required check.',
      ],
    ];
  if (
    /^(?:package\.json|pyproject\.toml|cargo\.toml|go\.mod|pom\.xml|build\.gradle(?:\.kts)?|composer\.json|gemfile|pubspec\.yaml)$/i.test(
      name
    )
  )
    return [
      [
        terminalIcon,
        'How do I build and test this?',
        'Use this manifest and the project documentation to find the build and test commands. Include required tool versions.',
      ],
      [
        searchIcon,
        'Which dependencies look unused?',
        'Trace dependencies in this manifest to their imports, scripts and configuration. Flag likely unused entries and explain how to verify each one.',
      ],
      [
        gitForkIcon,
        'Do local and CI versions match?',
        'Compare runtime and dependency versions in this manifest with lockfiles and CI. Identify any mismatch that could break a clean build.',
      ],
    ];
  if (
    /(?:^|[\\/])(?:__tests__|tests?|spec|e2e)[\\/]/i.test(path) ||
    /^(?:test_|test\.)|[._-](?:spec|test|e2e)(?:[._-]|$)|Tests?\.(?:java|kt|cs|swift)$/i.test(name)
  )
    return [
      [
        flaskIcon,
        'What cases are missing?',
        'Compare these tests with the implementation. Identify one uncovered behavior and sketch a failing test with a concrete input and assertion.',
      ],
      [
        terminalIcon,
        'How do I run just these tests?',
        'Find the test runner and show the command to run just this test file, then a single test in it.',
      ],
      [
        searchIcon,
        'Could these tests be flaky?',
        'Check these tests for timing assumptions, shared state and order dependencies. Show how to reproduce and remove any flakiness.',
      ],
    ];
  if (
    /^(?:tsconfig(?:\..*)?\.json|.*\.config\.[^.]+|dockerfile(?:\..*)?|(?:docker-)?compose\.ya?ml|makefile)$/i.test(
      name
    )
  )
    return [
      [
        listIcon,
        'Which settings take effect?',
        'Trace how this configuration is loaded, including defaults, inherited settings and overrides.',
      ],
      [
        searchIcon,
        'What depends on this config?',
        'Find the scripts, builds and services that use this configuration. Explain what would break if it changed.',
      ],
      [
        terminalIcon,
        'How can I validate it?',
        'Find a local check for this configuration and explain what output would confirm it works.',
      ],
    ];
  return undefined;
}

export function chatStarters(
  editor: EditorContext,
  folderPath: string | null,
  live: boolean,
  project?: StarterContext
): Starters {
  const folders = editor.workspaceFolders;
  const file = live ? (editor.editorText ?? editor.activeFile) : null;
  const branch = project?.branch;
  const base = project?.defaultBranch;
  const feature = branch && base && branch !== base;
  if (file) {
    const name = getLeafPathName(file.relativePath || file.path || '');
    const selection =
      editor.editorText?.kind === 'selection' ? editor.editorText.range : editor.selection;
    const problem = editor.diagnostics.find(
      (item) =>
        item.severity === 'error' &&
        isSameWorkspacePath(item.path, file.path) &&
        (!selection ||
          (item.line <= selection.endLine && (item.endLine ?? item.line) >= selection.startLine))
    );
    const diagnose: Prompt | undefined = problem
      ? [
          searchIcon,
          `Explain the error on line ${problem.line}`,
          `Trace the error at line ${problem.line} in the current file to its cause. Suggest the smallest fix and a check that would catch it again.`,
        ]
      : undefined;
    const docs = /^(?:markdown|asciidoc|restructuredtext)$/.test(file.language);
    if (selection) {
      const { startLine, endLine } = selection;
      return {
        title: 'Ask about this selection',
        scope: `${name} · ${startLine === endLine ? `Line ${startLine}` : `Lines ${startLine} to ${endLine}`}`,
        icon: frameSelectIcon,
        prompts: docs
          ? [
              diagnose ?? [
                pageIcon,
                'Make this passage clearer',
                'Rewrite the selected passage for clarity. Keep the technical meaning, links and examples intact.',
              ],
              [
                searchIcon,
                'Check these claims',
                'Verify the selected statements against the code. Cite discrepancies and suggest corrected wording.',
              ],
              [
                listIcon,
                'Add a concrete example',
                'Write a short example that illustrates the selected passage using the actual project API.',
              ],
            ]
          : [
              diagnose ?? [
                codeIcon,
                'Explain this code step by step',
                'Explain the selected code step by step. Use one example to show how the data changes.',
              ],
              [
                searchIcon,
                'What edge cases could break it?',
                'What edge cases could break this selection? Show the input and expected behavior for each.',
              ],
              [
                listIcon,
                'Could this be simpler?',
                'Suggest a simpler version of the selected code that preserves its behavior. Explain the tradeoffs before editing.',
              ],
            ],
      };
    }
    const inProject = file.path && getRelativePathWithinWorkspace(file.path, folderPath) !== null;
    const review: Prompt | undefined =
      editor.editorText?.kind === 'dirty-buffer'
        ? [
            searchIcon,
            'Review my unsaved edits',
            'Review the attached unsaved buffer. Compare it with the saved file if available and flag mistakes or unintended changes.',
          ]
        : undefined;
    const resolve: Prompt | undefined =
      inProject && project?.changeKind === 'conflicts'
        ? [
            gitForkIcon,
            'Check for merge conflicts',
            'Check how the unresolved conflicts affect this file. Compare both sides and propose a resolution that preserves their intended behavior.',
          ]
        : undefined;
    const first = resolve ?? diagnose ?? review;
    const specialized = filePrompts(file.relativePath || name, file.language);
    if (specialized) {
      return {
        title: 'Ask about this file',
        scope: inProject && branch ? `${name} · ${branch}` : name,
        icon: pageIcon,
        prompts: first ? [first, specialized[0], specialized[1]] : specialized,
      };
    }
    if ((!folderPath && !folders?.length) || (inProject && project?.empty)) {
      return {
        title: 'Start with this file',
        scope: name,
        icon: pageIcon,
        prompts: [
          first ?? [
            pageIcon,
            'Explain this file',
            'Explain the current file in plain language. What is it for and what should I pay attention to?',
          ],
          [
            searchIcon,
            'What could be improved?',
            'Review this file for mistakes, unclear assumptions and missing details. Suggest concrete improvements.',
          ],
          [
            listIcon,
            'Plan a project around it',
            'Use this file as a starting point. Ask about my goals, then outline a small working project and a first test.',
          ],
        ],
      };
    }
    return {
      title: 'Ask about this file',
      scope: inProject && branch ? `${name} · ${branch}` : name,
      icon: pageIcon,
      prompts: [
        first ?? [
          codeIcon,
          'What does this file do?',
          `What does ${name} do? Walk me through its main functions and how they work together.`,
        ],
        inProject && project?.changed
          ? [
              gitForkIcon,
              'How do my changes affect this file?',
              'Trace my staged and unstaged changes to this file and its callers. Point out any behavior change or broken assumption, even if this file itself is unchanged.',
            ]
          : inProject && feature
            ? [
                gitForkIcon,
                'What changed here on this branch?',
                `Compare ${name} with the merge base of the current branch and the default branch (${base}). Explain any behavior changes and how callers are affected.`,
              ]
            : [
                searchIcon,
                'Where is it used?',
                `Where does the project use ${name}? Show me one path from a caller into this file.`,
              ],
        inProject && branch && branch === base
          ? [
              gitForkIcon,
              'What changed here recently?',
              `Summarize recent changes to ${name} on the default branch (${base}). Explain which behavior or tests they affected.`,
            ]
          : [
              flaskIcon,
              'What tests cover it?',
              `Which tests cover ${name}? Identify one important case they miss.`,
            ],
      ],
    };
  }
  if (!folderPath && folders && folders.length > 1) {
    return {
      title: 'Explore this workspace',
      scope: `${folders.length} folders · ${folders.map((folder) => folder.name).join(', ')}`,
      icon: folderIcon,
      prompts: [
        [
          mapIcon,
          'How do these projects fit together?',
          'Map the open workspace folders. Explain what each contains and where they depend on each other.',
        ],
        [
          terminalIcon,
          'How do I run them together?',
          'Check the setup instructions in each workspace folder. List prerequisites and startup order without running anything.',
        ],
        [
          searchIcon,
          'Trace a feature across projects',
          'Find a feature that spans workspace folders and trace it through the relevant files. If the projects are independent, explain their boundaries.',
        ],
      ],
    };
  }
  if (!folderPath) {
    return {
      title: 'What are you working on?',
      scope: 'No folder open',
      icon: emptyPageIcon,
      prompts: [
        [
          searchIcon,
          'Help me debug an error',
          'Help me understand this error and decide what to check first:\n\n',
        ],
        [codeIcon, 'Explain a code snippet', 'Explain what this code does in plain language:\n\n'],
        [
          listIcon,
          'Plan a small project',
          'Help me plan the smallest working version of this idea: ',
        ],
      ],
    };
  }
  const folder = folders?.find((item) => isSameWorkspacePath(item.path, folderPath));
  const name = folder?.name || getLeafPathName(folderPath);
  const scope = branch ? `${name} · ${branch}` : name;
  if (project?.changeKind === 'conflicts') {
    return {
      title: 'Resolve merge conflicts',
      scope,
      icon: gitForkIcon,
      prompts: [
        [
          gitForkIcon,
          'What is each side trying to do?',
          'List the unresolved conflicts. For each one, explain what changed on both sides relative to the common ancestor.',
        ],
        [
          codeIcon,
          'Plan a safe resolution',
          'Propose a resolution for each conflict that preserves the intent of both sides. Call out decisions I need to make before editing.',
        ],
        [
          flaskIcon,
          'How can I verify the merge?',
          'Identify checks that exercise behavior from both sides of these conflicts and show how to check for leftover conflict markers.',
        ],
      ],
    };
  }
  if (project?.empty) {
    return {
      title: 'What should we build?',
      scope,
      icon: folderIcon,
      prompts: [
        [
          listIcon,
          'Plan a first version',
          'Help me define the smallest useful first version of this project. Ask about my goals before suggesting a plan.',
        ],
        [
          codeIcon,
          'Choose a tech stack',
          'Ask what I want to build and where it will run, then compare two simple technology choices.',
        ],
        [
          folderIcon,
          'Set up the project structure',
          'Ask what kind of project I want, then propose a minimal folder structure, a first test and a way to run it. Wait for my approval before creating files.',
        ],
      ],
    };
  }
  const compare: Prompt | undefined = feature
    ? [
        gitForkIcon,
        base.length > 20 ? 'Compare with the default branch' : `What changed since ${base}?`,
        `Summarize this branch's changes since its merge base with the default branch (${base}). Separate any uncommitted changes.`,
      ]
    : undefined;
  if (project?.changed) {
    return {
      title: 'Review your changes',
      scope,
      icon: gitForkIcon,
      prompts: [
        project.changeKind
          ? [
              searchIcon,
              'Review my staged changes',
              'Review only the staged diff for regressions and missing tests. Cite files and lines, and flag any reliance on unstaged work.',
            ]
          : [
              searchIcon,
              'Review my local changes',
              'Review my local changes in this folder, including new files. Flag concrete bugs and missing tests, with file and line references.',
            ],
        project.changeKind === 'mixed'
          ? [
              gitForkIcon,
              'Is the staged work self-contained?',
              'Compare staged and unstaged changes. Would the staged snapshot build and pass tests on its own? Identify missing pieces without changing the index.',
            ]
          : (compare ?? [
              listIcon,
              'Summarize my changes',
              'Group my local changes by intent. Explain the user-visible effects and flag unrelated edits that belong in a separate commit.',
            ]),
        [
          flaskIcon,
          'Which tests cover my changes?',
          'Match my local changes to existing tests. Show the smallest set of commands to verify them and identify one missing regression case.',
        ],
      ],
    };
  }
  if (feature && compare) {
    return {
      title: 'Explore this branch',
      scope,
      icon: gitForkIcon,
      prompts: [
        compare,
        [
          searchIcon,
          'Review this branch for bugs',
          `Review this branch against its merge base with the default branch (${base}). Prioritize concrete regressions and cite files and lines.`,
        ],
        /^(?:bugfix|fix|hotfix)[/-]/i.test(branch)
          ? [
              flaskIcon,
              'Would a test catch the original bug?',
              `Use the diff against ${base} to identify the bug this branch addresses. Propose a regression test that fails before the fix and passes after it.`,
            ]
          : [
              flaskIcon,
              'What should I test before merging?',
              `Compare this branch with the default branch (${base}). Identify gaps in coverage and suggest focused tests for the changed behavior.`,
            ],
      ],
    };
  }
  return {
    title: 'Where should we start?',
    scope,
    icon: folderIcon,
    prompts: [
      project?.manifests?.includes('Dockerfile')
        ? [
            terminalIcon,
            'How do I run it in Docker?',
            'Check the Dockerfile and project docs. Show the local build and run commands, required environment variables and exposed ports.',
          ]
        : [
            mapIcon,
            'Where does this app start?',
            'Where does this app start? Show me the entry point and trace what loads first.',
          ],
      branch
        ? [
            gitForkIcon,
            'What changed recently?',
            `Summarize recent commits on the ${branch === base ? 'default' : 'current'} branch (${branch}). Highlight changes that affect how I run or develop this project.`,
          ]
        : [
            terminalIcon,
            'How do I run it locally?',
            'How do I run this project locally? Check the README and scripts, then list the steps without running them.',
          ],
      testPrompt(project?.manifests),
    ],
  };
}
