import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContinuationPool } from './continuation-pool';
import { createSharedDirectory, createWorkspacePersistence } from './shared-marks.test-support';

// oxlint-disable-next-line anti-slop/no-module-mocking -- The pool runs outside VS Code's output channel.
vi.mock('./logger', () => ({ logger: { warn: vi.fn() } }));

const entry = {
  sessionId: 'ses_one',
  messageId: 'msg_failed',
  resetAt: 9_000_000_000_000,
  directory: '/repo',
  agent: 'build',
  model: { providerID: 'openai', modelID: 'gpt', variant: undefined },
};

describe('ContinuationPool', () => {
  let shared: ReturnType<typeof createSharedDirectory>;
  let pools: ContinuationPool[];

  function host(scheduled?: (typeof entry)[]) {
    const pool = new ContinuationPool({
      persistence: createWorkspacePersistence(
        scheduled ? { 'varro.quotaContinuations': scheduled } : {}
      ).persistence,
      onChange: () => undefined,
      directory: shared.directory,
    });
    pools.push(pool);
    return pool;
  }

  beforeEach(() => {
    shared = createSharedDirectory();
    pools = [];
  });

  afterEach(async () => {
    await Promise.all(pools.map((pool) => pool.dispose()));
    shared.remove();
  });

  it('gives every host the same attempt for one failure and lets one of them send it', async () => {
    const [code, remote, jet] = [host(), host(), host()];
    const reservations = await Promise.all(
      [code, remote, jet].map((pool) => pool.reserveRetry('ses_one', 'msg_failed', { now: 1_000 }))
    );
    expect(reservations).toEqual(
      Array.from({ length: 3 }, () => ({
        state: 'scheduled',
        messageId: 'msg_failed',
        attempt: 1,
        at: 6_000,
      }))
    );
    const claims = await Promise.all(
      [code, remote, jet].map((pool, index) =>
        pool.claimRetry('ses_one', 'msg_failed', `msg_retry_${String(index)}`)
      )
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await jet.reserveRetry('ses_one', 'msg_failed')).toEqual({ state: 'claimed' });
  });

  it('spends one budget across hosts', async () => {
    const hosts = [host(), host(), host()];
    for (const [index, pool] of hosts.entries()) {
      const failed = `msg_failed_${String(index)}`;
      expect(await pool.reserveRetry('ses_one', failed, { now: 0 })).toEqual({
        state: 'scheduled',
        messageId: failed,
        attempt: index + 1,
        at: 5_000 * 2 ** index,
      });
      expect(await pool.claimRetry('ses_one', failed, `msg_retry_${String(index)}`)).toBe(true);
    }
    for (const pool of hosts) {
      expect(await pool.reserveRetry('ses_one', 'msg_failed_3', { now: 0 })).toEqual({
        state: 'exhausted',
      });
    }
    expect(await hosts[0]!.reserveRetry('ses_two', 'msg_other', { now: 0 })).toMatchObject({
      attempt: 1,
    });
  });

  it('does not use up an attempt that nobody sent', async () => {
    const pool = host();
    await pool.reserveRetry('ses_one', 'msg_a', { now: 0 });
    expect(await pool.reserveRetry('ses_one', 'msg_b', { now: 0 })).toMatchObject({ attempt: 1 });
  });

  it('uses up the attempt of a prompt that could not be submitted', async () => {
    const [code, remote] = [host(), host()];
    await code.reserveRetry('ses_one', 'msg_a', { now: 0 });
    await code.claimRetry('ses_one', 'msg_a', 'msg_retry');
    expect(await remote.reserveRetry('ses_one', 'msg_a', { unsent: 'msg_other' })).toEqual({
      state: 'claimed',
    });
    expect(await code.reserveRetry('ses_one', 'msg_a', { now: 0, unsent: 'msg_retry' })).toEqual({
      state: 'scheduled',
      messageId: 'msg_a',
      attempt: 2,
      at: 10_000,
    });
  });

  it('a Stop in one host cancels retries and scheduled Continues in the others', async () => {
    const [code, remote] = [host(), host()];
    await code.schedule(entry);
    await code.reserveRetry('ses_one', 'msg_failed');
    await remote.stop('ses_one', true);
    expect(await code.claimRetry('ses_one', 'msg_failed', 'msg_retry')).toBe(false);
    expect(await code.take('ses_one', 'msg_failed')).toBe(false);
    expect(await code.reserveRetry('ses_one', 'msg_later')).toEqual({ state: 'stopped' });
    expect([...code.held().keys()]).toEqual(['ses_one']);
    expect(await code.reserveRetry('ses_two', 'msg_other')).toMatchObject({ state: 'scheduled' });
  });

  it('keeps a held chat held when a second Stop does not ask for it', async () => {
    const pool = host();
    await pool.stop('ses_one', true);
    await pool.stop('ses_one', false);
    expect([...pool.held().keys()]).toEqual(['ses_one']);
  });

  it('a prompt from a person ends the Stop and restores the budget', async () => {
    const [code, remote] = [host(), host()];
    await code.stop('ses_one', true);
    await remote.refresh();
    await remote.prompted('ses_one', 'msg_user');
    await code.refresh();
    expect([...code.held().keys()]).toEqual([]);
    expect(await code.reserveRetry('ses_one', 'msg_failed', { now: 0 })).toMatchObject({
      attempt: 1,
    });
  });

  it('an older message that is reported again does not undo a Stop', async () => {
    const pool = host();
    await pool.stop('ses_one', true);
    await pool.prompted('ses_one', 'msg_old', Date.now() - 60_000);
    expect([...pool.held().keys()]).toEqual(['ses_one']);
    await pool.prompted('ses_one', 'msg_new', Date.now() + 1);
    expect([...pool.held().keys()]).toEqual([]);
  });

  it('does not mistake the prompt of a retry for one from a person', async () => {
    const [code, remote] = [host(), host()];
    await code.reserveRetry('ses_one', 'msg_a', { now: 0 });
    await code.claimRetry('ses_one', 'msg_a', 'msg_retry');
    await remote.refresh();
    await remote.prompted('ses_one', 'msg_retry');
    expect(await remote.reserveRetry('ses_one', 'msg_b', { now: 0 })).toMatchObject({ attempt: 2 });
  });

  it('starts over when a retry worked for a long time, not after each step', async () => {
    const pool = host();
    for (const [index, now] of [0, 60_000].entries()) {
      const failed = `msg_${String(index)}`;
      expect(await pool.reserveRetry('ses_one', failed, { now })).toMatchObject({
        attempt: index + 1,
      });
      await pool.claimRetry('ses_one', failed, `msg_retry_${String(index)}`);
    }
    expect(await pool.reserveRetry('ses_one', 'msg_c', { now: 40 * 60_000 })).toMatchObject({
      attempt: 1,
    });
  });

  it('a Stop or a prompt ends a retry that was claimed but not sent', async () => {
    const [code, remote] = [host(), host()];
    const claim = async (id: string) => {
      await code.reserveRetry('ses_one', id, { now: 0 });
      await code.claimRetry('ses_one', id, `${id}_retry`);
      expect(code.isClaimed(`${id}_retry`)).toBe(true);
      expect(code.mayContinue('ses_one', `${id}_retry`)).toBe(true);
    };
    await claim('msg_a');
    const before = Date.now();
    await remote.stop('ses_one', false);
    // Without waiting for the file watcher.
    expect(code.mayContinue('ses_one', 'msg_a_retry')).toBe(false);
    expect(code.stopSince('ses_one', before)).toMatchObject({ hold: false });
    expect(code.stopSince('ses_one', Date.now() + 1_000)).toBeUndefined();
    await remote.prompted('ses_one', 'msg_user');
    expect(code.mayContinue('ses_one', 'msg_a_retry')).toBe(false);
    await claim('msg_b');
  });

  it('a prompt sent while the Stop is still being saved ends it', async () => {
    const pool = host();
    const stopped = pool.stop('ses_one', true);
    expect(pool.stopSince('ses_one', 0)).toMatchObject({ hold: true });
    await Promise.all([stopped, pool.prompted('ses_one', 'msg_user')]);
    expect([...pool.held().keys()]).toEqual([]);
  });

  it('sends nothing by itself when the file cannot be read', async () => {
    const pool = host();
    await pool.reserveRetry('ses_one', 'msg_a', { now: 0 });
    await pool.claimRetry('ses_one', 'msg_a', 'msg_retry');
    expect(pool.mayStart('ses_one')).toBe(true);
    shared.write('continuations.json', '{');
    expect(pool.mayContinue('ses_one', 'msg_retry')).toBe(false);
    expect(pool.mayStart('ses_one')).toBe(false);
  });

  it('does not hand out a retry before it is due', async () => {
    const pool = host();
    await pool.reserveRetry('ses_one', 'msg_a', { now: 0 });
    expect(await pool.claimRetry('ses_one', 'msg_a', 'msg_retry', 4_000)).toBe(false);
    expect(await pool.claimRetry('ses_one', 'msg_a', 'msg_retry', 5_000)).toBe(true);
  });

  it('does not hand out a Continue that was scheduled again for another time', async () => {
    const pool = host();
    await pool.schedule(entry);
    expect(await pool.take('ses_one', 'msg_failed', entry.resetAt - 1)).toBe(false);
    expect(await pool.take('ses_one', 'msg_failed', entry.resetAt)).toBe(true);
  });

  it('hands a scheduled Continue to one host', async () => {
    const [code, remote] = [host(), host()];
    expect(await code.schedule(entry)).toBe(true);
    expect(await remote.schedule({ ...entry, messageId: 'msg_other' })).toBe(false);
    const taken = await Promise.all(
      [code, remote].map((pool) => pool.take('ses_one', 'msg_failed'))
    );
    expect(taken.filter(Boolean)).toHaveLength(1);
  });

  it('shares what a workspace scheduled before, except after a Stop', async () => {
    const legacy = [entry, { ...entry, sessionId: 'ses_two' }];
    const remote = host();
    await remote.stop('ses_two', false);
    const code = host(legacy);
    await code.refresh();
    await remote.refresh();
    expect(remote.scheduled().map(({ sessionId }) => sessionId)).toEqual(['ses_one']);
  });

  it('ignores damaged entries but never replaces a newer format', async () => {
    shared.write(
      'continuations.json',
      JSON.stringify({
        version: 1,
        retries: { ses_one: { attempt: 'x' } },
        stopped: [],
      })
    );
    expect(await host().reserveRetry('ses_one', 'msg_a', { now: 0 })).toMatchObject({ attempt: 1 });
    const newer = JSON.stringify({ version: 2 });
    shared.write('continuations.json', newer);
    await expect(host().reserveRetry('ses_one', 'msg_b')).rejects.toThrow('Unsupported');
    expect(shared.read('continuations.json')).toEqual({ version: 2 });
  });
});
