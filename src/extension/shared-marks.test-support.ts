import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { vi } from 'vitest';
import type { Persistence } from '../shared/persistence';

/** One workspace's own storage, as an editor window or host sees it. */
// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- Old editor storage holds opaque values.
export function createWorkspacePersistence(initial: Readonly<Record<string, unknown>> = {}) {
  const values = new Map<string, unknown>(Object.entries(initial));
  const persistence = {
    // SAFETY: This in-memory fixture returns the values its test supplied.
    get: <T>(key: string) => structuredClone(values.get(key)) as T | undefined,
    set: vi.fn(<T>(key: string, value: T) => {
      values.set(key, value);
    }),
    remove: vi.fn((key: string) => {
      values.delete(key);
    }),
  } satisfies Persistence;
  return { persistence, values };
}

/** Waits until only the file watcher can deliver changes, not the store's startup recheck. */
export async function settleWatchers(...managers: { refresh(): Promise<void> }[]) {
  await Promise.all(managers.map((manager) => manager.refresh()));
  await delay(350);
}

/** A shared directory for one test. Windows opened on it share the same marks. */
export function createSharedDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'varro-session-marks-'));
  return {
    directory,
    // oxlint-disable-next-line anti-slop/no-unknown-returns -- Tests assert on the raw file.
    read: (fileName: string): unknown =>
      JSON.parse(readFileSync(join(directory, fileName), 'utf8')),
    write: (fileName: string, contents: string) =>
      writeFileSync(join(directory, fileName), contents),
    remove: () => rmSync(directory, { recursive: true, force: true }),
  };
}
