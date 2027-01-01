import type { Plugin } from 'vite';

export function pruneE2ECaches(root: string): Promise<void>;
export function e2eCacheExpiry(root: string): Plugin;
