import { describe, expect, it } from 'vitest';
import type { Agent } from '../../types';
import { formatAgentLabel } from '../../lib/format';
import { reconcileLoadedAgents } from '../../hooks/routing-state';
import {
  AGENT_PICKER_SEARCH_MIN_AGENTS,
  buildAgentPickerGroups,
  getAgentFolder,
  isAgentPickerSearchable,
} from './agent-picker-groups';

function agent(name: string, description?: string): Agent {
  return { name, description, mode: 'primary', permission: [] };
}

function build(agents: Agent[], pinned: string[] = [], query = '') {
  return buildAgentPickerGroups({
    agents,
    pinned,
    query,
    getLabel: (item) => formatAgentLabel(item.name),
    getDetail: (item) => item.description ?? '',
  });
}

function summarize(groups: ReturnType<typeof build>) {
  return groups.map((group) => ({
    title: group.title,
    agents: group.entries.map((entry) => `${entry.agent.name}=${entry.label}`),
  }));
}

describe('agent picker groups', () => {
  it('keeps the compact picker until the agent list grows', () => {
    expect(AGENT_PICKER_SEARCH_MIN_AGENTS).toBe(5);
    expect(isAgentPickerSearchable(2)).toBe(false);
    expect(isAgentPickerSearchable(4)).toBe(false);
    expect(isAgentPickerSearchable(5)).toBe(true);
  });

  it('counts only visible primary and all agents toward the cutoff', () => {
    const pickerAgentCount = (loadedAgents: Agent[]) =>
      reconcileLoadedAgents({
        loadedAgents,
        activeSessionId: null,
        selectedAgent: null,
        sessionSelectedAgent: null,
        persistedSelectedAgent: null,
      }).primaryAgents.length;
    const listed = [
      agent('build'),
      agent('plan'),
      { ...agent('team/reviewer'), mode: 'all' as const },
      agent('ask'),
    ];
    const excluded = [
      { ...agent('compaction'), hidden: true },
      { ...agent('explore'), mode: 'subagent' as const },
      { ...agent('general'), mode: 'subagent' as const },
      { ...agent('team/hidden-all'), mode: 'all' as const, hidden: true },
    ];

    const count = pickerAgentCount([...listed, ...excluded]);
    expect(count).toBe(4);
    expect(isAgentPickerSearchable(count)).toBe(false);

    const grown = pickerAgentCount([
      ...listed,
      ...excluded,
      { ...agent('docs'), mode: 'all' as const },
    ]);
    expect(grown).toBe(5);
    expect(isAgentPickerSearchable(grown)).toBe(true);
  });

  it('reads folders from nested agent names', () => {
    expect(getAgentFolder('build')).toBeNull();
    expect(getAgentFolder('team/review/security')).toBe('team/review');
    expect(getAgentFolder('/leading')).toBeNull();
  });

  it('omits the top-level header when no other group exists', () => {
    expect(summarize(build([agent('build'), agent('plan')]))).toEqual([
      { title: null, agents: ['build=Build', 'plan=Plan'] },
    ]);
  });

  it('puts pins first in pin order and groups the rest by sorted folder', () => {
    const groups = build(
      [
        agent('build'),
        agent('writers/docs-editor'),
        agent('plan'),
        agent('team/code-reviewer'),
        agent('team/tester'),
        agent('team/ops/deployer'),
      ],
      ['team/tester', 'plan', 'missing']
    );

    expect(summarize(groups)).toEqual([
      { title: 'Pinned', agents: ['team/tester=Tester', 'plan=Plan'] },
      { title: 'Agents', agents: ['build=Build'] },
      { title: 'Team', agents: ['team/code-reviewer=Code Reviewer'] },
      { title: 'Team / Ops', agents: ['team/ops/deployer=Deployer'] },
      { title: 'Writers', agents: ['writers/docs-editor=Docs Editor'] },
    ]);
    expect(groups[0]?.entries[0]?.folder).toBe('team');
  });

  it('matches names, folders, labels, and descriptions, including pinned agents', () => {
    const agents = [
      agent('build', 'Default agent'),
      agent('team/code-reviewer', 'Reviews diffs'),
      agent('team/tester', 'Writes tests'),
      agent('docs', 'Edits documentation'),
    ];

    expect(summarize(build(agents, [], '  TEAM '))).toEqual([
      {
        title: 'Team',
        agents: ['team/code-reviewer=Code Reviewer', 'team/tester=Tester'],
      },
    ]);
    expect(summarize(build(agents, ['docs'], 'doc'))).toEqual([
      { title: 'Pinned', agents: ['docs=Docs'] },
    ]);
    expect(summarize(build(agents, [], 'code review'))).toEqual([
      { title: 'Team', agents: ['team/code-reviewer=Code Reviewer'] },
    ]);
    expect(build(agents, [], 'nothing')).toEqual([]);
  });

  it('matches the provider and model an agent is configured to run', () => {
    const agents = [agent('build'), agent('team/code-reviewer'), agent('docs')];
    const search = (query: string) =>
      summarize(
        buildAgentPickerGroups({
          agents,
          pinned: [],
          query,
          getLabel: (item) => formatAgentLabel(item.name),
          getDetail: () => '',
          getModel: (item) =>
            item.name === 'team/code-reviewer'
              ? {
                  providerID: 'openai',
                  providerName: 'OpenAI',
                  name: 'GPT-4.1',
                  reasoning: 'High',
                  available: true,
                }
              : null,
        })
      );

    const reviewer = [{ title: 'Team', agents: ['team/code-reviewer=Code Reviewer'] }];
    expect(search('gpt-4')).toEqual(reviewer);
    expect(search('openai')).toEqual(reviewer);
    expect(search('OpenAI')).toEqual(reviewer);
    // Reasoning levels are too generic to search by.
    expect(search('high')).toEqual([]);
  });
});
