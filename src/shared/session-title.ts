const LEGACY_NEW_SESSION_TITLE = 'New session';

const GENERATED_NEW_SESSION_TITLE =
  /^(?:New|Child) session\s+-\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function normalizeSessionTitle(title: string | null | undefined): string {
  const trimmed = title?.trim();
  if (!trimmed) return '';
  if (trimmed === LEGACY_NEW_SESSION_TITLE) return 'New Chat';
  if (GENERATED_NEW_SESSION_TITLE.test(trimmed)) return 'New Chat';
  return trimmed;
}

export function isPlaceholderSessionTitle(title: string | null | undefined): boolean {
  const normalized = normalizeSessionTitle(title).toLowerCase();
  return !normalized || normalized === 'new chat';
}

// The title agent can only see the caption. Match whole generic titles, never a prefix
// of a specific one such as "Check this deployment". The host verifies the images.
export function isSessionTitleFallbackCandidate(title: string | null | undefined): boolean {
  if (isPlaceholderSessionTitle(title)) return true;
  const normalized = (title ?? '')
    .toLowerCase()
    .replace(/\[image \d+\]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[.!?\s]+$/, '')
    .trimStart();
  if (!normalized || normalized === 'empty message') return true;
  if (/^(?:images?|screenshots?)(?: \d+| (?:analysis|review|comparison|check))?$/.test(normalized))
    return true;

  const request = normalized.replace(/^(?:can you |could you |request to )?(?:please )?/, '');
  const subject = request.replace(
    /^(?:check|review|inspect|compare|analy[sz]e|explain|fix|look at|take a look at) /,
    ''
  );
  if (subject === request) return false;
  return (
    /^(?:this|these|this out|it|them)$/.test(subject) ||
    /^(?:(?:this|these|the) )?(?:attached )?(?:images?|screenshots?)$/.test(subject)
  );
}
