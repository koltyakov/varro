export const EDITOR_TOOLS = [
  'diagnostics',
  'workspace_symbols',
  'document_symbols',
  'definition',
  'find_references',
  'hover',
] as const;
export type EditorTool = (typeof EDITOR_TOOLS)[number];

export const EDITOR_MCP_NAMES = ['vscode', 'varro-vscode'];

export function editorAction(name: string, action: string) {
  return EDITOR_TOOLS.some((tool) => action === `${name}_${tool}`);
}

export function isEditorCandidate(action: string, name: string | null) {
  return name !== null && editorAction(name, action);
}
