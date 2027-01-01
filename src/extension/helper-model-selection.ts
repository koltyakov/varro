/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type -- Provider payloads are untrusted and are decoded into model selections here. */
/* oxlint-disable anti-slop/no-known-value-widening -- Inferred provider records are intentionally returned through model-selection contracts. */
import type { ChatModelSelection } from '../shared/protocol';
import { asRecord } from '../shared/type-utils';
import { parseModelRoute } from './sidebar-provider-utils';

type HelperModelSelectionOptions = {
  configuredModel: unknown;
  loadSmallModel: () => Promise<unknown>;
  loadProviderConfig: () => Promise<unknown>;
  fallbackModel: ChatModelSelection | null;
  isOpenAIPro: () => Promise<boolean>;
};

type TextModelSelectionOptions = {
  /** The task's own setting, when it has one. */
  configuredModel?: unknown;
  loadSmallModel: () => Promise<unknown>;
  loadProviderConfig: () => Promise<unknown>;
  /** Its provider decides which small model is preferred. */
  chatModel: ChatModelSelection | null;
  isOpenAIPro: () => Promise<boolean>;
  /** Titles need no reasoning. Longer text gets a little. */
  reasoning: 'none' | 'low';
};

/** The small model used with each subscription. */
const SMALL_MODEL_FAMILIES = new Map<string, 'luna' | 'haiku'>([
  ['claude-agent', 'haiku'],
  ['openai', 'luna'],
  ['github-copilot', 'haiku'],
]);
const SMALL_MODEL_FALLBACK_PROVIDERS = ['openai', 'claude-agent'];

/**
 * Picks the model for short text tasks: explicit configuration, the newest small model of the
 * chat's own provider, then of a connected OpenAI or Claude subscription, then the chat model.
 * An explicit model is never replaced, because that could send the text to another provider.
 */
export async function resolveTextModel({
  configuredModel,
  loadSmallModel,
  loadProviderConfig,
  chatModel,
  isOpenAIPro,
  reasoning,
}: TextModelSelectionOptions): Promise<ChatModelSelection | null> {
  const configured =
    parseConfiguredModel(configuredModel) ??
    parseConfiguredModel(await loadSmallModel().catch(() => null));
  if (configured?.variant) return configured;

  const catalog = await loadProviderConfig().catch(() => null);
  if (configured) return withReducedReasoning(configured, catalog, reasoning);

  const chatProviders = chatModel ? [chatModel.providerID] : [];
  // Providers without a known small model are skipped.
  for (const providerID of new Set([...chatProviders, ...SMALL_MODEL_FALLBACK_PROVIDERS])) {
    const model = await findNewestSmallModel(catalog, providerID, isOpenAIPro);
    if (model) return withReducedReasoning(model, catalog, reasoning);
  }

  if (!chatModel) return null;
  // A loaded catalog without the chat model means that the provider was disconnected.
  if (
    Array.isArray(asRecord(catalog)?.providers) &&
    !findProviderModel(catalog, chatModel.providerID, chatModel.modelID)
  )
    return null;
  return withReducedReasoning(chatModel, catalog, reasoning);
}

function parseConfiguredModel(value: unknown): ChatModelSelection | null {
  const route = parseModelRoute(value);
  if (!route) return null;
  const variant = typeof value === 'string' ? getString(value.split('#')[1]) : null;
  return variant ? { ...route, variant } : route;
}

function withReducedReasoning(
  { providerID, modelID }: ChatModelSelection,
  catalog: unknown,
  reasoning: 'none' | 'low'
): ChatModelSelection {
  const model = findProviderModel(catalog, providerID, modelID);
  const variant = model && findReducedReasoningVariant(model, reasoning);
  return variant ? { providerID, modelID, variant } : { providerID, modelID };
}

type SmallModel = { modelID: string; version: number[]; released: number; fast: boolean };

