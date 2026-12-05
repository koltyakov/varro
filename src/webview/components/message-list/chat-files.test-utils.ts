import type { SessionMessageAssistant, SessionMessageAssistantTool } from '@opencode/client';
import type { MessageEntry } from '../../types';
import { projectDeferredPart } from '../../../extension/message-content';
import { projectV2Message } from '../../../extension/opencode-v2-projection';
import { fixture } from '../../test-fixtures';

/*
 * Records shaped like the ones OpenCode V2 stores for the claude-agent provider: Claude Code's
 * edit, write, read, and shell calls, and the subagent call that launches a child session. They
 * pass through the same projection and deferral as served history, so tests read what the
 * transcript reads.
 */

type Tool = SessionMessageAssistantTool;
type CompletedState = Extract<Tool['state'], { status: 'completed' }>;

function completed(
  id: string,
  name: string,
  at: number,
  input: CompletedState['input'],
  text: string,
  metadata: NonNullable<CompletedState['metadata']> = {}
): Tool {
  return {
    type: 'tool',
    id,
    name,
    time: { created: at - 2, ran: at - 1, completed: at },
    state: {
      status: 'completed',
      input,
      content: [{ type: 'text', text }],
      metadata: { ...metadata, truncated: false },
    },
  };
}

export function claudeEdit(
  id: string,
  path: string,
  at: number,
  counts: { additions: number; deletions: number },
  /** A long patch makes served history defer the call's details, as it does for large edits. */
  patch = '@@ -1 +1 @@\n-before\n+after'
): Tool {
  return completed(
    id,
    'edit',
    at,
    { path, oldString: 'before', newString: 'after' },
    `Edited ${path}`,
    { files: [{ file: path, patch, status: 'modified', ...counts }] }
  );
}

export function claudeWrite(id: string, path: string, at: number, existed: boolean): Tool {
  return completed(
    id,
    'write',
    at,
    { path, content: 'one\ntwo\n' },
    `${existed ? 'Wrote' : 'Created'} file successfully: ${path}`
  );
}

export function claudeRead(id: string, path: string, at: number): Tool {
  return completed(id, 'read', at, { path, offset: 1, limit: 200 }, 'contents');
}

export function claudeShell(id: string, command: string, at: number): Tool {
  return completed(id, 'shell', at, { command, workdir: '/repo' }, '', { exit: 0 });
}

export function claudeSubagent(id: string, childSessionID: string, at: number): Tool {
  return completed(
    id,
    'subagent',
    at,
    { agent: 'general', model: 'claude-agent/opus', description: 'Implement', prompt: 'Do it' },
    'Done',
    { sessionID: childSessionID, status: 'completed' }
  );
}

/** One claude-agent step as the transcript receives it from history. */
export function claudeAgentStep(
  id: string,
  sessionID: string,
  created: number,
  tools: Tool[],
  directory = '/repo'
): MessageEntry {
  const message: SessionMessageAssistant = {
    id,
    type: 'assistant',
    agent: 'build',
    model: { providerID: 'claude-agent', id: 'opus' },
    time: { created, completed: created + 100 },
    content: tools,
    finish: 'tool-calls',
  };
  const projected = projectV2Message(message, sessionID, directory, `${id}-parent`);
  // The V2 projection produces the transcript's message and part records.
  return fixture<MessageEntry>({
    info: projected.info,
    parts: projected.parts.map((part) => projectDeferredPart(part, directory)),
  });
}
