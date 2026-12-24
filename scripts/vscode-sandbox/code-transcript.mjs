/** A saved 24-message chat whose long code blocks put it on the short-chat virtualization path. */
export const TRANSCRIPT_SESSION_ID = 'ses_sandbox_code';
export const TRANSCRIPT_TURNS = 12;

export function createCodeTranscript(directory) {
  const created = Date.now() - 3_600_000;
  const sessionID = TRANSCRIPT_SESSION_ID;
  const model = { providerID: 'sandbox', modelID: 'sandbox' };
  const entry = (info, text) => ({
    info: { sessionID, agent: 'build', ...info },
    parts: [{ id: `prt_${info.id}`, sessionID, messageID: info.id, type: 'text', text }],
  });
  const messages = Array.from({ length: TRANSCRIPT_TURNS }, (_, turn) => {
    const time = created + turn * 60_000;
    const order = String(turn).padStart(2, '0');
    const promptID = `msg_${order}_a`;
    const code = Array.from(
      { length: 70 + turn * 5 },
      (_line, line) => `const value${line} = compute(${turn}, ${line});`
    );
    return [
      entry({ id: promptID, role: 'user', model, time: { created: time } }, `Prompt ${turn}.`),
      entry(
        {
          id: `msg_${order}_b`,
          role: 'assistant',
          parentID: promptID,
          mode: 'build',
          ...model,
          path: { cwd: directory, root: directory },
          cost: 0,
          finish: 'stop',
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: time + 1_000, completed: time + 2_000 },
        },
        [`Answer ${turn} starts.`, '```ts', ...code, '```', `Answer ${turn} ends.`].join('\n')
      ),
    ];
  }).flat();
  return {
    session: {
      id: sessionID,
      projectID: 'sandbox',
      directory,
      title: 'Sandbox code chat',
      version: '1',
      time: { created, updated: created + TRANSCRIPT_TURNS * 60_000 },
    },
    messages,
  };
}
