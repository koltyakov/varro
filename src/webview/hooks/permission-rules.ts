import type { Agent, PermissionRule } from '../../shared/opencode-types';
import { getResolvedAgentPermissionRules } from '../../shared/permission-rules';
import { getDefaultPrimaryAgentName } from './routing-state';

export {
  getResolvedAgentPermissionRules,
  getSessionPermissionRulesForMode,
} from '../../shared/permission-rules';

/** The rules OpenCode applies in Default mode, or undefined when the agent is not loaded. */
export function getSelectedAgentPermissionRules(
  state: { agents: Agent[]; allAgents: Agent[] },
  selectedAgent: string | null
): PermissionRule[] | undefined {
  const name = selectedAgent || getDefaultPrimaryAgentName(state.agents);
  const agent = state.allAgents.find((candidate) => candidate.name === name);
  return agent && getResolvedAgentPermissionRules(agent.permission);
}
