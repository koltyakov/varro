import type { SlowRequest } from '../../shared/connection-notices';

/** What the user is waiting for, by the start of the request path. The first match wins. */
const SUBJECTS: ReadonlyArray<readonly [pattern: RegExp, subject: string]> = [
  [/^\/session\/status$/, 'session status'],
  [/^\/session\/[^/]+\/(prompt_async|command|init|resume-steering)$/, 'your message'],
  [/^\/session\/[^/]+\/message/, 'messages'],
  [/^\/session\/[^/]+\/(diff|revert|unrevert|revert-commit)$/, 'file changes'],
  [/^\/session\/[^/]+\/(abort|interrupt-child)$/, 'the stop request'],
  [/^\/session\/[^/]+\/summarize$/, 'compaction'],
  [/^\/session\/[^/]+/, 'this session'],
  [/^\/session$/, 'sessions'],
  [/^\/command$/, 'commands'],
  [/^\/agent$/, 'agents'],
  [/^\/skill$/, 'skills'],
  [/^\/mcp\/[^/]+\/auth/, 'MCP sign-in'],
  [/^\/mcp/, 'MCP servers'],
  [/^\/lsp$/, 'language servers'],
  [/^\/permission/, 'permissions'],
  [/^\/question/, 'questions'],
  [/^\/(provider|config\/providers|model)(\/|$)/, 'models'],
  [/^\/vcs\//, 'Git status'],
];
const OTHER_SUBJECT = 'other data';
const MAX_SUBJECTS = 2;

/** Names what is late in plain words, such as "session status and commands". */
export function describeSlowRequests(requests: readonly SlowRequest[]): string {
  const subjects = new Set<string>();
  let hasOther = false;
  for (const { path } of requests) {
    const subject = SUBJECTS.find(([pattern]) => pattern.test(path))?.[1];
    if (subject) subjects.add(subject);
    else hasOther = true;
  }
  if (hasOther) subjects.add(OTHER_SUBJECT);
  const names = [...subjects];
  if (names.length <= MAX_SUBJECTS) return names.join(' and ');
  return `${names.slice(0, MAX_SUBJECTS).join(', ')} and ${names.length - MAX_SUBJECTS} more`;
}

/** The exact requests, for the tooltip and bug reports. */
export function listSlowRequests(requests: readonly SlowRequest[]): string {
  return [...new Set(requests.map(({ method, path }) => `${method} ${path}`))].join('\n');
}
