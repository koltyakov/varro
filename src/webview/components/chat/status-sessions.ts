import type { Session } from '../../types';
import type { SessionListFilter } from '../../lib/session-history';

/** A top-level session behind at least one header status badge. */
export type StatusSession = {
  session: Session;
  /** The status its row shows when several apply. */
  status: SessionListFilter;
  /** Every badge that counts this session. */
  statuses: readonly SessionListFilter[];
};

/** Matches the indicator that session list rows show. */
const DISPLAY_PRIORITY: readonly SessionListFilter[] = [
  'failed',
  'attention',
  'pending',
  'running',
  'plan-ready',
  'completed',
];

/** Lists sessions that have a status, most recently updated first. */
export function getStatusSessions(
  sessions: readonly Session[],
  hasStatus: (session: Session, status: SessionListFilter) => boolean
): StatusSession[] {
  const entries: StatusSession[] = [];
  for (const session of sessions) {
    if (session.parentID) continue;
    const statuses = DISPLAY_PRIORITY.filter((status) => hasStatus(session, status));
    const status = statuses[0];
    if (status) entries.push({ session, status, statuses });
  }
  return entries.toSorted((left, right) => right.session.time.updated - left.session.time.updated);
}

export function countStatusSessions(
  entries: readonly StatusSession[],
  status: SessionListFilter
): number {
  return entries.reduce((count, entry) => count + (entry.statuses.includes(status) ? 1 : 0), 0);
}
