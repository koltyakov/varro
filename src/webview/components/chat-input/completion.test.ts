import { describe, expect, it } from 'vitest';
import type { Agent, Session } from '../../types';
import {
  VARRO_VISION_AGENT_DESCRIPTION,
  VARRO_VISION_AGENT_PROMPT,
} from '../../../shared/vision-agent';
import { problemIdentity } from '../../lib/editor-problems';
import {
  applySlashCompletion,
  createMentionCompletionSource,
  getActiveCompletion,
  getCompletionSelection,
  getProblemCompletionItems,
  getInlineInsertionSuffix,
  getLeadingSlashCommand,
  getMentionCompletionItems,
  getMentionInsertionTrailingSpace,
  getSessionCompletionItems,
  getSessionReferenceIds,
  normalizeSessionLookupQuery,
  shouldPadInlineInsertion,
  shouldRequestMentionFileSearch,
} from './completion';

describe('getMentionCompletionItems', () => {
  it('hides already-added problems and counts only remaining choices in All', () => {
    const a = { path: '/repo/a.ts', line: 1, severity: 'error' as const, message: 'First problem' };
    const b = { ...a, path: '/repo/b.ts', message: 'Second problem' };
    const snapshot = { total: 2, diagnostics: [a, b] };
    const excluded = new Set([problemIdentity(a)]);
    const items = getProblemCompletionItems(snapshot, '', '/repo', excluded);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ label: 'All', detail: '1 workspace problem' });
    expect(items[1]).toMatchObject({ diagnostic: b });
    excluded.add(problemIdentity(b));
    expect(getProblemCompletionItems(snapshot, '', '/repo', excluded)).toEqual([]);
  });
  it('keeps multi-word and absolute-path searches inside the Problems picker', () => {
    const text = 'Explain /problems cannot find /repo/a.ts ts2307';
    expect(getActiveCompletion(text, text.length)).toEqual({
      type: 'slash',
      query: 'problems cannot find /repo/a.ts ts2307',
      start: 8,
      end: text.length,
    });
    expect(getActiveCompletion(`${text}\nordinary text`, text.length + 14)).toBeNull();
  });

  it('matches separate terms against full diagnostic text, paths, sources, and codes', () => {
    const diagnostic = {
      path: '/repo/playwright.config.ts',
      line: 1,
      severity: 'error' as const,
      source: 'ts',
      code: 2307,
      message: `${'Long message '.repeat(30)}cannot find module`,
    };
    const snapshot = {
      total: 2,
      diagnostics: [
        diagnostic,
        {
          path: '/repo/other.ts',
          line: 2,
          severity: 'warning' as const,
          message: 'Unused variable',
        },
      ],
    };
    const items = getProblemCompletionItems(snapshot, 'CANNOT module playwright TS2307', '/repo');
    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({ diagnostic });
    expect(getProblemCompletionItems(snapshot, 'warning unused other.ts', '/repo')).toHaveLength(2);
    expect(getProblemCompletionItems(snapshot, 'all', '/repo')).toEqual([
      expect.objectContaining({ label: 'All', diagnostic: null }),
    ]);
  });

  it('keeps All first and filters individual /problems entries', () => {
    const diagnostic = {
      path: '/repo/a.ts',
      line: 1,
      severity: 'error' as const,
      message: 'Missing value',
    };
    const items = getProblemCompletionItems({ total: 1, diagnostics: [diagnostic] }, '', '/repo');
    expect(items.map((item) => ('label' in item ? item.label : ''))).toEqual([
      'All',
      'Missing value',
    ]);
    const completion = getActiveCompletion('/problems ', 10);
    expect(completion).toMatchObject({ type: 'slash', query: 'problems ' });
    expect(getCompletionSelection(completion, items[0])).toEqual({
      type: 'attach-problems',
      diagnostic: null,
    });
    expect(getCompletionSelection(completion, items[1])).toEqual({
      type: 'attach-problems',
      diagnostic,
    });
    expect(
      getProblemCompletionItems({ total: 1, diagnostics: [diagnostic] }, 'other', '/repo')
    ).toHaveLength(0);
  });
  it('offers distinct tables alongside files and resolves selections by identity', () => {
    const tables = [
      { id: 'dev-users', name: 'main.users', dataSource: 'Development' },
      { id: 'test-users', name: 'main.users', dataSource: 'Test' },
    ];
    const source = createMentionCompletionSource({
      agents: [],
      files: [{ path: '/repo/users.sql', relativePath: 'users.sql', type: 'file' }],
      tables,
    });
    const items = getMentionCompletionItems({ rawQuery: 'users', source });
    expect(items.map((item) => item.type)).toEqual(['table', 'table', 'file']);
    expect(items[0]?.detail).toBe('Development · Table');
    expect(items[1]?.key).not.toBe(items[0]?.key);
    expect(getCompletionSelection(getActiveCompletion('@users', 6), items[0])).toEqual({
      type: 'apply-mention',
      value: '',
      table: tables[0],
    });
  });
  const agents: Agent[] = [
    {
      name: 'helper',
      description: 'Helpful agent',
      mode: 'all',
      permission: {
        edit: 'allow',
        bash: { '*': 'allow' },
      },
    },
  ];

  const files = [
    {
      path: '/workspace/README.md',
      relativePath: 'README.md',
      type: 'file' as const,
    },
  ];

  it('shows file results for bare filename queries', () => {
    const completions = getMentionCompletionItems({
      rawQuery: 'readme',
      agents,
      files,
    });

    expect(completions.some((item) => item.type === 'file' && item.label === 'README.md')).toBe(
      true
    );
  });

  it('keeps matching agents ahead of file results', () => {
    const completions = getMentionCompletionItems({
      rawQuery: 'help',
      agents,
      files: Array.from({ length: 10 }, (_, index) => ({
        path: `/workspace/help-${index}.ts`,
        relativePath: `help-${index}.ts`,
        type: 'file' as const,
      })),
    });

    expect(completions).toHaveLength(10);
    expect(completions[0]).toEqual(
      expect.objectContaining({ type: 'agent', label: 'helper', value: '@helper ' })
    );
  });

  it('shows only the agent role when permission data is missing', () => {
    // SAFETY: The server can omit permission despite the declared catalog type.
    const review = { name: 'review', mode: 'subagent' } as Agent;
    const completions = getMentionCompletionItems({
      rawQuery: '',
      agents: [
        review,
        { name: 'build', mode: 'all', permission: { edit: 'allow', bash: { '*': 'deny' } } },
      ],
      files,
    });

    expect(completions).toMatchObject([
      { type: 'agent', label: 'review', detail: 'Subagent', value: '@review ' },
      { type: 'agent', label: 'build', detail: 'Primary · Can edit · No bash' },
    ]);
  });

  it.each(['', 'vis', 'inspect'])('hides the automatic vision helper for query %j', (rawQuery) => {
    const mentionAgents: Agent[] = [
      ...agents,
      {
        name: 'vision',
        description: VARRO_VISION_AGENT_DESCRIPTION,
        prompt: VARRO_VISION_AGENT_PROMPT,
        mode: 'subagent',
        permission: [],
      },
      {
        name: 'vision-review',
        description: 'Inspect images manually',
        mode: 'subagent',
        permission: [],
      },
    ];
    const source = createMentionCompletionSource({ agents: mentionAgents, files: [] });
    const completions = getMentionCompletionItems({ rawQuery, source });
    expect(completions.some((item) => item.type === 'agent' && item.label === 'vision')).toBe(
      false
    );
    expect(
      completions.some((item) => item.type === 'agent' && item.label === 'vision-review')
    ).toBe(true);
    if (!rawQuery) expect(completions.some((item) => item.label === 'helper')).toBe(true);
    expect(mentionAgents.some((agent) => agent.name === 'vision')).toBe(true);
  });

  it('keeps workspace files available when their names match the hidden vision helper', () => {
    const completions = getMentionCompletionItems({
      rawQuery: 'vis',
      agents: [
        {
          name: 'vision',
          description: VARRO_VISION_AGENT_DESCRIPTION,
          prompt: VARRO_VISION_AGENT_PROMPT,
          mode: 'subagent',
          permission: [],
        },
      ],
      files: [{ path: '/workspace/vision.ts', relativePath: 'vision.ts', type: 'file' }],
    });
    expect(completions.map((item) => item.label)).toEqual(['vision.ts']);
  });

  it.each<Partial<Agent>>([
    { description: 'My custom vision agent' },
    { prompt: 'Review images using my custom instructions' },
    { prompt: undefined },
    { mode: 'all' },
  ])('keeps a custom vision agent available: %j', (overrides) => {
    const custom: Agent = {
      name: 'vision',
      description: VARRO_VISION_AGENT_DESCRIPTION,
      prompt: VARRO_VISION_AGENT_PROMPT,
      mode: 'subagent',
      permission: [],
      ...overrides,
    };
    const completions = getMentionCompletionItems({ rawQuery: '', agents: [custom], files: [] });
    expect(completions).toContainEqual(
      expect.objectContaining({ type: 'agent', label: 'vision', value: '@vision ' })
    );
  });

  it('terminates file mentions after selection', () => {
    const completions = getMentionCompletionItems({
      rawQuery: 'readme',
      agents,
      files,
    });

    const fileItem = completions.find(
      (item): item is Extract<(typeof completions)[number], { type: 'file' }> =>
        item.type === 'file'
    );

    expect(fileItem?.value).toBe('@README.md ');
  });

  it('shows file results for empty @ queries', () => {
    const completions = getMentionCompletionItems({
      rawQuery: '',
      agents,
      files,
      meta: { showFileSearchHint: true },
    });

    expect(completions.some((item) => item.type === 'agent' && item.label === 'helper')).toBe(true);
    expect(completions.some((item) => item.type === 'file')).toBe(false);
  });

  it('suppresses suggestions for exact agent and file matches', () => {
    expect(
      getMentionCompletionItems({
        rawQuery: 'helper',
        agents,
        files,
      })
    ).toEqual([]);

    expect(
      getMentionCompletionItems({
        rawQuery: 'README.md',
        agents,
        files,
      })
    ).toEqual([]);
  });

  it('formats directory mentions with a trailing slash', () => {
    const completions = getMentionCompletionItems({
      rawQuery: 'do',
      agents,
      files: [
        {
          path: '/workspace/docs',
          relativePath: 'docs',
          type: 'directory' as const,
        },
      ],
    });

    expect(completions).toContainEqual(
      expect.objectContaining({
        type: 'file',
        label: 'docs',
        detail: 'Folder',
        value: '@docs/',
      })
    );
  });
});

