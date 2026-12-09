/* oxlint-disable anti-slop/no-module-mocking -- This test verifies the bridge metadata used to authorize cross-workspace history reads. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  apiCall: vi.fn(),
}));

vi.mock('../../lib/bridge', () => ({ apiCall: mocks.apiCall }));

import { queuedMessageWasAdmitted } from './queued-message-history';

describe('queuedMessageWasAdmitted', () => {
  // A block body: returning the mock would make Vitest call it as a cleanup hook.
  beforeEach(() => {
    mocks.apiCall.mockReset();
  });

  it('authorizes each workspace-scoped history page with the queue lease and message id', async () => {
    mocks.apiCall
      .mockResolvedValueOnce({ items: [], nextCursor: 'older' })
      .mockResolvedValueOnce({ items: [{ info: { id: 'message-1' }, parts: [] }] });

    await expect(
      queuedMessageWasAdmitted('session/1', 'message-1', '/repo-a', {
        itemId: 'queue-1',
        lease: 7,
      })
    ).resolves.toBe(true);

    expect(mocks.apiCall).toHaveBeenNthCalledWith(
      1,
      'GET',
      '/session/session%2F1/message?limit=200',
      { messageID: 'message-1', workspaceDirectory: '/repo-a' },
      { queuedMessageDispatch: { itemId: 'queue-1', lease: 7 } }
    );
    expect(mocks.apiCall).toHaveBeenNthCalledWith(
      2,
      'GET',
      '/session/session%2F1/message?limit=200&before=older',
      { messageID: 'message-1', workspaceDirectory: '/repo-a' },
      { queuedMessageDispatch: { itemId: 'queue-1', lease: 7 } }
    );
  });

  it('reports a message missing from the last page as not admitted, skipping malformed entries', async () => {
    mocks.apiCall.mockResolvedValueOnce([
      { info: { id: 'other' } },
      null,
      { info: { id: 42 } },
      // Coerces to the requested id; only a real string id may count as an admission.
      { info: { id: ['message-1'] } },
      { info: null },
    ]);

    await expect(
      queuedMessageWasAdmitted('session-1', 'message-1', undefined, { itemId: 'queue-1', lease: 1 })
    ).resolves.toBe(false);
    expect(mocks.apiCall).toHaveBeenCalledOnce();
    expect(mocks.apiCall).toHaveBeenCalledWith(
      'GET',
      '/session/session-1/message?limit=200',
      { messageID: 'message-1' },
      { queuedMessageDispatch: { itemId: 'queue-1', lease: 1 } }
    );
  });

  it('throws instead of looping when the history cursor repeats', async () => {
    // Bounded fixture: if the guard is gone, the third read fails fast instead of looping forever.
    mocks.apiCall
      .mockResolvedValueOnce({ items: [], nextCursor: 'same' })
      .mockResolvedValueOnce({ items: [], nextCursor: 'same' })
      .mockImplementationOnce(async () => {
        throw new Error('Unexpected third history read');
      });

    await expect(
      queuedMessageWasAdmitted('session-1', 'message-1', undefined, { itemId: 'queue-1', lease: 1 })
    ).rejects.toThrow('Queued message history cursor did not advance');
    expect(mocks.apiCall).toHaveBeenCalledTimes(2);
  });

  it.each([
    { response: null, error: 'Malformed queued message history response' },
    { response: { items: 'not-a-list' }, error: 'Malformed queued message history response' },
    { response: { items: [], nextCursor: 7 }, error: 'Malformed queued message history cursor' },
  ])('rejects a malformed history page: $response', async ({ response, error }) => {
    mocks.apiCall.mockResolvedValueOnce(response);

    await expect(
      queuedMessageWasAdmitted('session-1', 'message-1', undefined, { itemId: 'queue-1', lease: 1 })
    ).rejects.toThrow(error);
  });
});
