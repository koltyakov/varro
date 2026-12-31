/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion -- The fixture stores deliberately malformed workspace state. */
import { describe, expect, it, vi } from 'vitest';
import type { LocalServerAccount } from './process-inspection';
import { TrustedServers } from './trusted-servers';

const url = 'http://127.0.0.1:4096';
const unknown: LocalServerAccount = { kind: 'unknown' };

function foreign(accountId: string | undefined, pid = 10): LocalServerAccount {
  return { kind: 'different-user', identity: `${pid}:birth:${accountId}`, accountId };
}

function setup(stored?: unknown) {
  let value = stored;
  const update = vi.fn(async (_key: string, next: unknown) => {
    value = next;
  });
  const get = <T>(_key: string): T | undefined => value as T | undefined;
  const onEntriesChanged = vi.fn<(hasEntries: boolean) => void>();
  return {
    trusted: new TrustedServers({ get, update }, onEntriesChanged),
    update,
    onEntriesChanged,
    stored: () => value,
  };
}

describe('trusted servers', () => {
  it('trusts later processes of the same account, but no other account', async () => {
    const { trusted } = setup();
    await trusted.remember(url, foreign('501'));
    expect(trusted.has(url, foreign('501', 99))).toBe(true);
    expect(trusted.has(url, foreign('502'))).toBe(false);
    expect(trusted.has(url, unknown)).toBe(false);
  });

  it('never extends trust in an unknown owner to an identified foreign account', async () => {
    const { trusted } = setup();
    await trusted.remember(url, unknown);
    expect(trusted.has(url, unknown)).toBe(true);
    expect(trusted.has(url, foreign('501'))).toBe(false);
    expect(trusted.has('http://127.0.0.1:4097', unknown)).toBe(false);
  });

  it('does not store accounts that cannot be recognized again or need no consent', async () => {
    const { trusted, update } = setup();
    await trusted.remember(url, foreign(undefined));
    await trusted.remember(url, { kind: 'same-user', identity: 'own' });
    expect(update).not.toHaveBeenCalled();
    expect(trusted.has(url, foreign(undefined))).toBe(false);
  });

  it('keeps earlier entries, skips duplicates and forgets all of them', async () => {
    const { trusted, update } = setup();
    await trusted.remember(url, unknown);
    await trusted.remember(url, foreign('501'));
    await trusted.remember(url, unknown);
    expect(update).toHaveBeenCalledTimes(2);
    expect(trusted.has(url, unknown)).toBe(true);
    await trusted.clear();
    expect(trusted.has(url, unknown)).toBe(false);
    expect(trusted.has(url, foreign('501'))).toBe(false);
  });

  it('reports whether anything is stored, initially and after each change', async () => {
    const { trusted, onEntriesChanged } = setup();
    await trusted.remember(url, unknown);
    await trusted.clear();
    expect(onEntriesChanged.mock.calls).toEqual([[false], [true], [false]]);
    expect(setup([`${url} unknown`]).onEntriesChanged).toHaveBeenCalledExactlyOnceWith(true);
    expect(setup([42]).onEntriesChanged).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('forgets an entry whose write has not finished', async () => {
    // VS Code updates its in-memory value first and settles once the value is on disk.
    let value: unknown;
    const writes: Array<() => void> = [];
    const onEntriesChanged = vi.fn<(hasEntries: boolean) => void>();
    const trusted = new TrustedServers(
      {
        get: <T>(_key: string): T | undefined => value as T | undefined,
        update: (_key, next: unknown) => {
          value = next;
          return new Promise<void>((resolve) => writes.push(resolve));
        },
      },
      onEntriesChanged
    );
    const remembered = trusted.remember(url, unknown);
    expect(onEntriesChanged).toHaveBeenLastCalledWith(true);
    const cleared = trusted.clear();
    expect(onEntriesChanged).toHaveBeenLastCalledWith(false);
    for (const finish of writes) finish();
    await Promise.all([remembered, cleared]);
    expect(trusted.has(url, unknown)).toBe(false);
  });

  it.each(['text', { url }, [42, null, url]])('ignores malformed storage %j', async (value) => {
    const { trusted, stored } = setup(value);
    expect(trusted.has(url, unknown)).toBe(false);
    await trusted.remember(url, unknown);
    expect(trusted.has(url, unknown)).toBe(true);
    expect(stored()).toEqual(expect.arrayContaining([expect.any(String)]));
  });
});