describe('shouldRequestMentionFileSearch', () => {
  it('skips duplicate mention file searches when the query text is unchanged', () => {
    expect(shouldRequestMentionFileSearch('readme', 'readme')).toBe(false);
    expect(shouldRequestMentionFileSearch('readme', 'read')).toBe(true);
    expect(shouldRequestMentionFileSearch('', 'readme')).toBe(true);
  });
});

describe('getActiveCompletion', () => {
  it.each([
    ['Use /skills', ''],
    ['Use /skills ', ''],
    ['Use /skills browser', 'browser'],
    ['Use /SKILLS\tweb', 'web'],
    ['Use\n/skills web', 'web'],
  ])('treats inline skills lookup %s as a dollar skill picker', (text, query) => {
    expect(getActiveCompletion(text, text.length)).toEqual({
      type: 'skill',
      query,
      start: text.toLowerCase().indexOf('/skills'),
      end: text.length,
    });
  });

  it('detects dollar skills only at token boundaries', () => {
    expect(getActiveCompletion('$', 1)).toEqual({ type: 'skill', query: '', start: 0, end: 1 });
    expect(getActiveCompletion('use $browser', 12)).toEqual({
      type: 'skill',
      query: 'browser',
      start: 4,
      end: 12,
    });
    expect(getActiveCompletion('cost$5', 6)).toBeNull();
    expect(getActiveCompletion('$browser ', 9)).toBeNull();
  });

  it('detects slash commands at token boundaries', () => {
    expect(getActiveCompletion('/rev', 4)).toEqual({
      type: 'slash',
      query: 'rev',
      start: 0,
      end: 4,
    });
    expect(getActiveCompletion('/skills ', 8)).toEqual({
      type: 'slash',
      query: 'skills ',
      start: 0,
      end: 8,
    });
    expect(getActiveCompletion('/skills browser', 15)).toEqual({
      type: 'slash',
      query: 'skills browser',
      start: 0,
      end: 15,
    });
    expect(getActiveCompletion('prefix /rev', 11)).toEqual({
      type: 'slash',
      query: 'rev',
      start: 7,
      end: 11,
    });
    expect(getActiveCompletion('prefix/path', 11)).toBeNull();
  });

  it('detects mention completions for the active token', () => {
    expect(getActiveCompletion('review @hel', 11)).toEqual({
      type: 'mention',
      query: 'hel',
      start: 7,
      end: 11,
    });
    expect(getActiveCompletion('review test', 11)).toBeNull();
  });

  it.each([
    '/usr/libexec/lsd',
    '/usr/libexec/',
    '//server/share/file.txt',
    '/repo\\file.txt',
    '/browser-bridge/file.md',
    '/browser-bridge\\file.md',
  ])('does not search slash commands for the path %s', (path) => {
    for (const text of [path, `Inspect ${path}`]) {
      expect(getActiveCompletion(text, text.length)).toBeNull();
    }
    // Moving the caret inside an already pasted path must not reopen the picker.
    expect(getActiveCompletion(path, 2)).toBeNull();
  });

  it('only allows a matching nested command at the end of the leading token', () => {
    const names = ['greetings/christmas/grinch'];
    for (const token of ['/gr/', '/gr/chrisgr', '/GR/CHRISGR']) {
      expect(getActiveCompletion(token, token.length, names)).toEqual({
        type: 'slash',
        query: token.slice(1),
        start: 0,
        end: token.length,
      });
    }
    for (const path of [
      '/gr/README.md',
      '/gr\\chrisgr',
      '//gr',
      '/gr//gr',
      'Inspect /gr/chrisgr',
    ]) {
      expect(getActiveCompletion(path, path.length, names)).toBeNull();
    }
    const pasted = '/gr/chrisgr/file.md';
    expect(getActiveCompletion(pasted, 2, names)).toBeNull();
    expect(getActiveCompletion(pasted, '/gr/chrisgr'.length, names)).toBeNull();
  });

  it('still offers explicit file and skill lookups containing path separators', () => {
    for (const [prefix, type] of [
      ['@', 'mention'],
      ['$', 'skill'],
    ]) {
      const text = `${prefix}/usr/libexec/lsd`;
      expect(getActiveCompletion(text, text.length)).toMatchObject({
        type,
        query: '/usr/libexec/lsd',
      });
    }
  });

  it('detects session completions for the active token', () => {
    expect(getActiveCompletion('compare &auth', 13)).toEqual({
      type: 'session',
      query: 'auth',
      start: 8,
      end: 13,
    });
  });

  it('opens session completions for a bare ampersand', () => {
    expect(getActiveCompletion('run both commands &', 19)).toEqual({
      type: 'session',
      query: '',
      start: 18,
      end: 19,
    });
  });

  it('rejects cursor positions outside the input bounds', () => {
    expect(getActiveCompletion('abc', -1)).toBeNull();
    expect(getActiveCompletion('abc', 4)).toBeNull();
  });
});

