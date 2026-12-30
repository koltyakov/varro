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

/** Sessions that wait for the user come first, and work in progress comes last. */
const MENU_ORDER: readonly SessionListFilter[] = [
  'attention',
  'failed',
  'plan-ready',
  'completed',
  'running',
  'pending',
];

/** Matches the indicator that session list rows show. */
const DISPLAY_PRIORITY: readonly SessionListFilter[] = [
  'failed',
  'attention',
  'pending',
  'running',
  'plan-ready',
  'completed',
];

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
  // Sorting is stable, so each status keeps the incoming order.
  return entries.toSorted(
    (left, right) => MENU_ORDER.indexOf(left.status) - MENU_ORDER.indexOf(right.status)
  );
}

export function countStatusSessions(
  entries: readonly StatusSession[],
  status: SessionListFilter
): number {
  return entries.reduce((count, entry) => count + (entry.statuses.includes(status) ? 1 : 0), 0);
}
