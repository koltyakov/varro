import { expect, it } from 'vitest';
import {
  compactSlowRequests,
  MAX_SHARED_SLOW_REQUESTS,
  parseConnectionReport,
} from './connection-notices';

it('keeps the longest wait for each distinct request within the shared limit', () => {
  const request = (path: string, startedAt: number) => ({ method: 'GET', path, startedAt });
  expect(
    compactSlowRequests([request('/b', 5), request('/a', 3), request('/b', 1), request('/a', 9)])
  ).toEqual([request('/b', 1), request('/a', 3)]);

  const burst = Array.from({ length: MAX_SHARED_SLOW_REQUESTS + 5 }, (_, index) =>
    request(`/session/one/message/${index}`, 100 - index)
  );
  const slowRequests = compactSlowRequests(burst);
  expect(slowRequests).toHaveLength(MAX_SHARED_SLOW_REQUESTS);
  expect(slowRequests[0]).toEqual(burst.at(-1));
  expect(
    parseConnectionReport({ canShow: true, reconnecting: false, slowRequests })
  ).not.toBeNull();
});