describe('applySlashCompletion', () => {
  it('opens the inline skills selector with a dollar without replacing surrounding prompt text', () => {
    expect(
      applySlashCompletion('Use /sk for this', { query: 'sk', start: 4, end: 7 }, '/skills ')
    ).toEqual({
      value: 'Use $ for this',
      cursor: 5,
    });
  });

  it('opens the inline skills selector at the end with a bare dollar', () => {
    expect(applySlashCompletion('Use /sk', { query: 'sk', start: 4, end: 7 }, '/skills ')).toEqual({
      value: 'Use $',
      cursor: 5,
    });
  });

  it('keeps leading skills lookup as a slash selector', () => {
    expect(
      applySlashCompletion(
        '/skills browser for this',
        { query: 'skills browser', start: 0, end: 15 },
        '/browser-bridge'
      )
    ).toEqual({
      value: '/browser-bridge for this',
      cursor: 24,
    });
  });
});

describe('getSessionCompletionItems', () => {
  const session: Session = {
    id: 'ses_auth',
    projectID: 'project-1',
    directory: '/workspace',
    title: 'Investigate authentication',
    version: '1.0.0',
    time: { created: 1, updated: 2 },
  };

  it('shows plain session titles and inserts stable session references', () => {
    expect(getSessionCompletionItems([session])).toEqual([
      expect.objectContaining({
        key: 'session:ses_auth',
        type: 'session',
        label: 'Investigate authentication',
        detail: '',
        value: 'session:ses_auth ',
        session,
      }),
    ]);
  });

  it('labels workspace-scoped sessions from metadata instead of their directory', () => {
    const workspaceFolders = [
      { name: 'Repo A', path: '/repo-a' },
      { name: 'Repo B', path: '/repo-b' },
    ];
    const workspaceSession = {
      ...session,
      directory: '/repo-a',
      workspaceScope: 'workspace' as const,
    };
    const folderSession = { ...session, id: 'ses_folder', directory: '/repo-b' };

    expect(getSessionCompletionItems([workspaceSession, folderSession], workspaceFolders)).toEqual([
      expect.objectContaining({ detail: 'Workspace', session: workspaceSession }),
      expect.objectContaining({ detail: 'Repo B', session: folderSession }),
    ]);
  });
});