async function findNewestSmallModel(
  catalog: unknown,
  providerID: string,
  isOpenAIPro: () => Promise<boolean>
): Promise<ChatModelSelection | null> {
  const family = SMALL_MODEL_FAMILIES.get(providerID);
  const providers = asRecord(catalog)?.providers;
  if (!family || !Array.isArray(providers)) return null;
  const provider = providers
    .map((item) => asRecord(item))
    .find((item) => getString(item?.id) === providerID);
  if (!provider || !hasProviderCredentials(provider)) return null;

  const candidates: SmallModel[] = [];
  for (const [modelKey, rawModel] of Object.entries(asRecord(provider.models) ?? {})) {
    const model = asRecord(rawModel);
    if (!model || model.enabled === false) continue;
    if (getString(model.status)?.toLowerCase() === 'deprecated') continue;
    const modelID = getString(model.id) || modelKey;
    const name = getString(model.name) || '';
    const identity = `${modelID} ${name}`.toLowerCase().replace(/[-_.]+/g, ' ');
    if (!new RegExp(`\\b${family}\\b`).test(identity) || /\bpro\b/.test(identity)) continue;
    // The name can be customised, so it only counts when the ID does not name the family.
    const label = modelID.toLowerCase().includes(family) ? modelID : name;
    if (isSpecialisedModel(label, family)) continue;
    candidates.push({
      modelID,
      version: readModelVersion(modelID) ?? readModelVersion(name) ?? [Infinity],
      released: Date.parse(getString(model.release_date) || '') || 0,
      fast: /\bfast\b/.test(identity) || asRecord(model.options)?.serviceTier === 'priority',
    });
  }
  candidates.sort(compareNewestFirst);

  const standard = candidates.find((model) => !model.fast);
  const fast = candidates.find((model) => model.fast);
  // Fast costs more of the plan's allowance, and speed is no reason to use an older model.
  const canUseFast = fast && (!standard || compareVersions(fast, standard) <= 0);
  const selected = canUseFast && (await isOpenAIPro().catch(() => false)) ? fast : standard;
  return selected ? { providerID, modelID: selected.modelID } : null;
}

/**
 * OpenCode v2 enables every provider named in its config, even without a sign-in, and then sends
 * requests without a key. Varro's own OpenAI stream timeout is such an entry. Only v2 reports
 * `activation`. V1 hides the sign-in of a configured provider, so its providers are kept.
 */
function hasProviderCredentials(provider: Record<string, unknown>): boolean {
  if (provider.activation !== 'enabled') return true;
  if (provider.source === 'api' || provider.source === 'env') return true;
  if (getString(asRecord(provider.experimental)?.identity)) return true;
  const options = asRecord(provider.options);
  return (
    ['apiKey', 'authToken', 'accessToken', 'gatewayApiKey'].some((key) =>
      getString(options?.[key])
    ) ||
    Object.entries(asRecord(provider.headers) ?? {}).some(
      ([name, value]) => /^(?:authorization|(?:x-)?api-key)$/i.test(name) && getString(value)
    )
  );
}

/** True for a qualifier other than a version, date or speed, such as `gpt-6-luna-healthcare`. */
function isSpecialisedModel(label: string, family: string): boolean {
  const general = new Set([family, 'gpt', 'claude', 'fast', 'latest', 'preview']);
  return label
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .some((word) => word && !general.has(word) && !/^v?\d+[km]?$/.test(word));
}

/** Null for an alias like `haiku`, which follows the newest version. */
function readModelVersion(value: string): number[] | null {
  const version = /\b(?:gpt|haiku|claude)[-\s]v?(\d{1,2}(?:[.-]\d{1,2}\b)*)(?!\d)/i.exec(
    value
  )?.[1];
  return version ? version.split(/[.-]/).map(Number) : null;
}

function compareNewestFirst(left: SmallModel, right: SmallModel): number {
  return compareVersions(left, right) || right.released - left.released;
}

function compareVersions(left: SmallModel, right: SmallModel): number {
  for (let index = 0; index < Math.max(left.version.length, right.version.length); index++) {
    const a = left.version[index] ?? 0;
    const b = right.version[index] ?? 0;
    if (a !== b) return b > a ? 1 : -1;
  }
  return 0;
}

/** Selects the permission judge's model. Text tasks use `resolveTextModel`. */
export async function resolveHelperModel({
  configuredModel,
  loadSmallModel,
  loadProviderConfig,
  fallbackModel,
  isOpenAIPro,
}: HelperModelSelectionOptions): Promise<ChatModelSelection | null> {
  const route = parseModelRoute(configuredModel);
  if (route) return route;

  const smallModel = parseModelRoute(await loadSmallModel().catch(() => null));
  if (smallModel) return smallModel;

  const providerConfig = await loadProviderConfig().catch(() => null);
  const luna = findGptLunaModels(providerConfig);
  if (luna.openAIFast && (await isOpenAIPro().catch(() => false))) return luna.openAIFast;
  if (luna.openAI) return luna.openAI;
  if (luna.copilot) return luna.copilot;

  return resolveFallbackModel(providerConfig, fallbackModel);
}

