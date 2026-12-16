import type { ProviderLimitStatus } from '../../shared/protocol';
import type {
  ProviderAuthRecord,
  ProviderMetadata,
  ProviderLimitAdapter,
  ProviderLimitAdapterContext,
} from './types';
import { providerLimitAdapters } from './adapters';

export function findProviderLimitAdapter(
  provider: ProviderMetadata,
  authStore: Record<string, ProviderAuthRecord>
): ProviderLimitAdapter | null {
  return providerLimitAdapters.find((adapter) => adapter.matches(provider, authStore)) ?? null;
}

export async function fetchProviderLimitFromAdapter(
  ctx: ProviderLimitAdapterContext
): Promise<ProviderLimitStatus | null> {
  const adapter = findProviderLimitAdapter(ctx.provider, ctx.authStore);
  if (!adapter) return null;
  return adapter.fetch(ctx);
}

export type { ProviderLimitAdapter, ProviderLimitAdapterContext } from './types';
