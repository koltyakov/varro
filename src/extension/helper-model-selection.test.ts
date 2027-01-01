/* oxlint-disable anti-slop/no-module-mocking -- The v2 adapter's logger needs a VS Code output channel. */
import { describe, expect, it, vi } from 'vitest';
import type { IntegrationInfo, ProviderInfo } from '@opencode/client';

import { resolveHelperModel, resolveTextModel } from './helper-model-selection';
import { OpenCodeV2Adapter } from './opencode/v2/adapter';

vi.mock('./logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const providers = {
  providers: [
    {
      id: 'github-copilot',
      models: {
        'gpt-5.6-luna': { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna' },
      },
    },
    {
      id: 'openai',
      models: {
        'gpt-5.6-luna': { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna' },
      },
    },
    {
      id: 'anthropic',
      models: {
        opus: { id: 'opus', name: 'Claude Opus', variants: { low: {} } },
      },
    },
  ],
};

describe('resolveHelperModel', () => {
  it('uses the VS Code setting before OpenCode small_model', async () => {
    const loadSmallModel = vi.fn(() => Promise.resolve('openai/gpt-5.6-luna'));
    const loadProviderConfig = vi.fn(() => Promise.resolve(providers));

    await expect(
      resolveHelperModel({
        configuredModel: 'anthropic/opus',
        loadSmallModel,
        loadProviderConfig,
        fallbackModel: null,
        isOpenAIPro: async () => false,
      })
    ).resolves.toEqual({ providerID: 'anthropic', modelID: 'opus' });
    expect(loadSmallModel).not.toHaveBeenCalled();
    expect(loadProviderConfig).not.toHaveBeenCalled();
  });

  it('uses OpenCode small_model before Luna', async () => {
    const loadProviderConfig = vi.fn(() => Promise.resolve(providers));

    await expect(
      resolveHelperModel({
        configuredModel: '',
        loadSmallModel: async () => 'anthropic/opus',
        loadProviderConfig,
        fallbackModel: null,
        isOpenAIPro: async () => false,
      })
    ).resolves.toEqual({ providerID: 'anthropic', modelID: 'opus' });
    expect(loadProviderConfig).not.toHaveBeenCalled();
  });

  it('prefers OpenAI Luna over Copilot Luna regardless of provider order', async () => {
    await expect(
      resolveHelperModel({
        configuredModel: '',
        loadSmallModel: async () => null,
        loadProviderConfig: async () => providers,
        fallbackModel: { providerID: 'anthropic', modelID: 'opus' },
        isOpenAIPro: async () => false,
      })
    ).resolves.toEqual({ providerID: 'openai', modelID: 'gpt-5.6-luna' });
  });

  it('uses Copilot Luna before the active model', async () => {
    await expect(
      resolveHelperModel({
        configuredModel: '',
        loadSmallModel: async () => null,
        loadProviderConfig: async () => ({
          providers: providers.providers.filter((p) => p.id !== 'openai'),
        }),
        fallbackModel: { providerID: 'anthropic', modelID: 'opus' },
        isOpenAIPro: async () => false,
      })
    ).resolves.toEqual({ providerID: 'github-copilot', modelID: 'gpt-5.6-luna' });
  });
});

describe('a configured OpenAI provider', () => {
  const chat = { providerID: 'zai-coding-plan', modelID: 'glm-5.3-flash' };
  const luna = { providerID: 'openai', modelID: 'gpt-6-luna' };
  // Variants as OpenCode 2.6.6 lists them for these models.
  const chatVariants = ['low', 'high', 'max'].map((id) => ({
    id,
    settings: { thinking: { type: 'enabled', clear_thinking: false }, reasoningEffort: id },
  }));
  const lunaVariants = ['none', 'low', 'medium', 'high', 'xhigh', 'max'].map((id) => ({
    id,
    settings: {
      reasoningEffort: id,
      reasoningSummary: 'auto',
      include: ['reasoning.encrypted_content'],
    },
  }));
  type Connections = IntegrationInfo['connections'];
  const signIn: Connections[number] = {
    type: 'credential',
    id: 'cred_1',
    label: 'Account',
    method: 'key',
  };

  /** Reads the catalog through the v2 adapter with the stream timeout that Varro injects. */
  async function select(openai: Partial<ProviderInfo> = {}, connections: Connections = []) {
    const settings = { chunkTimeout: 300_000 };
    const models = [
      { ...luna, variants: lunaVariants },
      { ...chat, variants: chatVariants },
    ].map(({ providerID, modelID, variants }) => ({
      id: modelID,
      modelID,
      name: modelID,
      providerID,
      enabled: true,
      variants,
      time: { released: 0 },
      cost: [],
    }));
    const adapter = new OpenCodeV2Adapter(async (_method, path) => {
      if (path === '/api/provider')
        return {
          data: [
            { id: 'openai', name: 'OpenAI', activation: 'enabled', settings, ...openai },
            { id: chat.providerID, name: 'Z.ai', activation: 'auto' },
          ],
        };
      if (path === '/api/model') return { data: models };
      if (path === '/api/integration')
        return {
          data: [
            { id: 'openai', name: 'OpenAI', methods: [], connections },
            { id: chat.providerID, name: 'Z.ai', methods: [], connections: [signIn] },
          ],
        };
      if (path === '/api/config') return [{ info: { providers: { openai: { settings } } } }];
      throw new Error(`Unexpected request: ${path}`);
    });
    adapter.setServerVersion('2.6.6');
    const chatModel = { ...chat, variant: 'max' };
    const shared = {
      configuredModel: '',
      loadSmallModel: async () => null,
      loadProviderConfig: () => adapter.request('GET', '/config/providers', undefined),
      isOpenAIPro: async () => false,
    };
    return {
      text: await resolveTextModel({ ...shared, chatModel, reasoning: 'low' }),
      helper: await resolveHelperModel({ ...shared, fallbackModel: chatModel }),
    };
  }

  it('is skipped for the Z.ai chat model when only the stream timeout is configured', async () => {
    expect(await select()).toMatchObject({ text: chat, helper: chat });
  });

  it('leaves helpers on zai-coding-plan/glm-5.3-flash with low reasoning', async () => {
    const expected = { providerID: 'zai-coding-plan', modelID: 'glm-5.3-flash', variant: 'low' };
    expect(await select()).toEqual({ text: expected, helper: expected });
  });

  it('is skipped when its configured key is empty', async () => {
    const settings = { chunkTimeout: 300_000, apiKey: '' };
    expect(await select({ settings })).toMatchObject({ text: chat, helper: chat });
  });

  it.each<[string, Partial<ProviderInfo>, Connections]>([
    ['a saved sign-in', {}, [signIn]],
    ['an environment key', {}, [{ type: 'env', name: 'OPENAI_API_KEY' }]],
    ['a configured key', { settings: { chunkTimeout: 300_000, apiKey: 'test-key' } }, []],
    ['a configured header', { headers: { Authorization: 'Bearer test-key' } }, []],
    ['a configured identity', { experimental: { identity: 'work' } }, []],
  ])('is used with %s', async (_name, openai, connections) => {
    expect(await select(openai, connections)).toEqual({
      text: { ...luna, variant: 'low' },
      helper: luna,
    });
  });
});

describe('resolveTextModel', () => {
  const luna = {
    id: 'openai',
    models: {
      'gpt-5.6-luna': { name: 'GPT-5.6 Luna' },
      'gpt-6-luna': { name: 'GPT-6 Luna' },
      'gpt-6-luna-pro': { name: 'GPT-6 Luna Pro' },
      'gpt-6-sol': { name: 'GPT-6 Sol' },
    },
  };
  const claude = {
    id: 'claude-agent',
    models: {
      opus: { name: 'Claude Opus 5.5', variants: { high: {}, low: {} } },
      'claude-haiku-4-5': { name: 'Claude Haiku 4.5' },
      haiku: { name: 'Claude Haiku 5.5' },
    },
  };
  const copilot = {
    id: 'github-copilot',
    models: {
      'claude-haiku-4.5': { name: 'Claude Haiku 4.5' },
      'claude-haiku-5.5': { name: 'Claude Haiku 5.5' },
      'gpt-6-luna': { name: 'GPT-6 Luna' },
    },
  };
  const other = {
    id: 'other',
    models: { chat: { variants: { high: {}, low: {}, none: {} } }, haiku: { name: 'Haiku' } },
  };

  type Overrides = Partial<Parameters<typeof resolveTextModel>[0]>;
  function resolve(chat: string | null, catalog: object[], overrides: Overrides = {}) {
    const [providerID = '', modelID = ''] = chat?.split('/') ?? [];
    return resolveTextModel({
      loadSmallModel: async () => null,
      loadProviderConfig: async () => ({ providers: catalog }),
      chatModel: chat ? { providerID, modelID, variant: 'high' } : null,
      isOpenAIPro: async () => false,
      reasoning: 'low',
      ...overrides,
    });
  }

  it.each([
    ['Haiku for a Claude chat', 'claude-agent/opus', [luna, claude], 'claude-agent/haiku'],
    ['Luna for an OpenAI chat', 'openai/gpt-6-sol', [claude, luna], 'openai/gpt-6-luna'],
    [
      'Haiku for a Copilot chat',
      'github-copilot/gpt-6-luna',
      [luna, claude, copilot],
      'github-copilot/claude-haiku-5.5',
    ],
    [
      'Luna before Haiku for another chat',
      'other/chat',
      [other, claude, luna],
      'openai/gpt-6-luna',
    ],
    ['Haiku without OpenAI', 'other/chat', [other, copilot, claude], 'claude-agent/haiku'],
    ['a subscription without a chat model', null, [claude], 'claude-agent/haiku'],
    [
      'another subscription when the own provider has no small model',
      'github-copilot/chat',
      [{ id: 'github-copilot', models: { chat: {} } }, claude],
      'claude-agent/haiku',
    ],
  ])('selects %s', async (_name, chat, catalog, expected) => {
    const model = await resolve(chat, catalog);
    expect(`${model?.providerID}/${model?.modelID}`).toBe(expected);
  });

  it('uses the chat model with less reasoning when no subscription is connected', async () => {
    const chat = { providerID: 'other', modelID: 'chat' };
    expect(await resolve('other/chat', [other])).toEqual({ ...chat, variant: 'low' });
    expect(await resolve('other/chat', [other], { reasoning: 'none' })).toEqual({
      ...chat,
      variant: 'none',
    });
  });

  it('does not depend on the catalog to use the chat model', async () => {
    const loadProviderConfig = () => Promise.reject(new Error('offline'));
    expect(await resolve('other/chat', [], { loadProviderConfig })).toEqual({
      providerID: 'other',
      modelID: 'chat',
    });
    expect(await resolve('other/chat', [])).toBeNull();
  });

  it('keeps explicit configuration, even for a model that is not in the catalog', async () => {
    const loadSmallModel = async () => 'gone/model';
    expect(await resolve('claude-agent/opus', [luna, claude], { loadSmallModel })).toEqual({
      providerID: 'gone',
      modelID: 'model',
    });
    expect(
      await resolve('claude-agent/opus', [luna, claude], {
        configuredModel: 'openai/gpt-6-sol',
        loadSmallModel,
      })
    ).toEqual({ providerID: 'openai', modelID: 'gpt-6-sol' });
  });

  it('keeps a configured variant and otherwise reduces reasoning', async () => {
    const loadSmallModel = async () => 'other/chat#high';
    const chat = { providerID: 'other', modelID: 'chat' };
    expect(await resolve(null, [other], { loadSmallModel })).toEqual({ ...chat, variant: 'high' });
    expect(await resolve(null, [other], { configuredModel: 'other/chat' })).toEqual({
      ...chat,
      variant: 'low',
    });
  });

  it.each([
    ['deprecated', { status: 'deprecated' }],
    ['disabled', { enabled: false }],
  ])('skips a newer %s model', async (_name, state) => {
    const models = { 'gpt-7-luna': { name: 'GPT-7 Luna', ...state }, ...luna.models };
    expect(await resolve(null, [{ id: 'openai', models }])).toMatchObject({
      modelID: 'gpt-6-luna',
    });
  });

  it.each([
    ['openai/gpt-6-sol', 'gpt-6-luna-healthcare', 'openai/gpt-6-luna'],
    ['openai/gpt-6-sol', 'gpt-6-luna-healthcare-fast', 'openai/gpt-6-luna'],
    ['openai/gpt-6-sol', 'gpt-7-luna-healthcare', 'openai/gpt-6-luna'],
    ['openai/gpt-6-sol', 'gpt-6-luna-legal', 'openai/gpt-6-luna'],
    ['claude-agent/opus', 'claude-haiku-6-healthcare', 'claude-agent/haiku'],
    ['github-copilot/gpt-6-luna', 'claude-haiku-6-healthcare', 'github-copilot/claude-haiku-5.5'],
  ])('skips a specialised model for %s: %s', async (chat, modelID, expected) => {
    const catalog = [luna, claude, copilot].map((provider) => ({
      id: provider.id,
      models: chat.startsWith(`${provider.id}/`)
        ? { [modelID]: { release_date: '2026-12-11' }, ...provider.models }
        : provider.models,
    }));
    for (const isPro of [false, true]) {
      const model = await resolve(chat, catalog, { isOpenAIPro: async () => isPro });
      expect(`${model?.providerID}/${model?.modelID}`).toBe(expected);
    }
  });

  it('uses the next provider when only a specialised model is connected', async () => {
    const models = { 'gpt-6-luna-healthcare': { name: 'GPT-6 Luna Healthcare' } };
    expect(await resolve('openai/gpt-6-sol', [{ id: 'openai', models }, claude])).toMatchObject({
      providerID: 'claude-agent',
      modelID: 'haiku',
    });
  });

  it('keeps a specialised model that is configured', async () => {
    const models = { ...luna.models, 'gpt-6-luna-healthcare': {} };
    const loadSmallModel = async () => 'openai/gpt-6-luna-healthcare';
    expect(
      await resolve('claude-agent/opus', [{ id: 'openai', models }, claude], { loadSmallModel })
    ).toEqual({ providerID: 'openai', modelID: 'gpt-6-luna-healthcare' });
  });

  it.each([
    ['openai', 'gpt-7-luna-preview', 'GPT-7 Luna Preview'],
    ['openai', 'gpt-7-luna', 'GPT-7 Luna for work'],
    ['openai', 'work', 'GPT-7 Luna'],
    ['claude-agent', 'haiku[1m]', 'Claude Haiku 6 (1M context)'],
    ['claude-agent', 'claude-haiku-6-latest', 'Claude Haiku 6 (latest)'],
    ['claude-agent', 'claude-haiku-6-20270101', 'Claude Haiku 6'],
  ])('keeps the general-purpose model %s/%s', async (providerID, modelID, name) => {
    const older = { 'gpt-6-luna': {}, 'claude-haiku-5-5': {} };
    const catalog = [{ id: providerID, models: { ...older, [modelID]: { name } } }];
    expect(await resolve(null, catalog)).toMatchObject({ providerID, modelID });
  });

  it('prefers an unversioned alias and ignores date suffixes', async () => {
    const dated = { 'claude-haiku-4-5-20251001': {}, 'claude-haiku-5-5': {} };
    expect(await resolve(null, [{ id: 'claude-agent', models: dated }])).toMatchObject({
      modelID: 'claude-haiku-5-5',
    });
    const models = { ...dated, haiku: { name: 'Claude Haiku' } };
    expect(await resolve(null, [{ id: 'claude-agent', models }])).toMatchObject({
      modelID: 'haiku',
    });
  });

  it('uses Luna Fast only on a Pro plan and only for the newest version', async () => {
    const isOpenAIPro = async () => true;
    const current = [{ id: 'openai', models: { ...luna.models, 'gpt-6-luna-fast': {} } }];
    expect(await resolve(null, current)).toMatchObject({ modelID: 'gpt-6-luna' });
    expect(await resolve(null, current, { isOpenAIPro })).toMatchObject({
      modelID: 'gpt-6-luna-fast',
    });
    const older = [{ id: 'openai', models: { ...luna.models, 'gpt-5.6-luna-fast': {} } }];
    expect(await resolve(null, older, { isOpenAIPro })).toMatchObject({ modelID: 'gpt-6-luna' });
  });
});
