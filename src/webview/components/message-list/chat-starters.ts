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

interface Starters {
  title: string;
  scope: string;
  icon: string;
  prompts: [icon: string, label: string, draft: string][];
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
    if (selection) {
      const { startLine, endLine } = selection;
      return {
        title: 'Ask about this selection',
        scope: `${name} · ${startLine === endLine ? `Line ${startLine}` : `Lines ${startLine} to ${endLine}`}`,
        icon: frameSelectIcon,
        prompts: [
          [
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
    if ((!folderPath && !folders?.length) || (inProject && project?.empty)) {
      return {
        title: 'Start with this file',
        scope: name,
        icon: pageIcon,
        prompts: [
          [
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
        [
          codeIcon,
          'What does this file do?',
          `What does ${name} do? Walk me through its main functions and how they work together.`,
        ],
        inProject && feature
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
  if (feature) {
    return {
      title: 'Explore this branch',
      scope,
      icon: gitForkIcon,
      prompts: [
        [
          gitForkIcon,
          base.length > 20 ? 'Compare with the default branch' : `What changed since ${base}?`,
          `Summarize this branch's changes since its merge base with the default branch (${base}). Separate any uncommitted changes.`,
        ],
        [
          searchIcon,
          'Review this branch for bugs',
          `Review this branch against its merge base with the default branch (${base}). Prioritize concrete regressions and cite files and lines.`,
        ],
        [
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
      project?.changed
        ? [
            searchIcon,
            'Review my local changes',
            'Review staged and unstaged changes in this project. Flag concrete bugs and missing tests, with file and line references.',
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
      [
        flaskIcon,
        'How do I run the tests?',
        'How do I run the tests? Show me the commands for the full suite and for one test file.',
      ],
    ],
  };
}
