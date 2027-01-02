import type { ProviderLimitStatus } from '../../shared/protocol';
export type ProviderAuthRecord =
  | {
      type: 'oauth';
      access: string;
      refresh?: string;
      expires?: number;
      accountId?: string;
      methodID?: string;
      credentialID?: string;
    }
  | { type: 'api' | 'wellknown'; key: string };

type ProviderModel = {
  api?: {
    url?: string;
  };
};

// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- Each adapter decodes its own additional provider fields.
export type ProviderMetadata = {
  id: string;
  options?: Record<string, unknown>;
  models: Record<string, ProviderModel>;
  [key: string]: unknown;
};

export class ProviderQuotaIdentityChanged extends Error {
  constructor() {
    super('Provider quota credentials changed; retry with the current identity');
  }
}

export interface ProviderLimitAdapterContext {
  provider: ProviderMetadata;
  authStore: Record<string, ProviderAuthRecord>;
  modelID: string | null;
  checkedAt: number;
  signal?: AbortSignal;
  /** The server may run on another machine, so never read this host's files, environment or logins. */
  serverCredentialsOnly?: boolean;
  coordinate?(
    identity: string[],
    poll: () => Promise<ProviderLimitStatus>,
    observation?: {
      enabled?: boolean;
      /** Plan from the local login, added to observed updates because snapshots omit it. */
      planName?: string;
      /** Outlives token renewals. Only its hash is stored, to find the account's last quotas. */
      accountID?: string;
      isIdentityCurrent?(authStore: Record<string, ProviderAuthRecord>): Promise<boolean>;
    }
  ): Promise<ProviderLimitStatus>;
  setProviderAuth?(providerID: string, auth: ProviderAuthRecord): Promise<void>;
}

export interface ProviderLimitAdapterCapabilities {
  localFile?: boolean;
  oauthRefresh?: boolean;
  localIpc?: boolean;
}

export interface ProviderLimitAdapter {
  id: string;
  matches(provider: ProviderMetadata, authStore: Record<string, ProviderAuthRecord>): boolean;
  fetch(ctx: ProviderLimitAdapterContext): Promise<ProviderLimitStatus>;
  capabilities?: ProviderLimitAdapterCapabilities;
}
