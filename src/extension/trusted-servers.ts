/* oxlint-disable anti-slop/no-runtime-typeof -- Workspace state is untyped; only string entries are accepted. */
import type { Memento } from 'vscode';
import type { LocalServerAccount } from './process-inspection';

const STORAGE_KEY = 'varro.trustedServers';

/** Omits process identity, so restarts stay trusted but a different owner does not. */
function trustEntry(url: string, account: LocalServerAccount): string | undefined {
  // A lookup that ran out of time says nothing about the owner that was trusted.
  if (account.timedOut) return undefined;
  if (account.kind === 'unknown') return `${url} unknown`;
  if (account.kind === 'different-user' && account.accountId)
    return `${url} account:${account.accountId}`;
  return undefined;
}

/** Servers the user chose to always connect to in this workspace. Grants no lifecycle rights. */
export class TrustedServers {
  constructor(
    private readonly storage: Pick<Memento, 'get' | 'update'>,
    private readonly onEntriesChanged: (hasEntries: boolean) => void
  ) {
    this.notify();
  }

  has(url: string, account: LocalServerAccount): boolean {
    const entry = trustEntry(url, account);
    return entry !== undefined && this.read().includes(entry);
  }

  async remember(url: string, account: LocalServerAccount): Promise<void> {
    const entry = trustEntry(url, account);
    const entries = this.read();
    if (!entry || entries.includes(entry)) return;
    await this.store([...entries, entry]);
  }

  async clear(): Promise<void> {
    await this.store(undefined);
  }

  private async store(entries: string[] | undefined): Promise<void> {
    const write = this.storage.update(STORAGE_KEY, entries);
    // VS Code applies the value in memory before the write settles, and `has` already sees it.
    this.notify();
    await write;
  }

  private notify(): void {
    this.onEntriesChanged(this.read().length > 0);
  }

  private read(): string[] {
    const stored = this.storage.get<unknown>(STORAGE_KEY);
    return Array.isArray(stored)
      ? stored.filter((entry): entry is string => typeof entry === 'string')
      : [];
  }
}
