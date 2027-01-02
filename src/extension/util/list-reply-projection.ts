/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-known-value-widening -- List projections receive untrusted API trees and pass through fields they do not know. The webview client validates each reply. */
import { asRecord, isString } from '../../shared/type-utils';

/** What `getPromptCompletionVariant` reads to rank a variant by its reasoning effort. */
const VARIANT_REASONING_KEYS = [
  'disabled',
  'reasoning',
  'thinking',
  'reasoningEffort',
  'reasoning_effort',
] as const;
const VARIANT_SETTING_GROUPS = ['options', 'settings', 'body'] as const;

/**
 * Leaves permission rules out of listed sessions. They are most of a long list, and V2 sessions
 * carry them twice. The webview reads the rules of one session from `GET /session/{id}`.
 */
export function projectSessionListReply(data: unknown): unknown {
  if (Array.isArray(data)) return data.map(withoutPermissionRules);
  const page = asRecord(data);
  return page && Array.isArray(page.items)
    ? { ...page, items: page.items.map(withoutPermissionRules) }
    : data;
}

/**
 * Leaves out catalog fields that only OpenCode needs, such as request settings and skill texts.
 * Replies are copied, because the host can keep using the original. Unknown fields stay.
 */
export function projectCatalogReply(method: string, pathname: string, data: unknown): unknown {
  if (method !== 'GET') return data;
  if (pathname === '/command') return Array.isArray(data) ? data.map(projectCommand) : data;
  const key =
    pathname === '/config/providers' ? 'providers' : pathname === '/provider' ? 'all' : undefined;
  const catalog = asRecord(data);
  const providers = key && catalog?.[key];
  return key && Array.isArray(providers)
    ? { ...catalog, [key]: providers.map(projectProvider) }
    : data;
}

function withoutPermissionRules(value: unknown): unknown {
  const session = asRecord(value);
  if (!session) return value;
  const { permission: _permission, permissions: _permissions, ...listed } = session;
  return listed;
}

/** The template stands in for a missing description, so only described commands lose it. */
function projectCommand(value: unknown): unknown {
  const command = asRecord(value);
  return command?.description && isString(command.template) ? { ...command, template: '' } : value;
}

function projectProvider(value: unknown): unknown {
  const provider = asRecord(value);
  if (!provider) return value;
  const { key: _key, ...listed } = withoutRequestSettings(provider);
  const models = asRecord(provider.models);
  if (models) listed.models = mapValues(models, projectModel);
  return listed;
}

function projectModel(value: unknown): unknown {
  const model = asRecord(value);
  if (!model) return value;
  const listed = withoutRequestSettings(model);
  const variants = asRecord(model.variants);
  if (variants) listed.variants = mapValues(variants, projectVariant);
  return listed;
}

/** `api` stays: the prompt cache lifetime depends on the package and the provider's model ID. */
function withoutRequestSettings(value: Record<string, unknown>): Record<string, unknown> {
  const {
    body: _body,
    headers: _headers,
    options,
    package: _package,
    request: _request,
    settings: _settings,
    ...listed
  } = value;
  const ttl = asRecord(asRecord(options)?.cache)?.ttl;
  return isString(ttl) ? { ...listed, options: { cache: { ttl } } } : listed;
}

function projectVariant(value: unknown): unknown {
  const variant = asRecord(value);
  if (!variant) return value;
  const listed = pickReasoning(variant);
  for (const group of VARIANT_SETTING_GROUPS) {
    const settings = asRecord(variant[group]);
    const reasoning = settings && pickReasoning(settings);
    if (reasoning && Object.keys(reasoning).length > 0) listed[group] = reasoning;
  }
  return listed;
}

function pickReasoning(value: Record<string, unknown>): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const key of VARIANT_REASONING_KEYS) if (value[key] !== undefined) picked[key] = value[key];
  return picked;
}

function mapValues(record: Record<string, unknown>, project: (value: unknown) => unknown) {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, project(value)]));
}