describe('normalizeSessionLookupQuery', () => {
  it('accepts raw, singular, and plural session ID references', () => {
    expect(normalizeSessionLookupQuery('SES_AUTH')).toBe('ses_auth');
    expect(normalizeSessionLookupQuery('session:SES_AUTH')).toBe('ses_auth');
    expect(normalizeSessionLookupQuery('sessions:SES_AUTH')).toBe('ses_auth');
  });
});

describe('getSessionReferenceIds', () => {
  it('recognizes bare IDs, preserves case, and deduplicates canonical references', () => {
    expect(
      getSessionReferenceIds('Check (ses_otherProject), then session:ses_otherProject.')
    ).toEqual(['ses_otherProject']);
  });
  it('extracts canonical session markers from composer text', () => {
    expect(getSessionReferenceIds('Compare session:ses_first with session:ses-second.')).toEqual([
      'ses_first',
      'ses-second',
    ]);
  });
});

describe('getLeadingSlashCommand', () => {
  it('parses a leading slash command with optional arguments', () => {
    expect(getLeadingSlashCommand('/test')).toEqual({ name: 'test', spelling: 'test', args: '' });
    expect(getLeadingSlashCommand('/test --watch')).toEqual({
      name: 'test',
      spelling: 'test',
      args: '--watch',
    });
    expect(getLeadingSlashCommand('  /review branch  ')).toEqual({
      name: 'review',
      spelling: 'review',
      args: 'branch',
    });
  });

  it('rejects slash commands that are not the whole trimmed input', () => {
    expect(getLeadingSlashCommand('prefix /test')).toBeNull();
    expect(getLeadingSlashCommand('')).toBeNull();
  });

  it.each([
    ['/find-skills\n\n', ''],
    ['/find-skills\n\ntest', 'test'],
    ['/find-skills\ntest\ntest', 'test\ntest'],
    ['  /FIND-SKILLS first\n\nsecond  ', 'first\n\nsecond'],
    ['/find-skills\r\nfirst\r\nsecond', 'first\r\nsecond'],
  ])('preserves multiline arguments in %j', (input, args) => {
    expect(getLeadingSlashCommand(input)).toEqual({
      name: 'find-skills',
      spelling: input.includes('FIND-SKILLS') ? 'FIND-SKILLS' : 'find-skills',
      args,
    });
  });
});

