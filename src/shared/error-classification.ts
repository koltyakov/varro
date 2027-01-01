const FRIENDLY_ERROR_NAMES = new Map<string, string>([
  ['MessageOutputLengthError', 'Output length exceeded'],
  ['ContextOverflowError', 'Context window overflow'],
  ['ProviderAuthError', 'Provider authentication failed'],
  ['StructuredOutputError', 'Structured output failed'],
]);

export function friendlyErrorName(name: string | null | undefined): string | null {
  const trimmed = name?.trim();
  if (!trimmed) return null;
  return FRIENDLY_ERROR_NAMES.get(trimmed) ?? trimmed;
}

const AUTH_INVALIDATED_RE =
  /\bunauthorized\b|\b(?:token refresh|request) failed:\s*401\b|invalid_grant|\bsign-in has expired\b|(?:authentication|access|refresh)?\s*token (?:has )?(?:expired|been revoked|been invalidated)|(?:api key|credentials?) (?:is |are )?missing|try signing in again/i;
const CLAUDE_CODE_LOGIN_REQUIRED_RE =
  /\bClaude Code is not logged in\b|\brun `?claude auth login`? in a terminal\b/i;

export function isProviderAuthFailure(
  error:
    | {
        name?: string | null;
        data?: { message?: string | null; statusCode?: number | null };
      }
    | undefined
) {
  if (!error) return false;
  if (error.data?.statusCode === 401) return true;
  const message = error.data?.message || '';
  return AUTH_INVALIDATED_RE.test(message) || CLAUDE_CODE_LOGIN_REQUIRED_RE.test(message);
}

const SAFEGUARD_ERROR_NAMES = new Set(['ContentFilterError', 'provider.content-filter']);
const SAFEGUARD_REFUSAL_RE =
  /\bsafeguards flagged\b|\banthropic\.com\/legal\/aup\b|\bviolat(?:es?|ing) our usage policy\b|^provider blocked the response\b/i;

/**
 * The provider's safety checks refused the request. Never send it again unchanged, even if the
 * refusal looks like a false positive: the same conversation gets the same answer.
 */
export function isSafeguardRefusal(
  error: { name?: string | null; data?: { message?: string | null } } | undefined
) {
  if (!error) return false;
  return (
    SAFEGUARD_ERROR_NAMES.has(error.name ?? '') ||
    SAFEGUARD_REFUSAL_RE.test(error.data?.message?.trim() ?? '')
  );
}

const TRANSIENT_CONNECTION_RE =
  /cannot connect to api:|\b(?:econnreset|econnrefused|enotfound|eai_again|etimedout)\b/i;

export function isTransientProviderConnectionError(
  error:
    | {
        name?: string | null;
        data?: {
          message?: string | null;
          statusCode?: number | null;
          isRetryable?: boolean | null;
          metadata?: Record<string, string> | null;
        };
      }
    | undefined
) {
  if (error?.name !== 'APIError' || error.data?.isRetryable !== true) return false;
  if (error.data.statusCode) return false;
  const metadata = Object.entries(error.data.metadata ?? {})
    .flat()
    .join(' ');
  return TRANSIENT_CONNECTION_RE.test(`${error.data.message || ''} ${metadata}`);
}

