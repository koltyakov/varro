/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters -- REST payloads are untrusted and validated against endpoint contracts before use. */
import { asRecord } from '../sidebar-provider-utils';

/** Resolves with `fallback` once `stop` fires, even if the request does not react to its signal. */
export async function readUntilStopped<T>(
  stop: AbortSignal,
  fallback: T,
  read: () => Promise<T>
): Promise<T> {
  if (stop.aborted) return fallback;
  let onStop = () => {};
  const stopped = new Promise<T>((resolve) => {
    onStop = () => resolve(fallback);
    stop.addEventListener('abort', onStop, { once: true });
  });
  try {
    return await Promise.race([read(), stopped]);
  } catch (error) {
    if (stop.aborted) return fallback;
    throw error;
  } finally {
    stop.removeEventListener('abort', onStop);
  }
}

export function collectDescendantSessions(value: unknown, rootSessionID: string) {
  if (!Array.isArray(value)) return [];
  const childrenByParent = new Map<string, Array<{ id: string; tokens?: unknown }>>();
  for (const item of value) {
    const session = asRecord(item);
    const id = typeof session?.id === 'string' ? session.id : undefined;
    const parentID = typeof session?.parentID === 'string' ? session.parentID : undefined;
    if (!id || !parentID) continue;
    const children = childrenByParent.get(parentID);
    const child = { id, tokens: session?.tokens };
    if (children) children.push(child);
    else childrenByParent.set(parentID, [child]);
  }

  const result: Array<{ id: string; tokens?: unknown }> = [];
  const visited = new Set<string>([rootSessionID]);
  const pending = [...(childrenByParent.get(rootSessionID) || [])];
  while (pending.length > 0) {
    const session = pending.shift();
    if (!session || visited.has(session.id)) continue;
    visited.add(session.id);
    result.push(session);
    pending.push(...(childrenByParent.get(session.id) || []));
  }
  return result;
}

export function isNotFoundError(error: unknown) {
  return error instanceof Error && /^404\b/.test(error.message);
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  map: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = [];
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(items.length, Math.max(1, concurrency)) },
    async () => {
      for (;;) {
        const index = nextIndex++;
        if (index >= items.length) return;
        results[index] = await map(items[index]!);
      }
    }
  );
  await Promise.all(workers);
  return results;
}