describe('getCompletionSelection', () => {
  it.each(['bro', 'browser-bridge'])(
    'inserts the inline slash skill query %s as a skill reference',
    (query) => {
      const prefix = 'Please use ';
      const text = `${prefix}/${query} for this`;
      expect(
        getCompletionSelection(getActiveCompletion(text, prefix.length + query.length + 1), {
          key: 'skill:browser-bridge',
          type: 'slash',
          source: 'skill',
          name: 'browser-bridge',
          aliases: [],
          description: 'Control a browser',
          action: () => {},
        })
      ).toEqual({ type: 'apply-mention', value: '$[browser-bridge]' });
    }
  );

  it.each([
    ['review [日本語]', 'rev', '$[review%20%5B%E6%97%A5%E6%9C%AC%E8%AA%9E%5D]'],
    ['skills', 'ski', '$[skills]'],
    ['problems', 'problems', '$[problems]'],
    ['browser-bridge', 'BROWSER-BRIDGE', '$[browser-bridge]'],
    ['browser-bridge', 'web', '$[browser-bridge]'],
  ])('formats the selected inline skill %s for query %s', (name, query, value) => {
    const text = `Use /${query}`;
    expect(
      getCompletionSelection(getActiveCompletion(text, text.length), {
        key: `skill:${name}`,
        type: 'slash',
        source: 'skill',
        name,
        aliases: [],
        description: 'A skill',
        action: () => {},
      })
    ).toEqual({ type: 'apply-mention', value });
  });

  it.each(['command', 'mcp'] as const)(
    'does not treat a %s completion as an inline skill',
    (source) => {
      const text = 'Use /bro';
      expect(
        getCompletionSelection(getActiveCompletion(text, text.length), {
          key: 'slash:browser-bridge',
          type: 'slash',
          source,
          name: 'browser-bridge',
          aliases: [],
          description: 'An ordinary command',
          action: () => {},
        })
      ).toEqual({ type: 'set-slash', value: '/browser-bridge' });
    }
  );

  it.each([
    ['bro', 'set-slash'],
    ['browser-bridge', 'run-slash'],
  ])('preserves leading slash skill behavior for %s', (query, type) => {
    const text = `/${query}`;
    expect(
      getCompletionSelection(getActiveCompletion(text, text.length), {
        key: 'skill:browser-bridge',
        type: 'slash',
        source: 'skill',
        name: 'browser-bridge',
        aliases: [],
        description: 'Control a browser',
        action: () => {},
      })
    ).toEqual({ type, value: '/browser-bridge' });
  });

  it('keeps slash selections as composer text updates until the command is typed exactly', () => {
    expect(
      getCompletionSelection(
        { type: 'slash', query: 'in', start: 0, end: 3 },
        {
          key: 'slash:init',
          type: 'slash',
          name: 'init',
          aliases: [],
          description: 'Analyze the project and create AGENTS.md',
          action: () => {},
        }
      )
    ).toEqual({ type: 'set-slash', value: '/init' });
  });

  it('invokes an exact slash completion without a second confirmation', () => {
    expect(
      getCompletionSelection(
        { type: 'slash', query: 'init', start: 0, end: 5 },
        {
          key: 'slash:init',
          type: 'slash',
          name: 'init',
          aliases: [],
          description: 'Analyze the project and create AGENTS.md',
          action: () => {},
        }
      )
    ).toEqual({ type: 'run-slash', value: '/init' });
  });

  it('keeps selecting /skills as a composer text update', () => {
    expect(
      getCompletionSelection(
        { type: 'slash', query: 'sk', start: 0, end: 3 },
        {
          key: 'slash:skills',
          type: 'slash',
          name: 'skills',
          aliases: [],
          description: 'Browse available skills',
          action: () => {},
        }
      )
    ).toEqual({ type: 'set-slash', value: '/skills ' });
  });

  it('keeps selecting a skill entry as a composer text update', () => {
    expect(
      getCompletionSelection(
        { type: 'slash', query: 'skills bro', start: 0, end: 11 },
        {
          key: 'skill:browser-bridge',
          type: 'slash',
          name: 'browser-bridge',
          aliases: [],
          description: 'Token-efficient Chrome tab inspection',
          action: () => {},
        }
      )
    ).toEqual({ type: 'set-slash', value: '/browser-bridge' });
  });

  it('returns mention selections with attached file metadata', () => {
    const file = {
      path: '/workspace/README.md',
      relativePath: 'README.md',
      type: 'file' as const,
    };

    expect(
      getCompletionSelection(
        { type: 'mention', query: 'read', start: 0, end: 5 },
        {
          key: 'file:/workspace/README.md',
          type: 'file',
          label: '@README.md',
          detail: 'File',
          value: '@README.md ',
          file,
        }
      )
    ).toEqual({ type: 'apply-mention', value: '@README.md ', file, session: undefined });
  });

  it('returns session selections without file metadata', () => {
    const session: Session = {
      id: 'ses_auth',
      projectID: 'project-1',
      directory: '/workspace',
      title: 'Investigate authentication',
      version: '1.0.0',
      time: { created: 1, updated: 2 },
    };

    expect(
      getCompletionSelection(
        { type: 'session', query: 'auth', start: 0, end: 5 },
        getSessionCompletionItems([session])[0]
      )
    ).toEqual({
      type: 'apply-mention',
      value: 'session:ses_auth ',
      file: undefined,
      session,
    });
  });
});

