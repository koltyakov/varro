import { vi } from 'vitest';

/**
 * `vi.waitFor` with its default 50 ms poll. Do not shorten the interval: many hook tests check
 * that something did not happen, or happened once, right after a wait, and the 50 ms between
 * polls is what gives a premature or duplicate effect time to show up. A 1 ms poll let most of
 * those effects through. To make a test faster, hold the relevant state on a fake clock instead.
 */
export function waitFor<T>(callback: () => T | Promise<T>): Promise<T> {
  return vi.waitFor(callback);
}
