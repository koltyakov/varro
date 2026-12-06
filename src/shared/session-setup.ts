import type { McpConfigScope } from './mcp-config';
import { asRecord } from './type-utils';

/** A chat started from MCP or skill settings to walk the user through an installation. */
export type SessionSetupGuide = {
  kind: 'mcp' | 'skill';
  scope: McpConfigScope;
};

export type SessionSetupPaths = {
  /** The global OpenCode config directory, such as ~/.config/opencode. */
  globalConfigDirectory: string;
  /** The session working directory, which is the project root for project installs. */
  projectDirectory: string;
  /** Where a skill folder goes for this guide's scope. */
  skillsDirectory: string;
};

function isSetupKind<T>(value: T): value is T & SessionSetupGuide['kind'] {
  return value === 'mcp' || value === 'skill';
}

function isSetupScope<T>(value: T): value is T & McpConfigScope {
  return value === 'global' || value === 'project';
}

export function getSessionSetupGuideFromMetadata<T>(metadata: T): SessionSetupGuide | null {
  const setup = asRecord(asRecord(asRecord(metadata)?.varro)?.setup);
  return setup && isSetupKind(setup.kind) && isSetupScope(setup.scope)
    ? { kind: setup.kind, scope: setup.scope }
    : null;
}

export function buildSessionSetupSystemPrompt(
  guide: SessionSetupGuide,
  paths: SessionSetupPaths
): string {
  const scopeLabel =
    guide.scope === 'global'
      ? 'globally, for every project that does not override it'
      : `for this project only (${JSON.stringify(paths.projectDirectory)})`;
  const shared = [
    'If the request does not give enough context to install it correctly, ask concise questions before changing anything, and ask one round of questions at a time. Prefer the official documentation of what is being installed.',
    'Explain each step briefly before taking it. Ask before running installers, downloading third-party code, or changing anything outside the install target.',
    'Never write secret values such as tokens or passwords into files. Explain where the user should set them instead.',
    'When the installation is finished, summarize what changed, where, and how the user can verify it.',
  ];
  if (guide.kind === 'mcp') {
    const target =
      guide.scope === 'global'
        ? `the global OpenCode config in ${JSON.stringify(paths.globalConfigDirectory)} (opencode.jsonc, opencode.json, or config.json, whichever exists; create opencode.json if none does)`
        : `the project OpenCode config at the project root ${JSON.stringify(paths.projectDirectory)} (opencode.jsonc or opencode.json, whichever exists; create opencode.json if neither does)`;
    return [
      `Session goal: the user started this chat from Varro's MCP settings to install a new MCP server ${scopeLabel}. Walk the user through the installation until the server is configured.`,
      'Work out which server the user wants and how it runs: a local command or a remote URL, its arguments, environment variables, headers, and authentication.',
      `Install target: ${target}. Add the server under the MCP section, matching the structure already used in that file (for example mcp or mcp.servers). Local servers use {"type": "local", "command": [...], "environment": {...}}; remote servers use {"type": "remote", "url": "...", "headers": {...}}. Reference secrets as {env:NAME}.`,
      'Do not replace or remove existing MCP entries without the user confirming it. Preserve comments and formatting in JSONC files.',
      ...shared,
      "Tell the user the server appears in Varro's MCP settings and in the MCP picker, where servers that need OAuth are signed in.",
    ].join('\n\n');
  }
  const target = `${JSON.stringify(paths.skillsDirectory)}, as <skill-name>/SKILL.md`;
  return [
    `Session goal: the user started this chat from Varro's skill settings to install a new agent skill ${scopeLabel}. Walk the user through the installation until the skill is in place.`,
    'Work out what the skill should do and where it comes from: an existing skill in a repository or URL, or a new skill written from the description.',
    `Install target: ${target}. A skill is a folder with a SKILL.md file that starts with YAML frontmatter containing name (lowercase and hyphenated, matching the folder name) and description (what the skill does and when to use it), followed by Markdown instructions. Supporting files can sit beside SKILL.md.`,
    'Do not overwrite an existing skill with the same name without the user confirming it. Review third-party skill content before installing it and point out instructions or scripts that run commands or access the network.',
    ...shared,
    "Tell the user the skill appears in Varro's skill settings, where it can be turned on or off.",
  ].join('\n\n');
}
