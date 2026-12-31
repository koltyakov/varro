import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LocalServerAccount } from './process-inspection';
import {
  ServerConnectionAdmission,
  type ServerConnectionConsent,
} from './server-connection-admission';
import { ProcessInspectionTimeoutError } from './process-inspection-error';

function setup(
  account: LocalServerAccount = { kind: 'same-user', identity: 'first-process' },
  trustedUrl?: string
) {
  let url = 'http://127.0.0.1:4096';
  const inspect = vi.fn(async (): Promise<LocalServerAccount> => account);
  const confirm = vi.fn(async (): Promise<ServerConnectionConsent> => 'connect');
  const verifyManaged = vi.fn(async () => false);
  const isTrusted = vi.fn(
    (candidate: string, _account: LocalServerAccount) => candidate === trustedUrl
  );
  const trust = vi.fn();
  const admission = new ServerConnectionAdmission(
    () => url,
    inspect,
    confirm,
    verifyManaged,
    isTrusted,
    trust
  );
  return {
    admission,
    inspect,
    confirm,
    verifyManaged,
    isTrusted,
    trust,
    setUrl: (value: string) => {
      url = value;
    },
  };
}

afterEach(() => vi.useRealTimers());

describe('server connection admission', () => {
  it('blocks ordinary use before admission', async () => {
    const { admission, inspect } = setup();
    await expect(admission.verify()).rejects.toThrow('not been approved');
    expect(inspect).not.toHaveBeenCalled();
  });

  it('keeps verified same-user connections quiet', async () => {
    const { admission, confirm } = setup();
    await admission.admit();
    await admission.verify();
    expect(confirm).not.toHaveBeenCalled();
    expect(admission.isExternal).toBe(false);
  });

  it('quietly admits a verified Varro process without inventing same-user evidence', async () => {
    const { admission, inspect, confirm, verifyManaged } = setup({ kind: 'unknown' });
    verifyManaged.mockResolvedValue(true);
    await admission.admit();
    await admission.verify(true);
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(verifyManaged).toHaveBeenCalledOnce();
    expect(confirm).not.toHaveBeenCalled();
    expect(admission.confirmedAccount).toEqual({ kind: 'unknown' });
    expect(admission.isExternal).toBe(false);
    await admission.verify(true);
    expect(verifyManaged).toHaveBeenCalledTimes(2);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('revalidates managed provenance on expired requests and never treats it as consent', async () => {
    vi.useFakeTimers();
    const { admission, confirm, verifyManaged } = setup({ kind: 'unknown' });
    verifyManaged.mockResolvedValue(true);
    await admission.admit();
    vi.advanceTimersByTime(1001);
    await admission.verify();
    expect(verifyManaged).toHaveBeenCalledTimes(2);
    expect(confirm).not.toHaveBeenCalled();
    verifyManaged.mockResolvedValue(false);
    confirm.mockResolvedValue('cancel');
    vi.advanceTimersByTime(1001);
    await expect(admission.verify()).rejects.toThrow('left untouched');
    expect(confirm).toHaveBeenCalledOnce();
    await expect(admission.verify()).rejects.toThrow('not been approved');
  });

  it('blocks changed managed identities without asking to connect anyway', async () => {
    const { admission, confirm, verifyManaged } = setup({ kind: 'unknown' });
    verifyManaged.mockRejectedValue(new Error('managed listener changed'));
    await expect(admission.admit()).rejects.toThrow('managed listener changed');
    await expect(admission.verify()).rejects.toThrow('not been approved');
    expect(confirm).not.toHaveBeenCalled();
  });

  it('does not suppress a positively identified foreign-account warning for a managed record', async () => {
    const { admission, confirm, verifyManaged } = setup({
      kind: 'different-user',
      identity: 'foreign-process',
    });
    verifyManaged.mockResolvedValue(true);
    await admission.admit();
    expect(confirm).toHaveBeenCalledOnce();
    expect(verifyManaged).not.toHaveBeenCalled();
    expect(admission.isExternal).toBe(true);
  });

  it.each(['reset', 'endpoint'] as const)(
    'discards managed verification after %s changes',
    async (change) => {
      const { admission, confirm, verifyManaged, setUrl } = setup({ kind: 'unknown' });
      verifyManaged.mockImplementation(async () => {
        if (change === 'reset') admission.reset();
        else setUrl('http://127.0.0.1:50000');
        return true;
      });
      await expect(admission.admit()).rejects.toThrow('connection changed');
      expect(admission.confirmedAccount).toBeUndefined();
      expect(confirm).not.toHaveBeenCalled();
    }
  );

  it('forces fresh evidence after an observed process change even inside the cache window', async () => {
    const { admission, inspect } = setup();
    await admission.admit();
    await admission.verify(false, true);
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  it('does not let the initial subscription shortcut bypass forced verification', async () => {
    const { admission, inspect } = setup();
    await admission.admit();
    await admission.verify(true, true);
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  it('keeps fresh uncertainty consent for the first event stream, but not for a reconnect', async () => {
    const { admission, inspect, confirm } = setup({ kind: 'unknown' });
    await admission.admit();
    inspect.mockClear();
    await admission.verify(true, true);
    expect(inspect).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledOnce();
    await admission.verify(true, true);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('asks about an owner first identified by the first event stream', async () => {
    const { admission, inspect, confirm } = setup({ kind: 'unknown' });
    await admission.admit();
    inspect.mockResolvedValue({ kind: 'different-user', identity: 'foreign' });
    confirm.mockResolvedValue('cancel');
    await expect(admission.verify(true, true)).rejects.toThrow('left untouched');
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('asks once about a timed-out account lookup and keeps the answer for the connection', async () => {
    const { admission, inspect, confirm } = setup({ kind: 'unknown', timedOut: true });
    await admission.admit();
    expect(inspect).toHaveBeenCalledTimes(3);
    await admission.verify(true, true);
    await admission.verify(false, true);
    expect(confirm).toHaveBeenCalledOnce();
    inspect.mockResolvedValue({ kind: 'same-user', identity: 'recovered' });
    await admission.verify(false, true);
    expect(confirm).toHaveBeenCalledOnce();
    expect(admission.isExternal).toBe(false);
  });

  it.each([
    { kind: 'same-user', identity: 'first' },
    { kind: 'different-user', identity: 'first' },
    { kind: 'unknown' },
  ] as const)(
    'blocks without a prompt when the lookup of a $kind connection times out',
    async (account) => {
      const { admission, inspect, confirm } = setup(account);
      await admission.admit();
      await admission.verify(true);
      confirm.mockClear();
      inspect.mockResolvedValue({ kind: 'unknown', timedOut: true });
      await expect(admission.verify(true, true)).rejects.toThrow(ProcessInspectionTimeoutError);
      await expect(admission.verify()).rejects.toThrow(ProcessInspectionTimeoutError);
      expect(admission.verificationExpiresAt).toBeLessThanOrEqual(1000);
      expect(confirm).not.toHaveBeenCalled();
      inspect.mockResolvedValue(account);
      await admission.verify(true, true);
      expect(confirm).toHaveBeenCalledTimes(account.kind === 'unknown' ? 1 : 0);
    }
  );

  it('keeps the answered owner when only the recheck times out', async () => {
    const { admission, inspect, confirm, trust } = setup({ kind: 'unknown' });
    confirm.mockImplementation(async () => {
      inspect.mockResolvedValue({ kind: 'unknown', timedOut: true });
      return 'trust';
    });
    await admission.admit();
    expect(trust).toHaveBeenCalledWith('http://127.0.0.1:4096', { kind: 'unknown' });
  });

  it('reports a timed-out recheck of a known owner as a timeout, not a changed listener', async () => {
    const { admission, inspect, confirm } = setup({ kind: 'different-user', identity: 'foreign' });
    confirm.mockImplementation(async () => {
      inspect.mockResolvedValue({ kind: 'unknown', timedOut: true });
      return 'connect';
    });
    await expect(admission.admit()).rejects.toThrow(ProcessInspectionTimeoutError);
    await expect(admission.verify()).rejects.toThrow('not been approved');
  });

  it('always checks ownership rather than relying on supplied credentials', async () => {
    const { admission, inspect, confirm } = setup({ kind: 'unknown' });
    await admission.admit();
    expect(inspect).toHaveBeenCalledTimes(3);
    expect(confirm).toHaveBeenCalledOnce();
    expect(admission.isExternal).toBe(true);
  });

  it('shares one pending confirmation and blocks use until it completes', async () => {
    const { admission, inspect, confirm } = setup({
      kind: 'different-user',
      identity: 'foreign-process',
    });
    let answer!: (value: ServerConnectionConsent) => void;
    confirm.mockImplementation(
      () =>
        new Promise<ServerConnectionConsent>((resolve) => {
          answer = resolve;
        })
    );
    const first = admission.admit();
    const second = admission.admit();
    await Promise.resolve();
    let used = false;
    const use = admission.verify().then(() => {
      used = true;
    });
    await Promise.resolve();
    expect(used).toBe(false);
    expect(confirm).toHaveBeenCalledOnce();
    answer('connect');
    await Promise.all([first, second, use]);
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(admission.isExternal).toBe(true);
  });

  it('retries transient uncertainty with fresh evidence before prompting', async () => {
    const { admission, inspect, confirm } = setup();
    inspect.mockResolvedValueOnce({ kind: 'unknown' });
    await admission.admit();
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(confirm).not.toHaveBeenCalled();
    expect(admission.isExternal).toBe(false);
  });

  it('reuses uncertainty consent for ordinary requests, while still inspecting every second', async () => {
    vi.useFakeTimers();
    const { admission, inspect, confirm } = setup({ kind: 'unknown' });
    await admission.admit();
    for (let index = 0; index < 3; index += 1) {
      vi.advanceTimersByTime(1001);
      await admission.verify();
    }
    expect(inspect).toHaveBeenCalledTimes(6);
    expect(confirm).toHaveBeenCalledOnce();
    expect(admission.isExternal).toBe(true);
    await admission.verify(true);
    await admission.verify(true);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('accepts fresh same-user evidence recovered after uncertainty confirmation', async () => {
    const { admission, inspect, confirm } = setup({ kind: 'unknown' });
    confirm.mockImplementation(async () => {
      inspect.mockResolvedValue({ kind: 'same-user', identity: 'recovered-process' });
      return 'connect';
    });
    await admission.admit();
    expect(confirm).toHaveBeenCalledOnce();
    expect(admission.isExternal).toBe(false);
    await admission.verify(true);
    await admission.verify(true);
    expect(confirm).toHaveBeenCalledOnce();
  });

  it('does not accept foreign-account recovery after uncertainty confirmation', async () => {
    const { admission, inspect, confirm } = setup({ kind: 'unknown' });
    confirm.mockImplementation(async () => {
      inspect.mockResolvedValue({ kind: 'different-user', identity: 'foreign-process' });
      return 'connect';
    });
    await expect(admission.admit()).rejects.toThrow('listener changed');
    await expect(admission.verify()).rejects.toThrow('not been approved');
  });

  it('does not accept a known identity replacement even when its account is now same-user', async () => {
    const { admission, inspect, confirm } = setup({ kind: 'unknown', identity: 'old' });
    confirm.mockImplementation(async () => {
      inspect.mockResolvedValue({ kind: 'same-user', identity: 'replacement' });
      return 'connect';
    });
    await expect(admission.admit()).rejects.toThrow('listener changed');
  });

  it('requires consent when a previously verified account becomes persistently unknown', async () => {
    vi.useFakeTimers();
    const { admission, inspect, confirm } = setup();
    await admission.admit();
    inspect.mockResolvedValue({ kind: 'unknown' });
    vi.advanceTimersByTime(1001);
    await admission.verify();
    expect(confirm).toHaveBeenCalledOnce();
    expect(admission.isExternal).toBe(true);
  });

  it('does not transfer uncertainty consent to a newly identified foreign listener', async () => {
    vi.useFakeTimers();
    const { admission, inspect, confirm } = setup({ kind: 'unknown' });
    await admission.admit();
    inspect.mockResolvedValue({ kind: 'different-user', identity: 'foreign-process' });
    vi.advanceTimersByTime(1001);
    await admission.verify();
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('blocks timed-out rechecks without prompting or extending the previous verification', async () => {
    vi.useFakeTimers();
    const { admission, inspect, confirm } = setup();
    await admission.admit();
    const expiry = admission.verificationExpiresAt;
    vi.advanceTimersByTime(1001);
    inspect.mockRejectedValue(new ProcessInspectionTimeoutError('lsof timed out'));
    await expect(admission.verify()).rejects.toThrow('lsof timed out');
    await expect(admission.verify()).rejects.toThrow('lsof timed out');
    expect(admission.verificationExpiresAt).toBeLessThanOrEqual(expiry);
    expect(confirm).not.toHaveBeenCalled();
    inspect.mockResolvedValue({ kind: 'same-user', identity: 'first-process' });
    await admission.verify();
    expect(admission.verificationExpiresAt).toBeGreaterThan(expiry);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('requires foreign-account consent after recovering from an inspection timeout', async () => {
    vi.useFakeTimers();
    const { admission, inspect, confirm } = setup();
    await admission.admit();
    vi.advanceTimersByTime(1001);
    inspect.mockRejectedValueOnce(new ProcessInspectionTimeoutError('lsof timed out'));
    await expect(admission.verify()).rejects.toThrow('lsof timed out');
    inspect.mockResolvedValue({ kind: 'different-user', identity: 'replacement' });
    confirm.mockResolvedValue('cancel');
    await expect(admission.verify()).rejects.toThrow('left untouched');
    await expect(admission.verify()).rejects.toThrow('not been approved');
    expect(confirm).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    'does not bypass fresh uncertainty consent after a timed-out reconnect, reconnect=%s',
    async (reconnect) => {
      const { admission, inspect, confirm } = setup({ kind: 'unknown' });
      await admission.admit();
      await admission.verify(true);
      inspect.mockRejectedValueOnce(new ProcessInspectionTimeoutError('lsof timed out'));
      await expect(admission.verify(true)).rejects.toThrow('lsof timed out');
      expect(confirm).toHaveBeenCalledOnce();
      await admission.verify(reconnect);
      expect(confirm).toHaveBeenCalledTimes(2);
    }
  );

  it('does not grant initial approval after an inspection timeout', async () => {
    const { admission, inspect, confirm } = setup();
    inspect.mockRejectedValue(new ProcessInspectionTimeoutError('lsof timed out'));
    await expect(admission.admit()).rejects.toThrow('lsof timed out');
    await expect(admission.verify()).rejects.toThrow('not been approved');
    expect(confirm).not.toHaveBeenCalled();
  });

  it('does not prompt after reset while inspection is pending', async () => {
    const { admission, inspect, confirm } = setup({ kind: 'unknown' });
    let resolve!: (account: LocalServerAccount) => void;
    inspect.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        })
    );
    const pending = admission.admit();
    const rejected = expect(pending).rejects.toThrow('connection changed');
    admission.reset();
    resolve({ kind: 'unknown' });
    await rejected;
    expect(confirm).not.toHaveBeenCalled();
    expect(inspect).toHaveBeenCalledOnce();
  });

  it('does not prompt if the endpoint changes during the uncertainty retry', async () => {
    const { admission, inspect, confirm, setUrl } = setup({ kind: 'unknown' });
    inspect.mockImplementationOnce(async () => ({ kind: 'unknown' }));
    inspect.mockImplementationOnce(async () => {
      setUrl('http://127.0.0.1:50000');
      return { kind: 'unknown' };
    });
    await expect(admission.admit()).rejects.toThrow('connection changed');
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each(['different-user', 'unknown'] as const)(
    'leaves %s connections blocked after dismissal',
    async (kind) => {
      const { admission, confirm } = setup({ kind });
      confirm.mockResolvedValue('cancel');
      await expect(admission.admit()).rejects.toThrow('left untouched');
      await expect(admission.verify()).rejects.toThrow('not been approved');
      expect(confirm).toHaveBeenCalledOnce();
    }
  );

  it('remembers a refusal for its endpoint until a retry, a reset or an approval', async () => {
    const { admission, confirm, setUrl } = setup({ kind: 'unknown' });
    const decline = async () => {
      confirm.mockResolvedValue('cancel');
      await expect(admission.admit()).rejects.toThrow('left untouched');
      expect(admission.isDeclined).toBe(true);
    };
    expect(admission.isDeclined).toBe(false);
    await decline();
    setUrl('http://127.0.0.1:50000');
    expect(admission.isDeclined).toBe(false);
    setUrl('http://127.0.0.1:4096');
    expect(admission.isDeclined).toBe(true);
    admission.allowPrompt();
    expect(admission.isDeclined).toBe(false);
    await decline();
    admission.reset();
    expect(admission.isDeclined).toBe(false);
    await decline();
    confirm.mockResolvedValue('connect');
    await admission.admit();
    expect(admission.isDeclined).toBe(false);
  });

  it('covers the first event stream of an approval that follows a refused reconnect', async () => {
    const { admission, confirm } = setup({ kind: 'unknown' });
    await admission.admit();
    await admission.verify(true);
    confirm.mockResolvedValue('cancel');
    await expect(admission.verify(true)).rejects.toThrow('left untouched');
    expect(confirm).toHaveBeenCalledTimes(2);

    confirm.mockResolvedValue('connect');
    await admission.admit();
    await admission.verify(true, true);
    expect(confirm).toHaveBeenCalledTimes(3);
    // The approval still ends with the connection.
    await admission.verify(true);
    expect(confirm).toHaveBeenCalledTimes(4);
  });

  it('does not record a refusal when nobody could be asked', async () => {
    const { admission, confirm } = setup({ kind: 'unknown' });
    confirm.mockResolvedValue('unavailable');
    await expect(admission.admit()).rejects.toThrow('left untouched');
    await expect(admission.verify()).rejects.toThrow('not been approved');
    expect(admission.isDeclined).toBe(false);
  });

  it('does not transfer approval to a replacement listener during the dialog', async () => {
    const { admission, inspect } = setup({ kind: 'different-user', identity: 'old' });
    inspect
      .mockResolvedValueOnce({ kind: 'different-user', identity: 'old' })
      .mockResolvedValueOnce({ kind: 'different-user', identity: 'replacement' });
    await expect(admission.admit()).rejects.toThrow('listener changed');
    await expect(admission.verify()).rejects.toThrow('not been approved');
  });

  it('reuses approval only for the same verified listener on reconnection', async () => {
    const { admission, confirm, inspect } = setup({ kind: 'different-user', identity: 'old' });
    await admission.admit();
    await admission.verify(true);
    await admission.verify(true);
    expect(confirm).toHaveBeenCalledOnce();
    inspect.mockResolvedValue({ kind: 'different-user', identity: 'new' });
    await admission.verify(true);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('requires fresh uncertainty consent on reconnection, but not the initial subscription', async () => {
    const { admission, confirm } = setup({ kind: 'unknown' });
    await admission.admit();
    await admission.verify(true);
    expect(confirm).toHaveBeenCalledOnce();
    await admission.verify(true);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('rechecks ownership before ordinary requests after the bounded cache expires', async () => {
    vi.useFakeTimers();
    const { admission, inspect, confirm } = setup();
    await admission.admit();
    inspect.mockResolvedValue({ kind: 'different-user', identity: 'replacement' });
    vi.advanceTimersByTime(1001);
    await admission.verify();
    expect(confirm).toHaveBeenCalledOnce();
    expect(admission.isExternal).toBe(true);
  });

  it('invalidates an outstanding answer when disposed', async () => {
    const { admission, confirm } = setup({ kind: 'unknown' });
    let answer!: (value: ServerConnectionConsent) => void;
    confirm.mockImplementation(
      () =>
        new Promise<ServerConnectionConsent>((resolve) => {
          answer = resolve;
        })
    );
    const pending = admission.admit();
    const rejected = expect(pending).rejects.toThrow('connection changed');
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    admission.reset();
    answer('connect');
    await rejected;
    await expect(admission.verify()).rejects.toThrow('not been approved');
  });

  it.each(['different-user', 'unknown'] as const)(
    'trusted %s endpoint skips only the consent dialog, not inspection or managed verification',
    async (kind) => {
      const { admission, inspect, confirm, verifyManaged, trust, setUrl } = setup(
        kind === 'different-user' ? { kind, identity: 'foreign' } : { kind: 'unknown' },
        'http://127.0.0.1:4096'
      );
      await admission.admit();
      expect(confirm).not.toHaveBeenCalled();
      expect(trust).not.toHaveBeenCalled();
      expect(inspect).toHaveBeenCalledTimes(kind === 'unknown' ? 2 : 1);
      if (kind === 'unknown') expect(verifyManaged).toHaveBeenCalledOnce();
      await admission.verify(true, true);
      expect(confirm).not.toHaveBeenCalled();

      setUrl('http://127.0.0.1:50000');
      admission.reset();
      await admission.admit();
      expect(confirm).toHaveBeenCalledOnce();
    }
  );

  it('asks again when a trusted unknown listener is identified as another user', async () => {
    const { admission, inspect, confirm, isTrusted } = setup({ kind: 'unknown' });
    isTrusted.mockImplementation((_url, account) => account.kind === 'unknown');
    await admission.admit();
    expect(confirm).not.toHaveBeenCalled();
    inspect.mockResolvedValue({ kind: 'different-user', identity: 'foreign' });
    confirm.mockResolvedValue('cancel');
    await expect(admission.verify(false, true)).rejects.toThrow('left untouched');
    expect(confirm).toHaveBeenCalledOnce();
  });

  it('does not let trust bypass managed verification or inspection timeouts', async () => {
    const trusted = setup({ kind: 'unknown' }, 'http://127.0.0.1:4096');
    trusted.verifyManaged.mockRejectedValue(new Error('managed listener changed'));
    await expect(trusted.admission.admit()).rejects.toThrow('managed listener changed');
    expect(trusted.confirm).not.toHaveBeenCalled();

    const timedOut = setup(
      { kind: 'different-user', identity: 'foreign' },
      'http://127.0.0.1:4096'
    );
    timedOut.inspect.mockRejectedValue(new ProcessInspectionTimeoutError('lsof timed out'));
    await expect(timedOut.admission.admit()).rejects.toThrow('lsof timed out');
    expect(timedOut.confirm).not.toHaveBeenCalled();
  });

  it.each(['different-user', 'unknown'] as const)(
    'remembers %s trust only after post-confirm listener validation succeeds',
    async (kind) => {
      const initial: LocalServerAccount =
        kind === 'different-user' ? { kind, identity: 'old' } : { kind: 'unknown' };
      const { admission, inspect, confirm, trust } = setup(initial);
      confirm.mockResolvedValue('trust');
      await admission.admit();
      expect(trust).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:4096', initial);

      const rejected = setup(initial);
      rejected.confirm.mockImplementation(async () => {
        rejected.inspect.mockResolvedValue({ kind: 'different-user', identity: 'replacement' });
        return 'trust';
      });
      await expect(rejected.admission.admit()).rejects.toThrow('listener changed');
      expect(rejected.trust).not.toHaveBeenCalled();
      expect(inspect).toHaveBeenCalled();
    }
  );

  it('does not remember one-shot Connect anyway consent', async () => {
    const { admission, confirm, trust } = setup({ kind: 'different-user', identity: 'foreign' });
    confirm.mockResolvedValue('connect');
    await admission.admit();
    expect(trust).not.toHaveBeenCalled();
  });

  it.each(['connect', 'trust'] as const)(
    'forgets consent answered after invalidation while the dialog is open (%s)',
    async (answer) => {
      const { admission, confirm, trust } = setup({ kind: 'unknown' });
      let resolve!: (value: ServerConnectionConsent) => void;
      confirm.mockImplementation(
        () =>
          new Promise<ServerConnectionConsent>((done) => {
            resolve = done;
          })
      );
      const pending = admission.admit();
      await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
      admission.invalidateConsent();
      resolve(answer);
      await pending;
      expect(trust).not.toHaveBeenCalled();
      confirm.mockResolvedValue('connect');
      await admission.verify();
      expect(confirm).toHaveBeenCalledTimes(2);
    }
  );

  it('keeps a choice made in a prompt that opened after forgetting', async () => {
    const { admission, inspect, confirm, trust } = setup({ kind: 'unknown' });
    inspect.mockImplementationOnce(async () => {
      admission.invalidateConsent();
      return { kind: 'unknown' };
    });
    confirm.mockResolvedValue('trust');
    await admission.admit();
    expect(trust).toHaveBeenCalledOnce();
    await admission.verify();
    expect(confirm).toHaveBeenCalledOnce();
  });

  it('asks again when consent is invalidated while trust is stored', async () => {
    let trusted = new Set<string>();
    const inspect = vi.fn(async (): Promise<LocalServerAccount> => ({ kind: 'unknown' }));
    const confirm = vi.fn<() => Promise<ServerConnectionConsent>>().mockResolvedValue('trust');
    const admission = new ServerConnectionAdmission(
      () => 'http://127.0.0.1:4096',
      inspect,
      confirm,
      async () => false,
      (url) => trusted.has(url),
      (url) => {
        trusted.add(url);
        admission.invalidateConsent();
        trusted = new Set();
      }
    );
    await admission.admit();
    await admission.verify();
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it('never transfers admission across endpoint changes', async () => {
    const { admission, setUrl } = setup();
    await admission.admit();
    setUrl('http://127.0.0.1:50000');
    await expect(admission.verify()).rejects.toThrow('not been approved');
  });
});
