import { describe, expect, it } from 'vitest';
import type { Message, ToolPart } from '../types';
import { resolveTaskSessionId } from './task-session';

function taskTool<const State extends ToolPart['state']>(tool: string, state: State) {
  return {
    id: 'tool-1',
    sessionID: 'session-1',
    messageID: 'assistant-1',
    type: 'tool',
    callID: 'call-1',
    tool,
    state,
  } satisfies ToolPart;
}

function parentMessage(time: { created: number; completed?: number }): Message {
  // SAFETY: The fixture provides the Message fields read by this statement.
  return { id: 'assistant-1', sessionID: 'session-1', role: 'assistant', time } as Message;
}

describe('task session resolution', () => {
  it('matches namespaced task aliases', () => {
    const tool = taskTool('functions.task', {
      status: 'completed',
      input: { description: 'Research the issue' },
      output: '',
      title: 'Research the issue',
      metadata: {},
      time: { start: 1_100, end: 1_500 },
    });
    const parent = parentMessage({ created: 1_000, completed: 1_500 });

    expect(
      resolveTaskSessionId(
        tool,
        [{ info: parent, parts: [tool] }],
        [
          {
            id: 'child-1',
            parentID: 'session-1',
            title: 'Research the issue',
            time: { created: 1_200 },
          },
        ]
      )
    ).toBe('child-1');
  });

  it.each(['task_id', 'sessionID'])(
    'uses %s for a resumed child created before the parent message',
    (field) => {
      const tool = taskTool('task', {
        status: 'running',
        input: { [field]: 'child-1', description: 'Continue the review' },
        title: 'Continue the review',
        metadata: {},
        time: { start: 1_100 },
      });
      const parent = parentMessage({ created: 1_000 });

      expect(
        resolveTaskSessionId(
          tool,
          [{ info: parent, parts: [tool] }],
          [
            {
              id: 'child-1',
              parentID: 'session-1',
              title: 'Original review',
              time: { created: 500 },
            },
          ]
        )
      ).toBe('child-1');
    }
  );

  it('prefers resolved metadata over the native continuation sessionID', () => {
    const tool = taskTool('task', {
      status: 'running',
      input: { agent: 'opus', sessionID: 'input-child' },
      title: 'Continue the review',
      metadata: { sessionID: 'resolved-child' },
      time: { start: 1_100 },
    });

    expect(resolveTaskSessionId(tool, [], [])).toBe('resolved-child');
  });

  it('does not attribute a child created after the next user turn', () => {
    const tool = taskTool('task', {
      status: 'completed',
      input: { description: 'Research the issue' },
      output: '',
      title: 'Research the issue',
      metadata: {},
      time: { start: 1_100, end: 1_500 },
    });
    const parent = parentMessage({ created: 1_000, completed: 1_500 });

    expect(
      resolveTaskSessionId(
        tool,
        [{ info: parent, parts: [tool] }],
        [
          {
            id: 'late-child',
            parentID: 'session-1',
            title: 'Research the issue',
            time: { created: 2_500 },
          },
        ],
        2_000
      )
    ).toBeNull();

    const toolWithMetadata = taskTool(tool.tool, {
      ...tool.state,
      metadata: { sessionId: 'late-child' },
    });
    expect(
      resolveTaskSessionId(
        toolWithMetadata,
        [{ info: parent, parts: [toolWithMetadata] }],
        [
          {
            id: 'late-child',
            parentID: 'session-1',
            title: 'Research the issue',
            time: { created: 2_500 },
          },
        ],
        2_000
      )
    ).toBeNull();
  });
});
