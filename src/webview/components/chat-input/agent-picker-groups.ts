import type { Agent } from '../../types';
import { formatAgentLabel } from '../../lib/format';

/**
 * Smaller agent lists keep the compact picker; larger lists add search, pins, and folder groups.
 * The compact popover fits four agent rows, so a fifth would scroll behind a hidden scrollbar.
 * Callers count picker agents only: visible primary and `all` agents, never hidden or subagents.
 */
export const AGENT_PICKER_SEARCH_MIN_AGENTS = 5;

export function isAgentPickerSearchable(agentCount: number) {
  return agentCount >= AGENT_PICKER_SEARCH_MIN_AGENTS;
}

/** The model an agent is configured to run, as shown in the agent picker. */
export type AgentPickerModel = {
  providerID: string;
  providerName?: string;
  name: string;
  reasoning: string | null;
  /** False when the connected catalog cannot run the configured model. */
  available: boolean;
};

export type AgentPickerEntry = {
  agent: Agent;
  /** Label without the folder prefix, since folder groups and pinned hints show it. */
  label: string;
  folder: string | null;
};

export type AgentPickerGroup = {
  key: string;
  title: string | null;
  pinned: boolean;
  entries: AgentPickerEntry[];
};

/** OpenCode names agents loaded from nested folders as `folder/name`. */
export function getAgentFolder(name: string) {
  const index = name.lastIndexOf('/');
  return index > 0 ? name.slice(0, index) : null;
}

export function formatAgentFolder(folder: string) {
  return formatAgentLabel(folder).split('/').join(' / ');
}

function getAgentSearchText(
  agent: Agent,
  label: string,
  options: {
    getDetail: (agent: Agent) => string;
    getModel?: (agent: Agent) => AgentPickerModel | null;
  }
) {
  const model = options.getModel?.(agent);
  // Configured models make agents findable by provider ("openai") or model ("gpt").
  const modelText = model
    ? [model.name, model.providerID, model.providerName ?? ''].join('\n')
    : '';
  return [agent.name, label, options.getDetail(agent), modelText].join('\n').toLocaleLowerCase();
}

export function buildAgentPickerGroups(options: {
  agents: readonly Agent[];
  pinned: readonly string[];
  query: string;
  getLabel: (agent: Agent) => string;
  getDetail: (agent: Agent) => string;
  getModel?: (agent: Agent) => AgentPickerModel | null;
}): AgentPickerGroup[] {
  const search = options.query.trim().toLocaleLowerCase();
  const matches = new Map<string, AgentPickerEntry>();
  for (const agent of options.agents) {
    const fullLabel = options.getLabel(agent);
    if (search && !getAgentSearchText(agent, fullLabel, options).includes(search)) continue;
    matches.set(agent.name, {
      agent,
      label: fullLabel.slice(fullLabel.lastIndexOf('/') + 1),
      folder: getAgentFolder(agent.name),
    });
  }

  const pinnedNames = new Set(options.pinned);
  const pinnedEntries = options.pinned.flatMap((name) => {
    const entry = matches.get(name);
    return entry ? [entry] : [];
  });
  const topLevel: AgentPickerEntry[] = [];
  const folders = new Map<string, AgentPickerEntry[]>();
  for (const entry of matches.values()) {
    if (pinnedNames.has(entry.agent.name)) continue;
    if (!entry.folder) {
      topLevel.push(entry);
      continue;
    }
    const folderEntries = folders.get(entry.folder);
    if (folderEntries) folderEntries.push(entry);
    else folders.set(entry.folder, [entry]);
  }

  const groups: AgentPickerGroup[] = [];
  if (pinnedEntries.length > 0) {
    groups.push({ key: 'pinned', title: 'Pinned', pinned: true, entries: pinnedEntries });
  }
  if (topLevel.length > 0) {
    groups.push({
      key: 'agents',
      // A lone unpinned top-level list needs no header.
      title: pinnedEntries.length > 0 || folders.size > 0 ? 'Agents' : null,
      pinned: false,
      entries: topLevel,
    });
  }
  for (const [folder, entries] of [...folders].toSorted(([a], [b]) => a.localeCompare(b))) {
    groups.push({
      key: `folder:${folder}`,
      title: formatAgentFolder(folder),
      pinned: false,
      entries,
    });
  }
  return groups;
}