const MODEL_NOT_FOUND_RE = /\bnot\s+found\b|\bdoes not exist\b|\bunknown model\b/i;
const TERSE_ERROR_MESSAGE_RE = /^[a-z][a-z0-9 .,'-]{0,63}$/i;
const PROVIDER_API_ERROR_NAMES = new Set(['APIError', 'AI_APICallError']);
const KNOWN_NON_PROVIDER_ERROR_NAMES = new Set([
  'ContentFilterError',
  'ContextOverflowError',
  'MessageAbortedError',
  'MessageOutputLengthError',
  'ProviderAuthError',
  'StructuredOutputError',
  'UnknownError',
]);

export type ApiErrorMessageContext = {
  providerID?: string | null;
  modelID?: string | null;
};

function providerLabel(context: Pick<ApiErrorMessageContext, 'providerID'>) {
  const providerID = context.providerID?.trim();
  return providerID ? `${providerID} provider` : 'provider';
}

export function formatProviderErrorMessage(
  error:
    | {
        name?: string | null;
        data?: { message?: string | null; statusCode?: number | null };
      }
    | undefined,
  context: Pick<ApiErrorMessageContext, 'providerID'> = {}
): string | null {
  if (!error || isAbortedAssistantError(error)) return null;
  if (KNOWN_NON_PROVIDER_ERROR_NAMES.has(error.name ?? '')) return null;
  const message = error.data?.message?.trim();
  if (!message) {
    if (!PROVIDER_API_ERROR_NAMES.has(error.name ?? '')) return null;
    const statusCode = error.data?.statusCode;
    return `The ${providerLabel(context)} returned an error${statusCode ? ` (HTTP ${statusCode})` : ''}.`;
  }
  if (!TERSE_ERROR_MESSAGE_RE.test(message)) return null;
  if (MODEL_NOT_FOUND_RE.test(message) || error.data?.statusCode === 404) {
    return `The ${providerLabel(context)} returned "${message}". The model or API endpoint may be unavailable.`;
  }
  return `The ${providerLabel(context)} returned an error: ${message}`;
}

const MAX_ERROR_DETAILS_LENGTH = 2000;
const DIAGNOSTIC_RESPONSE_HEADERS = new Set([
  'cf-ray',
  'date',
  'request-id',
  'retry-after',
  'server',
  'x-request-id',
]);

function isSensitiveUrlParameter(key: string) {
  const normalized = key.toLowerCase().replaceAll(/[-_.]/g, '');
  return (
    normalized === 'key' ||
    normalized.endsWith('accesskey') ||
    normalized.endsWith('accesskeyid') ||
    normalized.endsWith('apikey') ||
    normalized.endsWith('authorization') ||
    normalized.endsWith('credential') ||
    normalized.endsWith('passwd') ||
    normalized.endsWith('password') ||
    normalized.endsWith('secret') ||
    normalized.endsWith('signature') ||
    normalized.endsWith('token')
  );
}

function sanitizeDiagnosticUrl(value: string) {
  try {
    const absolute = /^[a-z][a-z0-9+.-]*:/i.test(value);
    const url = new URL(value, 'https://diagnostic.invalid');
    if (url.username || url.password) {
      url.username = 'REDACTED';
      url.password = '';
    }
    url.hash = '';
    for (const key of new Set(url.searchParams.keys())) {
      if (isSensitiveUrlParameter(key)) url.searchParams.set(key, 'REDACTED');
    }
    return absolute ? url.toString() : `${url.pathname}${url.search}`;
  } catch {
    return '(invalid URL omitted)';
  }
}

export type ProviderErrorDetailRow = { label: string; value: string };

export function getProviderErrorDetailRows(
  error:
    | {
        name?: string | null;
        data?: {
          message?: string | null;
          statusCode?: number | null;
          responseBody?: string | null;
          responseHeaders?: { [key: string]: string } | null;
          url?: string | null;
          metadata?: { url?: string | null } | null;
        };
      }
    | undefined,
  context: ApiErrorMessageContext = {}
): ProviderErrorDetailRow[] {
  if (!error || isAbortedAssistantError(error)) return [];
  const providerID = context.providerID?.trim();
  const modelID = context.modelID?.trim();
  const name = error.name?.trim() || 'Error';
  const statusCode = error.data?.statusCode;
  const rows: ProviderErrorDetailRow[] = [];
  const subject = [providerID, modelID].filter(Boolean).join(' / ');
  if (subject) rows.push({ label: 'Provider / model', value: subject });
  rows.push({ label: 'Error', value: statusCode ? `${name} (HTTP ${statusCode})` : name });
  const url = error.data?.url?.trim() || error.data?.metadata?.url?.trim();
  if (url) rows.push({ label: 'Endpoint', value: sanitizeDiagnosticUrl(url) });
  const message = error.data?.message?.trim();
  if (message) rows.push({ label: 'Message', value: message });
  const responseBody = error.data?.responseBody?.trim();
  if (responseBody) {
    rows.push({
      label: 'Response',
      value: responseBody,
    });
  } else if (error.data?.responseBody != null) {
    rows.push({ label: 'Response', value: '(empty response body)' });
  }
  const responseHeaders = error.data?.responseHeaders;
  if (responseHeaders) {
    const headerLines = Object.entries(responseHeaders)
      .filter(
        ([key, value]) => DIAGNOSTIC_RESPONSE_HEADERS.has(key.toLowerCase()) && !!value.trim()
      )
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${key}: ${value}`);
    if (headerLines.length > 0) rows.push({ label: 'Headers', value: headerLines.join('\n') });
  }
  return rows;
}

export function formatProviderErrorDetails(
  error: Parameters<typeof getProviderErrorDetailRows>[0],
  context: ApiErrorMessageContext = {}
): string | null {
  return (
    getProviderErrorDetailRows(error, context)
      .map((row) =>
        row.label === 'Response' && row.value.length > MAX_ERROR_DETAILS_LENGTH
          ? `${row.value.slice(0, MAX_ERROR_DETAILS_LENGTH)}\n...`
          : row.value
      )
      .join('\n') || null
  );
}

function normalizeAbortText(value: string | null | undefined) {
  return value?.trim().toLowerCase() || '';
}

export function isAbortedAssistantError(
  error: { name?: string | null; data?: { message?: string | null } } | undefined
) {
  const name = normalizeAbortText(error?.name);
  const message = normalizeAbortText(error?.data?.message);
  return (
    name === 'aborted' ||
    name === 'aborterror' ||
    name === 'messageabortederror' ||
    message === 'aborted'
  );
}

export function isAbortedToolError(state: { status: string; error?: string }) {
  if (state.status !== 'error') return false;
  const error = normalizeAbortText(state.error);
  return error === 'aborted' || error === 'aborterror' || error.includes('aborted');
}

export function isPermissionRejectedToolError(state: { status: string; error?: string }) {
  if (state.status !== 'error') return false;
  const error = normalizeAbortText(state.error);
  return (
    error.includes('user rejected permission to use this specific tool call') ||
    error === 'the user declined this tool call'
  );
}

export function isQuestionSkippedToolError(state: { status: string; error?: string }) {
  if (state.status !== 'error') return false;
  return normalizeAbortText(state.error).includes('user dismissed this question');
}