function findGptLunaModels(value: unknown): {
  openAI: ChatModelSelection | null;
  openAIFast: ChatModelSelection | null;
  copilot: ChatModelSelection | null;
} {
  const providers = asRecord(value)?.providers;
  if (!Array.isArray(providers)) return { openAI: null, openAIFast: null, copilot: null };
  let openAI: ChatModelSelection | null = null;
  let openAIFast: ChatModelSelection | null = null;
  let copilot: ChatModelSelection | null = null;

  for (const rawProvider of providers) {
    const provider = asRecord(rawProvider);
    const providerID = getString(provider?.id);
    const models = asRecord(provider?.models);
    if (!provider || !providerID || !models || !hasProviderCredentials(provider)) continue;

    for (const [modelKey, rawModel] of Object.entries(models)) {
      const model = asRecord(rawModel);
      const modelID = getString(model?.id) || modelKey;
      const identity =
        `${modelID} ${getString(model?.name) || ''} ${getString(model?.family) || ''}`
          .toLowerCase()
          .replace(/[-_.]+/g, ' ');
      if (getString(model?.status)?.toLowerCase() === 'deprecated') continue;
      if (!/\bgpt\b/.test(identity) || !/\bluna\b/.test(identity)) continue;

      const options = asRecord(model?.options);
      const isFast = /\bfast\b/.test(identity) || options?.serviceTier === 'priority';
      if (providerID === 'openai' && isFast && !openAIFast) {
        openAIFast = { providerID, modelID };
      } else if (providerID === 'openai' && !isFast && !/\bpro\b/.test(identity) && !openAI) {
        openAI = { providerID, modelID };
      } else if (providerID === 'github-copilot' && !/\bpro\b/.test(identity) && !copilot) {
        copilot = { providerID, modelID };
      }
    }
  }
  return { openAI, openAIFast, copilot };
}

function resolveFallbackModel(
  value: unknown,
  fallbackModel: ChatModelSelection | null
): ChatModelSelection | null {
  if (!fallbackModel) return null;
  const model = findProviderModel(value, fallbackModel.providerID, fallbackModel.modelID);
  if (!model) return null;
  const variant = findReducedReasoningVariant(model, 'low');
  const selection: ChatModelSelection = {
    providerID: fallbackModel.providerID,
    modelID: fallbackModel.modelID,
  };
  if (variant) selection.variant = variant;
  return selection;
}

function findProviderModel(
  value: unknown,
  providerID: string,
  modelID: string
): Record<string, unknown> | null {
  const providers = asRecord(value)?.providers;
  if (!Array.isArray(providers)) return null;
  const provider = providers
    .map((item) => asRecord(item))
    .find((item) => getString(item?.id) === providerID);
  const models = asRecord(provider?.models);
  if (!models) return null;
  const direct = asRecord(models[modelID]);
  if (direct) return direct;
  for (const rawModel of Object.values(models)) {
    const model = asRecord(rawModel);
    if (getString(model?.id) === modelID) return model;
  }
  return null;
}

function findReducedReasoningVariant(
  model: Record<string, unknown>,
  preferred: 'low' | 'none'
): string | null {
  const variants = asRecord(model.variants);
  if (!variants) return null;
  const entries = Object.entries(variants);
  const other = preferred === 'low' ? 'none' : 'low';
  const match =
    entries.find(([name, config]) => isReasoningVariant(name, config, preferred)) ??
    entries.find(([name, config]) => isReasoningVariant(name, config, other));
  return match?.[0] || null;
}

function isReasoningVariant(name: string, value: unknown, target: 'low' | 'none'): boolean {
  const normalizedName = name.toLowerCase().replace(/[-_]+/g, ' ').trim();
  const config = asRecord(value);
  const options = asRecord(config?.options);
  const effort = (
    getString(config?.reasoningEffort) ||
    getString(config?.reasoning_effort) ||
    getString(options?.reasoningEffort) ||
    getString(options?.reasoning_effort) ||
    ''
  )
    .toLowerCase()
    .replace(/[-_]+/g, ' ')
    .trim();
  if (target === 'low') {
    return /\b(minimal|low|light|fast)\b/.test(normalizedName) || effort === 'low';
  }
  return (
    ['none', 'off', 'disabled', 'no reasoning', 'no thinking'].includes(normalizedName) ||
    ['none', 'off', 'disabled'].includes(effort)
  );
}

function getString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}
