import { vi } from 'vitest';

/**
 * `vi.waitFor` with a 1 ms poll. Hook flows settle through several promise and task hops, so the
 * default 50 ms interval only adds fixed idle time per wait. The timeout stays at the default.
 * Under fake timers each poll also advances fake time by the interval, so keep the default there.
 */
export function waitFor<T>(callback: () => T | Promise<T>): Promise<T> {
  return vi.waitFor(callback, vi.isFakeTimers() ? undefined : { interval: 1 });
}
