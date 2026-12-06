import { describe, expect, it } from 'vitest';
import { buildSessionSetupSystemPrompt, getSessionSetupGuideFromMetadata } from './session-setup';

const PATHS = {
  globalConfigDirectory: '/home/me/.config/opencode',
  projectDirectory: '/repo',
  skillsDirectory: '/repo/.opencode/skills',
};

describe('session setup guide', () => {
  it('reads only well-formed setup metadata', () => {
    expect(
      getSessionSetupGuideFromMetadata({ varro: { setup: { kind: 'mcp', scope: 'global' } } })
    ).toEqual({ kind: 'mcp', scope: 'global' });
    expect(
      getSessionSetupGuideFromMetadata({ varro: { setup: { kind: 'agent', scope: 'global' } } })
    ).toBeNull();
    expect(getSessionSetupGuideFromMetadata({ varro: { setup: { kind: 'mcp' } } })).toBeNull();
    expect(getSessionSetupGuideFromMetadata({ varro: { workspaceScope: 'folder' } })).toBeNull();
    expect(getSessionSetupGuideFromMetadata(null)).toBeNull();
  });

  it('asks for missing context and names the global MCP config target', () => {
    const prompt = buildSessionSetupSystemPrompt({ kind: 'mcp', scope: 'global' }, PATHS);
    expect(prompt).toContain('install a new MCP server globally');
    expect(prompt).toContain('ask concise questions before changing anything');
    expect(prompt).toContain('the global OpenCode config in "/home/me/.config/opencode"');
    expect(prompt).not.toContain('/repo');
  });

  it('names the project skill folder for project installs', () => {
    const prompt = buildSessionSetupSystemPrompt({ kind: 'skill', scope: 'project' }, PATHS);
    expect(prompt).toContain('install a new agent skill for this project only ("/repo")');
    expect(prompt).toContain('Install target: "/repo/.opencode/skills", as <skill-name>/SKILL.md');
    expect(prompt).toContain('ask concise questions before changing anything');
  });
});
