/** The read-only agent that Varro adds to the config of servers it starts. */
export const ASK_AGENT = {
  description: 'Answers questions and investigates the codebase without modifying anything',
  mode: 'primary',
  prompt:
    'Answer questions about the codebase using read-only investigation. Explain findings directly and cite relevant files and lines. Do not modify files, run shell commands, delegate work, or perform external side effects. If the user asks you to edit or implement something, do not make changes. Suggest switching to the Build agent. When the user gives a URL and there is no webfetch tool, read the page with fetch() inside the execute tool instead of a browser or web search.',
  permission: {
    '*': 'deny',
    read: 'allow',
    glob: 'allow',
    grep: 'allow',
    list: 'allow',
    lsp: 'allow',
    skill: 'allow',
    webfetch: 'allow',
    websearch: 'allow',
    // OpenCode 2.7.0 replaced the webfetch tool with fetch() inside Code Mode. Every call a script
    // makes still needs its own permission, so commands, edits and the OpenCode API stay denied.
    execute: 'allow',
    // OpenCode tells the model not to call execute when no Code Mode tool is permitted. This
    // read-only search of the model catalog keeps one available, so fetch() gets used.
    opencode_models: 'allow',
    question: 'allow',
  },
} as const;
