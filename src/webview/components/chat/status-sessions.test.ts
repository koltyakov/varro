import { describe, expect, it } from 'vitest';
import type { Session } from '../../types';
import type { SessionListFilter } from '../../lib/session-history';
import { countStatusSessions, getStatusSessions } from './status-sessions';

function session(id: string, parentID?: string, updated = 2): Session {
  return {
    id,
    projectID: 'project-1',
    directory: '/repo',
    title: id,
    version: '1',
    time: { created: 1, updated },
    parentID,
  };
}

function build(
  statuses: Record<string, SessionListFilter[]>,
  updated: Record<string, number> = {}
) {
  return getStatusSessions(
    Object.keys(statuses).map((id) => session(id, undefined, updated[id])),
    ({ id }, status) => statuses[id]?.includes(status) ?? false
  );
}

describe('getStatusSessions', () => {
  it('lists the most recently updated sessions first, whatever their status', () => {
    const entries = build(
      {
        question: ['attention'],
        failed: ['failed'],
        idle: [],
        plan: ['plan-ready'],
        done: ['completed'],
        running: ['running'],
      },
      { question: 40, failed: 10, idle: 60, plan: 30, done: 20, running: 50 }
    );
    expect(entries.map((entry) => [entry.session.id, entry.status])).toEqual([
      ['running', 'running'],
      ['question', 'attention'],
      ['plan', 'plan-ready'],
      ['done', 'completed'],
      ['failed', 'failed'],
    ]);
  });

  it('keeps the incoming order of sessions updated at the same time', () => {
    const entries = build({ first: ['completed'], second: ['attention'], third: ['failed'] });
    expect(entries.map((entry) => entry.session.id)).toEqual(['first', 'second', 'third']);
  });

  it('lists a session once and counts it for every badge', () => {
    const entries = build({ asking: ['running', 'attention'] });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.status).toBe('attention');
    expect(countStatusSessions(entries, 'attention')).toBe(1);
    expect(countStatusSessions(entries, 'running')).toBe(1);
    expect(countStatusSessions(entries, 'failed')).toBe(0);
  });

  it('leaves out subagent sessions', () => {
    expect(getStatusSessions([session('child', 'parent')], () => true)).toEqual([]);
  });
});
