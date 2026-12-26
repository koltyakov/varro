export const EDITOR_TOOLS = [
  'diagnostics',
  'workspace_symbols',
  'document_symbols',
  'definition',
  'find_references',
  'hover',
] as const;
export type EditorTool = (typeof EDITOR_TOOLS)[number];

/** Page actions. Keep them out of EDITOR_TOOLS, which can be approved without a prompt. */
export const BROWSER_TOOLS = [
  'browser_open',
  'browser_list',
  'browser_read',
  'browser_click',
  'browser_type',
  'browser_navigate',
  'browser_screenshot',
] as const;
export type BrowserTool = (typeof BROWSER_TOOLS)[number];

export const EDITOR_MCP_NAMES = ['vscode', 'varro-vscode'];

export function editorAction(name: string, action: string) {
  return EDITOR_TOOLS.some((tool) => action === `${name}_${tool}`);
}

export function isEditorCandidate(action: string, name: string | null) {
  return name !== null && editorAction(name, action);
}