describe('shouldPadInlineInsertion', () => {
  it('pads only when adjacent content is non-whitespace', () => {
    expect(shouldPadInlineInsertion('a')).toBe(true);
    expect(shouldPadInlineInsertion('/')).toBe(true);
    expect(shouldPadInlineInsertion(' ')).toBe(false);
    expect(shouldPadInlineInsertion('\n')).toBe(false);
    expect(shouldPadInlineInsertion(undefined)).toBe(false);
  });

  it('treats end-of-input as requiring a trailing separator for inline insertions', () => {
    expect(getInlineInsertionSuffix('Look at this', 'Look at this'.length)).toBe(' ');
    expect(getInlineInsertionSuffix('Look at this?', 12)).toBe(' ');
    expect(getInlineInsertionSuffix('Look at this ', 'Look at this'.length)).toBe('');
  });
});

describe('getMentionInsertionTrailingSpace', () => {
  it('does not add a second trailing space when the mention value already has one', () => {
    expect(getMentionInsertionTrailingSpace('@helper ', undefined)).toBe('');
    expect(getMentionInsertionTrailingSpace('@README.md ', 'x')).toBe('');
  });

  it('adds a trailing space only when the mention is adjacent to non-whitespace', () => {
    expect(getMentionInsertionTrailingSpace('@helper', undefined)).toBe(' ');
    expect(getMentionInsertionTrailingSpace('@helper', 'x')).toBe(' ');
    expect(getMentionInsertionTrailingSpace('@helper', ' ')).toBe('');
    expect(getMentionInsertionTrailingSpace('@helper', '\n')).toBe('');
  });
});
