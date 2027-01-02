import type { Plugin } from 'vite';

export const HARNESS_PAGE: string;
export const HARNESS_ASSETS: string;
export function e2eHarness(options?: {
  build?: () => Promise<Map<string, string | Uint8Array>>;
}): Plugin;
