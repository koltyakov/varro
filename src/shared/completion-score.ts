/**
 * Both indexes cache lowercase candidates and fold the query once per search.
 * Leave one point between tiers for filename preference. Within a tier, favor
 * short candidates, early matches and tightly grouped letters.
 */
export function scoreCompletionMatch(candidateLower: string, queryLower: string): number {
  if (!queryLower || queryLower.length > candidateLower.length) return 0;
  if (candidateLower === queryLower) return 8;

  const start = candidateLower.indexOf(queryLower);
  if (start === 0) return 6 + 1 / candidateLower.length;
  if (start > 0) return 4 + 1 / (candidateLower.length + start * 4);
  if (queryLower.length === 1) return 0;

  // Scan forward only. A skipped separator is fine, but query characters
  // (including an explicit slash) must occur in order.
  const first = candidateLower.indexOf(queryLower[0]!);
  if (first < 0) return 0;
  let last = first;
  for (let i = 1; i < queryLower.length; i++) {
    last = candidateLower.indexOf(queryLower[i]!, last + 1);
    if (last < 0) return 0;
  }
  const gaps = last - first + 1 - queryLower.length;
  return 2 + 1 / (candidateLower.length + first * 4 + gaps * 8);
}
