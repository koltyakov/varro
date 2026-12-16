import { asRecord, getString, isNumber } from './type-utils';

export interface ContextBucket {
  id: string;
  label: string;
  tokens: number;
  count: number;
  items: { label: string; tokens: number }[];
}

export interface ContextSnapshot {
  sessionID: string;
  throughSeq: number;
  measured: number;
  limit: number;
  compactionTrigger?: number;
  reserve?: number;
  estimatedTotal: number;
  buckets: ContextBucket[];
}

const labels = new Map([
  ['files', 'Files'],
  ['shell', 'Shell output'],
  ['agents', 'Agents'],
  ['chat', 'Chat'],
  ['media', 'Media'],
  ['skills', 'Skills'],
  ['agents_global', 'Global instructions'],
  ['agents_local', 'Project instructions'],
  ['baseline', 'Baseline'],
  ['mcp', 'MCP'],
  ['cm_catalog', 'Tool definitions'],
  ['codemode', 'Code mode'],
  ['reasoning', 'Reasoning'],
  ['compaction', 'Compaction'],
  ['notices', 'Notices'],
]);

export const CONTEXT_COLORS = ['#52a7e8', '#8ac77a', '#deb356', '#bd98e9', '#64c6c7', '#aaa'];

export function contextCount<T>(value: T): number {
  if (!isNumber(value) || !Number.isSafeInteger(value) || value < 0)
    throw new Error('Invalid context count');
  return value;
}

// Only forward the bounded breakdown, never prompt text or the step history.
export function contextSnapshot<T>(value: T, sessionID: string): ContextSnapshot {
  const data = asRecord(value);
  const window = asRecord(data?.window);
  if (data?.sessionID !== sessionID || !window || !Array.isArray(data.buckets))
    throw new Error('Invalid session context');
  const buckets = data.buckets
    .slice(0, 64)
    .map(asRecord)
    .map((bucket) => {
      const id = getString(bucket?.id);
      if (!id || !Array.isArray(bucket?.items)) throw new Error('Invalid context category');
      return {
        id,
        label: labels.get(id) ?? id.slice(0, 64),
        tokens: contextCount(bucket.tokens),
        count: contextCount(bucket.count),
        items: bucket.items
          .slice(0, 8)
          .map(asRecord)
          .map((row, index) => {
            // OpenCode uses snippets of message and reasoning text as labels, even with includeText=false.
            const label =
              id === 'chat'
                ? `Message ${index + 1}`
                : id === 'reasoning'
                  ? `Reasoning ${index + 1}`
                  : getString(row?.label).slice(0, 512);
            return { label, tokens: contextCount(row?.tokens) };
          }),
      };
    })
    .filter((bucket) => bucket.tokens > 0)
    .toSorted((a, b) => b.tokens - a.tokens);
  return {
    sessionID,
    throughSeq: contextCount(data.throughSeq),
    estimatedTotal: contextCount(data.estimatedTotal),
    measured: contextCount(window.measured ?? 0),
    limit: contextCount(window.limit),
    compactionTrigger:
      window.compactionTrigger === undefined ? undefined : contextCount(window.compactionTrigger),
    reserve: window.reserve === undefined ? undefined : contextCount(window.reserve),
    buckets,
  };
}
