/* oxlint-disable anti-slop/no-module-mocking -- VS Code settings and native catalogs are substituted without changing user settings or credentials. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DecisionProviders } from './decision-providers';

const settings = vi.hoisted(() => new Map<string, string | boolean>());
const update = vi.hoisted(() =>
  vi.fn(async (key: string, value: string | boolean | undefined) => {
    if (value === undefined) settings.delete(key);
    else settings.set(key, value);
  })
);
const debugEnabled = vi.hoisted(() => ({ value: false }));
const ui = vi.hoisted(() => ({
  showInputBox: vi.fn(),
  showErrorMessage: vi.fn(),
  showInformationMessage: vi.fn(),
}));
vi.mock('vscode', () => ({
  ConfigurationTarget: { Global: 1 },
  ProgressLocation: { Notification: 15 },
  window: {
    ...ui,
    withProgress: <T>(_options: { title: string }, task: () => Promise<T>) => task(),
  },
  workspace: {
    getConfiguration: () => ({
      get: (key: string, fallback: string | boolean) =>
        key === 'debug.showDecisionModels' ? debugEnabled.value : fallback,
      inspect: (key: string) => ({ globalValue: settings.get(key) }),
      update,
    }),
  },
}));
vi.mock('./logger', () => ({ logger: { warn: vi.fn() } }));
const model = { providerID: 'typesafe-ai', modelID: 'jev', name: 'Jev' };

/** Connect steps settle within a few ticks, so poll tightly instead of idling for 50 ms. */
function waitFor(check: () => void) {
  return vi.waitFor(check, { interval: 1 });
}
describe('native decision model settings', () => {
  beforeEach(() => {
    settings.clear();
    update.mockClear();
  });
  it.each([false, true])(
    'loads the native catalog only with debug opt-in %s without disabling the selected reviewer',
    async (visible) => {
      debugEnabled.value = visible;
      try {
        const status = vi.fn(async () => ({ supported: true, model, models: [model] }));
        const providers = new DecisionProviders(undefined, undefined, { model, status });
        expect((await providers.status()).native).toMatchObject({
          visible,
          model,
          models: visible ? [model] : [],
        });
        expect(status).toHaveBeenCalledTimes(visible ? 1 : 0);
      } finally {
        debugEnabled.value = false;
      }
    }
  );
  it('accepts only an advertised native decision model', async () => {
    const providers = new DecisionProviders(undefined, undefined, {
      model: null,
      status: async () => ({ supported: true, model: null, models: [model] }),
    });
    await providers.handle({ action: 'native', model: 'typesafe-ai/jev' });
    expect(update).toHaveBeenCalledWith('permissions.decisionModel', 'typesafe-ai/jev', 1);
    update.mockClear();
    await expect(
      providers.handle({ action: 'native', model: 'chat/not-a-decision' })
    ).rejects.toThrow('available');
    expect(update).not.toHaveBeenCalled();
  });
  it('allows clearing an unavailable native model without reconnecting', async () => {
    settings.set('permissions.decisionModel', 'typesafe-ai/gone');
    const providers = new DecisionProviders(undefined);
    await providers.handle({ action: 'native', model: '' });
    expect(update).toHaveBeenCalledWith('permissions.decisionModel', undefined, 1);
    expect(settings.has('permissions.decisionModel')).toBe(false);
  });
  it('ignores a native model saved under the removed released key', async () => {
    settings.set('chat.autoApproveDecisionModel', 'typesafe-ai/jev');
    const providers = new DecisionProviders(undefined);
    expect((await providers.status()).jev.autoApprove).toBe(false);
    await providers.handle({ action: 'native', model: '' });
    // Clearing writes only the current key; the removed key is not read or touched.
    expect(update.mock.calls).toEqual([['permissions.decisionModel', undefined, 1]]);
  });
  it('replaces a Jev selection with a native model', async () => {
    settings.set('permissions.decisionModel', 'typesafe/jev-latest');
    const providers = new DecisionProviders(undefined, undefined, {
      model: null,
      status: async () => ({ supported: true, model: null, models: [model] }),
    });
    const status = await providers.handle({ action: 'native', model: 'typesafe-ai/jev' });
    expect(settings.get('permissions.decisionModel')).toBe('typesafe-ai/jev');
    expect(status.jev.autoApprove).toBe(false);
  });
  it('does not turn off a Jev selection when the native reviewer is set to off', async () => {
    settings.set('permissions.decisionModel', 'typesafe/jev-latest');
    const providers = new DecisionProviders(undefined);
    const status = await providers.handle({ action: 'native', model: '' });
    expect(update).not.toHaveBeenCalled();
    expect(status.jev.autoApprove).toBe(true);
  });
});
describe('Jev selection in varro.permissions.decisionModel', () => {
  const secrets = () => {
    const stored = new Map<string, string>([['varro.typesafe.apiKey', 'ts-key']]);
    return {
      stored,
      storage: {
        get: async (key: string) => stored.get(key),
        store: async (key: string, value: string) => void stored.set(key, value),
        delete: async (key: string) => void stored.delete(key),
        keys: async () => [...stored.keys()],
        onDidChange: () => ({ dispose: () => undefined }),
      },
    };
  };
  beforeEach(() => {
    settings.clear();
    update.mockClear();
    for (const mock of Object.values(ui)) mock.mockReset();
  });
  it('derives the Jev state and model from the decision model setting', async () => {
    const providers = new DecisionProviders(undefined);
    expect(providers.readSettings()).toEqual({ model: null });
    expect((await providers.status()).jev).toMatchObject({
      autoApprove: false,
      model: 'jev-latest',
    });
    settings.set('permissions.decisionModel', 'typesafe/jev-2');
    expect(providers.readSettings()).toEqual({ model: 'jev-2' });
    expect((await providers.status()).jev).toMatchObject({ autoApprove: true, model: 'jev-2' });
    settings.set('permissions.decisionModel', 'typesafe-ai/jev');
    expect(providers.readSettings()).toEqual({ model: null });
  });
  it.each(['decisions.jev.autoApprove', 'autoApprove.useJev', 'autoApprove.jev.enabled'])(
    'ignores a user value under the old Jev boolean key %s',
    async (key) => {
      settings.set(key, true);
      const providers = new DecisionProviders(undefined);
      expect(providers.readSettings()).toEqual({ model: null });
      expect((await providers.status()).jev.autoApprove).toBe(false);
    }
  );
  it('turns Jev on by writing the direct route', async () => {
    const providers = new DecisionProviders(undefined);
    const status = await providers.handle({ action: 'update', autoApprove: true });
    expect(status.jev.autoApprove).toBe(true);
    expect(update.mock.calls).toEqual([['permissions.decisionModel', 'typesafe/jev-latest', 1]]);
  });
  it('replaces a native model when Jev is turned on', async () => {
    settings.set('permissions.decisionModel', 'typesafe-ai/jev');
    const providers = new DecisionProviders(undefined);
    await providers.handle({ action: 'update', autoApprove: true });
    expect(settings.get('permissions.decisionModel')).toBe('typesafe/jev-latest');
  });
  it('keeps a chosen direct TypeSafe model when Jev is turned on again', async () => {
    settings.set('permissions.decisionModel', 'typesafe/jev-2');
    const providers = new DecisionProviders(undefined);
    await providers.handle({ action: 'update', autoApprove: true });
    expect(update).not.toHaveBeenCalled();
  });
  it('clears the direct route when Jev is turned off', async () => {
    settings.set('permissions.decisionModel', 'typesafe/jev-latest');
    const providers = new DecisionProviders(undefined);
    const status = await providers.handle({ action: 'update', autoApprove: false });
    expect(status.jev.autoApprove).toBe(false);
    expect(update.mock.calls).toEqual([['permissions.decisionModel', undefined, 1]]);
  });
  it('does not clear a native model when Jev is turned off', async () => {
    settings.set('permissions.decisionModel', 'typesafe-ai/jev');
    const providers = new DecisionProviders(undefined);
    await providers.handle({ action: 'update', autoApprove: false });
    expect(update).not.toHaveBeenCalled();
    expect(settings.get('permissions.decisionModel')).toBe('typesafe-ai/jev');
  });
  it.each([
    ['typesafe/jev-latest', undefined],
    ['typesafe-ai/jev', 'typesafe-ai/jev'],
  ])('disconnecting with %s selected leaves %s', async (selected, remaining) => {
    settings.set('permissions.decisionModel', selected);
    const { stored, storage } = secrets();
    // SAFETY: The fixture implements every SecretStorage member DecisionProviders calls.
    const providers = new DecisionProviders(storage as never);
    await providers.handle({ action: 'disconnect' });
    expect(stored.has('varro.typesafe.apiKey')).toBe(false);
    expect(settings.get('permissions.decisionModel')).toBe(remaining);
  });

  it('prefers the stored key over the environment and reports where the credential came from', async () => {
    const { stored, storage } = secrets();
    vi.stubEnv('TYPESAFE_API_KEY', ' env-key ');
    try {
      // SAFETY: The fixture implements every SecretStorage member DecisionProviders calls.
      const providers = new DecisionProviders(storage as never);
      expect(await providers.getApiKey()).toBe('ts-key');
      expect((await providers.status()).jev).toMatchObject({
        connected: true,
        credentialSource: 'secret',
      });
      stored.set('varro.typesafe.apiKey', '   ');
      expect(await providers.getApiKey()).toBe('env-key');
      expect((await providers.status()).jev.credentialSource).toBe('environment');
      vi.stubEnv('TYPESAFE_API_KEY', '');
      expect(await providers.hasApiKey()).toBe(false);
      expect((await providers.status()).jev).toMatchObject({
        connected: false,
        credentialSource: null,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('stores a pasted key only after TypeSafe verifies it', async () => {
    // A developer's own environment key must not change what this case observes.
    vi.stubEnv('TYPESAFE_API_KEY', undefined);
    try {
      const { stored, storage } = secrets();
      stored.clear();
      const store = vi.spyOn(storage, 'store');
      const evaluate = vi.fn().mockRejectedValueOnce(new Error('401 Unauthorized'));
      const createClient = vi.fn(() => ({ evaluate }));
      // SAFETY: The fixtures implement every SecretStorage and JevClient member used by connect.
      const providers = new DecisionProviders(storage as never, createClient as never);
      ui.showInputBox.mockResolvedValue('  ts-new  ');

      await expect(providers.handle({ action: 'connect' })).resolves.toMatchObject({
        jev: { connected: false },
      });
      // A rejected key is never written, not even temporarily.
      expect(store).not.toHaveBeenCalled();
      expect(stored.has('varro.typesafe.apiKey')).toBe(false);
      expect(ui.showErrorMessage).toHaveBeenCalledWith(
        'Could not connect TypeSafe Jev: 401 Unauthorized'
      );

      let verify!: (value: { ok: boolean }) => void;
      evaluate.mockReturnValueOnce(
        new Promise((resolve) => {
          verify = resolve;
        })
      );
      const connecting = providers.connect();
      await waitFor(() => expect(evaluate).toHaveBeenCalledTimes(2));
      expect(store).not.toHaveBeenCalled();
      verify({ ok: true });
      await expect(connecting).resolves.toBe(true);
      expect(createClient).toHaveBeenLastCalledWith('ts-new');
      expect(evaluate).toHaveBeenLastCalledWith(
        'jev-latest',
        'Connection check from Varro.',
        expect.any(Object),
        10_000
      );
      expect(store).toHaveBeenCalledExactlyOnceWith('varro.typesafe.apiKey', 'ts-new');
      expect(stored.get('varro.typesafe.apiKey')).toBe('ts-new');
      expect(ui.showInformationMessage).toHaveBeenCalledOnce();

      ui.showInputBox.mockResolvedValue('   ');
      await expect(providers.connect()).resolves.toBe(false);
      expect(evaluate).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses to connect without secret storage', async () => {
    await expect(new DecisionProviders(undefined).connect()).rejects.toThrow(
      'Secret storage is unavailable'
    );
    expect(ui.showInputBox).not.toHaveBeenCalled();
  });
});
