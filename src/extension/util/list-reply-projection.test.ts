/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion -- The fixtures list only the fields that the projection and its readers use. */
import { describe, expect, it } from 'vitest';
import type { Provider } from '../../shared/opencode-types';
import { promptCacheLifetimeFor } from '../../shared/prompt-cache-lifetime';
import { getPromptCompletionVariant } from '../../shared/prompt-completion';
import { projectCatalogReply, projectSessionListReply } from './list-reply-projection';

describe('list reply projection', () => {
  it('leaves both copies of the permission rules out of listed sessions', () => {
    const rules = [{ action: 'shell', resource: '*', effect: 'ask' }];
    const session = { id: 'ses_1', title: 'Chat', permission: rules, permissions: rules };
    const listed = { id: 'ses_1', title: 'Chat' };

    expect(projectSessionListReply([session])).toEqual([listed]);
    expect(projectSessionListReply({ items: [session], hasMore: true })).toEqual({
      items: [listed],
      hasMore: true,
    });
    // The host keeps using its own copy.
    expect(session.permissions).toBe(rules);
  });

  it.each([
    ['/config/providers', 'providers'],
    ['/provider', 'all'],
  ])('leaves request settings and credentials out of %s', (path, key) => {
    const request = {
      body: { a: 1 },
      headers: { authorization: 'secret' },
      package: '@ai-sdk/openai',
      settings: { apiKey: 'secret' },
      options: { apiKey: 'secret' },
    };
    const model = { id: 'm', name: 'Model', cost: { input: 1, output: 2 }, futureField: true };
    const data = {
      [key]: [
        {
          id: 'p',
          name: 'Provider',
          key: 'secret',
          ...request,
          models: {
            m: {
              ...model,
              ...request,
              variants: { high: { id: 'high', headers: {}, settings: { include: ['x'] } } },
            },
          },
        },
      ],
      default: { p: 'm' },
    };

    expect(projectCatalogReply('GET', path, data)).toEqual({
      [key]: [{ id: 'p', name: 'Provider', models: { m: { ...model, variants: { high: {} } } } }],
      default: { p: 'm' },
    });
  });

  it('keeps what the composer derives from models', () => {
    const providers = [
      {
        id: 'custom',
        name: 'Custom',
        source: 'config',
        options: { apiKey: 'secret' },
        models: {
          claude: {
            id: 'claude',
            name: 'Claude',
            api: { id: 'claude-sonnet-4-5', npm: '@ai-sdk/anthropic', url: '' },
            capabilities: {},
            cost: { input: 3, output: 15 },
            options: { cache: { ttl: '1h' }, apiKey: 'secret' },
            variants: {
              // Names that say nothing about effort, so only the settings can rank them.
              alpha: { settings: { reasoningEffort: 'high' } },
              beta: { body: { reasoning: { effort: 'low' } } },
              gamma: { disabled: true, options: { reasoningEffort: 'minimal' } },
            },
          },
        },
      },
    ] as unknown as Provider[];
    const projected = (
      projectCatalogReply('GET', '/config/providers', { providers }) as { providers: Provider[] }
    ).providers;
    const model = { providerID: 'custom', modelID: 'claude' };

    expect(JSON.stringify(projected)).not.toContain('secret');
    expect(getPromptCompletionVariant('custom/claude', providers)).toBe('beta');
    expect(getPromptCompletionVariant('custom/claude', projected)).toBe('beta');
    expect(promptCacheLifetimeFor(projected, model)).toEqual(
      promptCacheLifetimeFor(providers, model)
    );
  });

  it('drops a command template only when a description can replace it', () => {
    const described = { name: 'a', description: 'Does A', template: 'Long skill text' };
    const bare = { name: 'b', description: '', template: 'Shown instead' };

    expect(projectCatalogReply('GET', '/command', [described, bare])).toEqual([
      { ...described, template: '' },
      bare,
    ]);
  });

  it('leaves other replies alone', () => {
    const data = [{ description: 'x', template: 'y', permission: [] }];
    expect(projectCatalogReply('GET', '/agent', data)).toBe(data);
    expect(projectCatalogReply('POST', '/command', data)).toBe(data);
  });
});
