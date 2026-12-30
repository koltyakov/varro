import { asRecord, isBoolean, isNumber, isString } from './type-utils';

/** A request a view is still waiting on, with its query string removed. */
export type SlowRequest = { method: string; path: string; startedAt: number };

export type ConnectionNoticeKind = 'slow' | 'reconnecting';

/** What one view tells the host, so that a single view can show trouble for all of them. */
export type ConnectionReport = {
  /** The view would display a notice now. Settings, setup and loading screens cover notices. */
  canShow: boolean;
  /** Live updates have been down long enough for this view to say so. */
  reconnecting: boolean;
  slowRequests: SlowRequest[];
};

/** What the host tells a view about the other views on screen. */
export type ConnectionNotices = {
  /** The sidebar displays notices for every view, so an editor tab must not repeat them. */
  shownInSidebar: boolean;
  /** A view on screen already says that live updates are reconnecting. */
  reconnecting: boolean;
  /** Requests the editor tabs on screen are waiting on. Only the sidebar receives them. */
  slowRequests: SlowRequest[];
  /** Notices the user closed in any view. They return only for new trouble. */
  dismissed: ConnectionNoticeKind[];
};

export const NO_CONNECTION_REPORT: ConnectionReport = {
  canShow: false,
  reconnecting: false,
  slowRequests: [],
};

export const MAX_SHARED_SLOW_REQUESTS = 100;

/** Keeps the longest wait for each distinct request, longest first, within the shared limit. */
export function compactSlowRequests(requests: readonly SlowRequest[]): SlowRequest[] {
  const distinct = new Map<string, SlowRequest>();
  for (const { method, path, startedAt } of requests.toSorted(
    (left, right) => left.startedAt - right.startedAt
  )) {
    const key = `${method} ${path}`;
    if (!distinct.has(key)) distinct.set(key, { method, path, startedAt });
  }
  return [...distinct.values()].slice(0, MAX_SHARED_SLOW_REQUESTS);
}

function parseSlowRequests<T>(value: T): SlowRequest[] | null {
  if (!Array.isArray(value) || value.length > MAX_SHARED_SLOW_REQUESTS) return null;
  const requests: SlowRequest[] = [];
  for (const item of value) {
    const request = asRecord(item);
    if (
      !request ||
      !isString(request.method) ||
      request.method.length > 16 ||
      !isString(request.path) ||
      request.path.length > 4_096 ||
      !isNumber(request.startedAt) ||
      !Number.isFinite(request.startedAt)
    ) {
      return null;
    }
    requests.push({
      method: request.method,
      path: request.path,
      startedAt: request.startedAt,
    });
  }
  return requests;
}

export function parseConnectionReport<T>(value: T): ConnectionReport | null {
  const report = asRecord(value);
  const slowRequests = parseSlowRequests(report?.slowRequests);
  return report && slowRequests && isBoolean(report.canShow) && isBoolean(report.reconnecting)
    ? { canShow: report.canShow, reconnecting: report.reconnecting, slowRequests }
    : null;
}

export function isConnectionNoticeKind<T>(
  value: T | ConnectionNoticeKind
): value is ConnectionNoticeKind {
  return value === 'slow' || value === 'reconnecting';
}

export function parseConnectionNotices<T>(value: T): ConnectionNotices | null {
  const notices = asRecord(value);
  const slowRequests = parseSlowRequests(notices?.slowRequests);
  const dismissed = notices?.dismissed;
  return notices &&
    slowRequests &&
    isBoolean(notices.shownInSidebar) &&
    isBoolean(notices.reconnecting) &&
    Array.isArray(dismissed) &&
    dismissed.every(isConnectionNoticeKind)
    ? {
        shownInSidebar: notices.shownInSidebar,
        reconnecting: notices.reconnecting,
        slowRequests,
        dismissed: [...new Set(dismissed)],
      }
    : null;
}
