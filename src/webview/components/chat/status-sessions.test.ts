import { describe, expect, it } from 'vitest';
import type { Session } from '../../types';
import type { SessionListFilter } from '../../lib/session-history';
import { countStatusSessions, getStatusSessions } from './status-sessions';

function session(id: string, parentID?: string): Session {
  return {
    id,
    projectID: 'project-1',
    directory: '/repo',
    title: id,
    version: '1',
    time: { created: 1, updated: 2 },
    parentID,
  };
}

function build(statuses: Record<string, SessionListFilter[]>, sessions = Object.keys(statuses)) {
  return getStatusSessions(
    sessions.map((id) => session(id)),
    ({ id }, status) => statuses[id]?.includes(status) ?? false
  );
}

describe('getStatusSessions', () => {
  it('puts sessions that need the user first and keeps the incoming order within a status', () => {
    const entries = build({
      pending: ['pending'],
      running: ['running'],
      'done-new': ['completed'],
      'done-old': ['completed'],
      plan: ['plan-ready'],
      failed: ['failed'],
      idle: [],
      question: ['attention'],
    });
    expect(entries.map((entry) => entry.session.id)).toEqual([
      'question',
      'failed',
      'plan',
      'done-new',
      'done-old',
      'running',
      'pending',
    ]);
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
