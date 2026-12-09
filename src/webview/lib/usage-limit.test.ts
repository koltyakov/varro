import { describe, expect, it } from 'vitest';
import {
  createUsageLimitProviderLimit,
  deriveUsageLimitNotice,
  getSafeUsageLimitAction,
  getExhaustedQuotaResetAt,
  getReportedQuotaResetAt,
  getUsageLimitPresentation,
  isUsageLimitNoticeVisibleForModel,
  parseUsageLimitNotice,
  shouldDisplayUsageLimitNotice,
} from './usage-limit';
import type { UsageLimitNotice } from './usage-limit';
import type { AssistantMessage, MessageEntry } from '../types';

function assistantEntry(
  id: string,
  error?: AssistantMessage['error'],
  info: Partial<AssistantMessage> = {}
): MessageEntry<AssistantMessage> {
  const message: AssistantMessage = {
    id,
    sessionID: 'session-1',
    role: 'assistant',
    time: { created: 1, completed: 2 },
    parentID: 'user-1',
    modelID: 'model-1',
    providerID: 'provider-1',
    mode: 'default',
    path: { cwd: '/repo', root: '/repo' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    ...info,
  };
  // A reply without an error has no `error` key at all, as OpenCode sends it.
  if (error !== undefined) message.error = error;
  return { info: message, parts: [] };
}

/** An assistant reply that has not finished (no `time.completed`), from a root-level workspace. */
function unfinishedReplyInfo(): Partial<AssistantMessage> {
  return { time: { created: 1 }, parentID: 'u-1', path: { cwd: '/', root: '/' } };
}

describe('usage limit helpers', () => {
  it('uses dated provider resets without guessing from a retry delay or time of day', () => {
    const reset = Date.parse('2026-12-09T23:50:00Z');
    expect(getReportedQuotaResetAt('Resets at 2026-12-09T23:50:00Z.')).toBe(reset);
    expect(
      getReportedQuotaResetAt(
        'resets 5:50pm (America/Chicago) Resets at 12/9/2026, 5:50:00 PM CST.'
      )
    ).toBe(reset);
    expect(getReportedQuotaResetAt('Resets at 5:50pm (America/Chicago)')).toBeNull();
    expect(getReportedQuotaResetAt('retry in 45s attempt #2')).toBeNull();
    expect(
      getReportedQuotaResetAt('(Asia/Shanghai) Resets at 12/9/2026, 5:50:00 PM CST.')
    ).toBeNull();
  });
  it('recognizes a five-hour subscription limit without an HTTP status in the message', () => {
    const notice = parseUsageLimitNotice(
      "You've hit your 5-hour limit · resets 5:50pm (America/Chicago)"
    );
    expect(notice).not.toBeNull();
    expect(getUsageLimitPresentation(notice!).kind).toBe('quota');
    expect(notice?.retryAt).toBeNull();
  });
  it('detects 429 usage-limit messages and infers message units', () => {
    const notice = parseUsageLimitNotice(
      '429 The usage limit has been reached [retrying in 3s attempt #3]'
    );

    expect(notice).toMatchObject({
      statusCode: 429,
      unit: 'messages',
      attempt: 3,
    });
    expect(notice?.retryAt).not.toBeNull();
  });

  it('derives a usage-limit notice from retry session status before message errors', () => {
    const notice = deriveUsageLimitNotice({
      sessionID: 'session-1',
      status: {
        type: 'retry',
        attempt: 2,
        message: '429 rate limit reached',
        next: 3,
      },
      messages: [],
    });

    expect(notice).toMatchObject({
      source: 'status',
      attempt: 2,
      unit: 'requests',
    });
    expect(notice?.retryAt).not.toBeNull();
  });

  it('preserves a structured retry action without replacing retry metadata', () => {
    const action = {
      reason: 'billing',
      provider: 'openai',
      title: 'Add credits to continue',
      message: 'Your OpenAI balance is empty.',
      label: 'Manage billing',
      link: 'https://platform.openai.com/settings/billing',
    };
    const notice = deriveUsageLimitNotice({
      sessionID: 'session-1',
      status: {
        type: 'retry',
        attempt: 4,
        message: '429 rate limit reached',
        action,
        next: 30,
      },
      messages: [],
    });

    expect(notice).toMatchObject({
      message: '429 rate limit reached',
      attempt: 4,
      action,
    });
    expect(notice?.retryAt).not.toBeNull();
    expect(notice && getUsageLimitPresentation(notice).title).toBe('Add credits to continue');
  });

  it('accepts only labeled HTTPS retry actions', () => {
    const action = {
      reason: 'billing',
      provider: 'openai',
      title: 'Add credits',
      message: 'Your balance is empty.',
      label: 'Manage billing',
    };

    expect(
      getSafeUsageLimitAction({
        ...action,
        link: 'https://platform.openai.com/settings/billing',
      })
    ).toEqual({
      label: 'Manage billing',
      link: 'https://platform.openai.com/settings/billing',
    });
    expect(getSafeUsageLimitAction({ ...action, link: 'http://example.com' })).toBeNull();
    expect(getSafeUsageLimitAction({ ...action, link: 'javascript:alert(1)' })).toBeNull();
    expect(
      getSafeUsageLimitAction({ ...action, label: ' ', link: 'https://example.com' })
    ).toBeNull();
  });

  it('drops stale retry-part notices once a newer assistant message resumes without an error', () => {
    const limited = assistantEntry(
      'assistant-1',
      { name: 'Usage limit reached', data: { message: '429 usage limit reached' } },
      { modelID: 'gpt-5.4', providerID: 'openai' }
    );
    limited.parts.push({
      id: 'retry-1',
      sessionID: 'session-1',
      messageID: 'assistant-1',
      type: 'retry',
      attempt: 1,
      error: { name: '429', data: { message: '429 usage limit reached' } },
      time: { created: 1 },
    });
    const resumed = assistantEntry('assistant-2', undefined, {
      time: { created: 3 },
      parentID: 'user-2',
      modelID: 'gpt-5.4',
      providerID: 'openai',
    });

    expect(
      deriveUsageLimitNotice({
        sessionID: 'session-1',
        status: { type: 'idle' },
        messages: [limited, resumed],
      })
    ).toBeNull();
  });

  // -- parseUsageLimitNotice edge cases --

  it('returns null for null, undefined, and empty string input', () => {
    expect(parseUsageLimitNotice(null)).toBeNull();
    expect(parseUsageLimitNotice(undefined)).toBeNull();
    expect(parseUsageLimitNotice('')).toBeNull();
    expect(parseUsageLimitNotice('   ')).toBeNull();
  });

  it('returns null for a message that does not match any limit pattern', () => {
    expect(parseUsageLimitNotice('everything is fine')).toBeNull();
    expect(parseUsageLimitNotice('server error 500')).toBeNull();
  });

  it.each([
    ['"usage exceeded" (FreeUsageLimitError)', 'Free usage exceeded, subscribe to Go', 'messages'],
    ['"exhausted" for messages', 'messages exhausted', 'messages'],
    ['"exhausted" for a quota', 'quota exhausted', 'credits'],
    ['"too many requests"', 'too many requests, slow down', 'requests'],
    [
      '"rate increased too quickly" (Anthropic API)',
      'rate increased too quickly, please slow down',
      'requests',
    ],
    ['"rate limit"', 'rate limit exceeded', 'requests'],
    ['a 429 with "token"', '429 token limit exceeded', 'tokens'],
    ['a 429 with "credit"', '429 credit exhausted', 'credits'],
    ['a 429 with "quota"', '429 quota exceeded', 'credits'],
    ['a 429 without a unit hint', '429 slow down', 'unknown'],
  ] as const)('detects %s as a 429 and infers its unit', (_label, message, unit) => {
    expect(parseUsageLimitNotice(message)).toMatchObject({ statusCode: 429, unit });
  });

  it('does not false-positive on "exhausted" as substring', () => {
    expect(parseUsageLimitNotice('I am exhaustedly typing')).toBeNull();
  });

  it.each([
    ['429 retry in 500ms', 500],
    ['429 retry in 2m', 2 * 60_000],
    ['429 retry in 1h', 3_600_000],
    ['429 Rate limit reached. Please try again in 20s.', 20_000],
    ['429 retry after 30 seconds', 30_000],
    ['429 try again in 2 minutes', 2 * 60_000],
    ['429 retrying after 500 milliseconds', 500],
    ['too many requests, try again in 1 hour', 3_600_000],
  ])('extracts retryAt from "%s"', (message, delayMs) => {
    const before = Date.now();
    const notice = parseUsageLimitNotice(message);
    expect(notice?.retryAt).toBeGreaterThanOrEqual(before + delayMs);
  });

  it('returns retryAt null when retry amount is non-finite', () => {
    // No retry pattern at all → null
    const notice = parseUsageLimitNotice('429 please wait');
    expect(notice?.retryAt).toBeNull();
  });

  it('uses explicit retryAt and attempt from options', () => {
    const notice = parseUsageLimitNotice('429 retry in 5s attempt #1', {
      retryAt: 1_700_000_000_000,
      attempt: 99,
    });
    // retryAt > 1_000_000_000_000 → treated as ms timestamp, rounded
    expect(notice?.retryAt).toBe(1_700_000_000_000);
    expect(notice?.attempt).toBe(99);
  });

  // -- normalizeRetryAt via options.retryAt --

  it.each([
    ['a ms timestamp (> 1_000_000_000_000)', 1_700_000_000_001.7, 1_700_000_000_002],
    ['a second timestamp (> 1_000_000_000)', 1_700_000_000, 1_700_000_000_000],
  ])('normalizes retryAt given as %s', (_label, retryAt, expected) => {
    expect(parseUsageLimitNotice('429 error', { retryAt })?.retryAt).toBe(expected);
  });

  it.each([
    ['a ms offset (> 10_000)', 30_000, 30_000],
    ['a second offset (<= 10_000)', 5, 5_000],
  ])('normalizes retryAt given as %s from now', (_label, retryAt, offsetMs) => {
    const before = Date.now();
    const notice = parseUsageLimitNotice('429 error', { retryAt });
    expect(notice?.retryAt).toBeGreaterThanOrEqual(before + offsetMs);
  });

  it.each([NaN, undefined])('normalizes retryAt %s to null without a retry hint', (retryAt) => {
    expect(parseUsageLimitNotice('429 error', { retryAt })?.retryAt).toBeNull();
  });

  // -- deriveUsageLimitNotice edge cases --

  it.each(['MessageAbortedError', 'AbortError', 'aborted'])(
    'does not restore retry-part limits after %s',
    (name) => {
      const entry = assistantEntry('latest', { name, data: { message: 'Aborted' } });
      entry.parts.push({
        id: 'retry-1',
        sessionID: 'session-1',
        messageID: 'latest',
        type: 'retry',
        attempt: 1,
        error: { name: 'APIError', data: { message: 'The usage limit has been reached' } },
        time: { created: 1 },
      });

      expect(
        deriveUsageLimitNotice({
          sessionID: 'session-1',
          status: { type: 'idle' },
          messages: [entry],
        })
      ).toBeNull();
    }
  );

  it('does not classify an aborted error using its retained limit message', () => {
    expect(
      deriveUsageLimitNotice({
        sessionID: 'session-1',
        status: { type: 'idle' },
        messages: [
          assistantEntry('latest', {
            name: 'MessageAbortedError',
            data: { message: 'The usage limit has been reached' },
          }),
        ],
      })
    ).toBeNull();
  });

  it.each(['Aborted', 'Proxy connection closed'])(
    'does not restore an older assistant limit after a newer error: %s',
    (message) => {
      expect(
        deriveUsageLimitNotice({
          sessionID: 'session-1',
          status: { type: 'idle' },
          messages: [
            assistantEntry('older', {
              name: 'APIError',
              data: { message: 'The usage limit has been reached' },
            }),
            assistantEntry('latest', { name: 'UnknownError', data: { message } }),
          ],
        })
      ).toBeNull();
    }
  );

  it('does not replace a terminal proxy error with an earlier retry-part limit', () => {
    const entry = assistantEntry('latest', {
      name: 'APIError',
      data: { message: 'Proxy connection closed', statusCode: 502 },
    });
    entry.parts.push({
      id: 'retry-1',
      sessionID: 'session-1',
      messageID: 'latest',
      type: 'retry',
      attempt: 1,
      error: { name: 'APIError', data: { message: '429 usage limit reached' } },
      time: { created: 1 },
    });

    expect(
      deriveUsageLimitNotice({
        sessionID: 'session-1',
        status: { type: 'idle' },
        messages: [entry],
      })
    ).toBeNull();
  });

  it.each([undefined, 'queue', 'steer'] as const)(
    'only keeps an older limit behind a user message when pendingDelivery=%s',
    (pendingDelivery) => {
      const notice = deriveUsageLimitNotice({
        sessionID: 'session-1',
        status: { type: 'idle' },
        messages: [
          assistantEntry('older', {
            name: 'APIError',
            data: { message: 'The usage limit has been reached' },
          }),
          {
            info: {
              id: 'user-2',
              sessionID: 'session-1',
              role: 'user',
              time: { created: 3 },
              agent: 'build',
              model: { providerID: 'provider-1', modelID: 'model-1' },
              pendingDelivery,
            },
            parts: [],
          },
        ],
      });

      if (pendingDelivery) {
        expect(notice?.message).toBe('The usage limit has been reached');
      } else {
        expect(notice).toBeNull();
      }
    }
  );

  it('returns null when sessionID is null', () => {
    const notice = deriveUsageLimitNotice({
      sessionID: null,
      status: null,
      messages: [],
    });
    expect(notice).toBeNull();
  });

  it('returns null when status is not retry and no matching messages', () => {
    const notice = deriveUsageLimitNotice({
      sessionID: 'session-1',
      status: { type: 'idle' },
      messages: [],
    });
    expect(notice).toBeNull();
  });

  it('returns notice from assistant message error.data.message matching 429', () => {
    const notice = deriveUsageLimitNotice({
      sessionID: 'session-1',
      status: { type: 'idle' },
      messages: [
        assistantEntry(
          'a-1',
          { name: 'Error', data: { message: '429 token limit' } },
          unfinishedReplyInfo()
        ),
      ],
    });
    expect(notice).toMatchObject({
      source: 'message',
      providerID: 'provider-1',
      modelID: 'model-1',
      unit: 'tokens',
    });
  });

  it('returns notice from retry part with error.data.message matching 429', () => {
    const entry = assistantEntry(
      'a-1',
      { name: 'some error', data: {} },
      { ...unfinishedReplyInfo(), modelID: 'model-x', providerID: 'provider-x' }
    );
    entry.parts.push({
      id: 'r-1',
      sessionID: 'session-1',
      messageID: 'a-1',
      type: 'retry',
      attempt: 3,
      error: { name: '429', data: { message: '429 rate limit' } },
      time: { created: 1 },
    });
    const notice = deriveUsageLimitNotice({
      sessionID: 'session-1',
      status: { type: 'idle' },
      messages: [entry],
    });
    expect(notice).toMatchObject({
      source: 'retry-part',
      providerID: 'provider-x',
      modelID: 'model-x',
      unit: 'requests',
      attempt: 3,
    });
  });

  it('skips messages from a different sessionID', () => {
    const notice = deriveUsageLimitNotice({
      sessionID: 'session-1',
      status: { type: 'idle' },
      messages: [
        assistantEntry(
          'a-1',
          { name: '429', data: { message: '429 usage limit' } },
          { ...unfinishedReplyInfo(), sessionID: 'other-session' }
        ),
      ],
    });
    expect(notice).toBeNull();
  });

  // -- createUsageLimitProviderLimit edge cases --

  it('returns null for null/undefined input to createUsageLimitProviderLimit', () => {
    expect(createUsageLimitProviderLimit(null)).toBeNull();
    expect(createUsageLimitProviderLimit(undefined)).toBeNull();
  });

  it.each([
    ['unknown', '429 slow down', 'limit', 'Limit'],
    ['tokens', '429 token limit', 'tokens', 'Tokens'],
    ['credits', '429 credits exhausted', 'credits', 'Credits'],
    ['requests', '429 rate limit', 'requests', 'Requests'],
  ] as const)('uses a %s window with its id and label', (unit, message, id, label) => {
    const limit = createUsageLimitProviderLimit({
      source: 'message',
      statusCode: 429,
      message,
      unit,
      retryAt: null,
      attempt: null,
    });
    if (limit?.status !== 'available') throw new Error('Expected an available provider limit');
    expect(limit.windows[0]).toMatchObject({ id, label, unit });
  });

  it('uses "usage-limit" as default providerID when notice has no providerID', () => {
    const limit = createUsageLimitProviderLimit({
      source: 'message',
      statusCode: 429,
      message: '429 error',
      unit: 'messages',
      retryAt: null,
      attempt: null,
    });
    expect(limit?.providerID).toBe('usage-limit');
  });

  // -- JSON structured error body detection --

  it('detects Anthropic structured error: { type: "error", error: { type: "too_many_requests" } }', () => {
    const body = JSON.stringify({
      type: 'error',
      error: { type: 'too_many_requests', message: 'Too many requests, please slow down' },
    });
    const notice = parseUsageLimitNotice(body);
    expect(notice).not.toBeNull();
    expect(notice?.statusCode).toBe(429);
    expect(notice?.message).toBe('Too many requests, please slow down');
    expect(notice?.unit).toBe('requests');
  });

  it('detects structured error with rate_limit code', () => {
    const body = JSON.stringify({
      type: 'error',
      error: {
        code: 'account_rate_limit_exceeded',
        message: 'Rate limit exceeded for this account',
      },
    });
    const notice = parseUsageLimitNotice(body);
    expect(notice).not.toBeNull();
    expect(notice?.message).toBe('Rate limit exceeded for this account');
    expect(notice?.unit).toBe('requests');
  });

  it('detects structured error with exhausted code', () => {
    const body = JSON.stringify({
      code: 'resources_exhausted',
      message: 'All resources exhausted',
    });
    const notice = parseUsageLimitNotice(body);
    expect(notice).not.toBeNull();
    expect(notice?.unit).toBe('unknown');
  });

  it('detects structured error with unavailable code', () => {
    const body = JSON.stringify({
      code: 'model_unavailable',
      message: 'Model is temporarily unavailable',
    });
    const notice = parseUsageLimitNotice(body);
    expect(notice).not.toBeNull();
  });

  it('returns null for JSON that does not match any structured error pattern', () => {
    const body = JSON.stringify({ type: 'error', error: { type: 'invalid_request' } });
    expect(parseUsageLimitNotice(body)).toBeNull();
  });

  it('returns null for JSON arrays and primitives', () => {
    expect(parseUsageLimitNotice('[1,2,3]')).toBeNull();
    expect(parseUsageLimitNotice('"just a string"')).toBeNull();
  });

  it('uses error.message for display and falls back to json.message', () => {
    const withErrorMsg = JSON.stringify({
      type: 'error',
      error: { type: 'too_many_requests', message: 'Slow down' },
    });
    expect(parseUsageLimitNotice(withErrorMsg)?.message).toBe('Slow down');

    const withTopMsg = JSON.stringify({
      type: 'error',
      message: 'Top-level message',
      error: { type: 'too_many_requests' },
    });
    expect(parseUsageLimitNotice(withTopMsg)?.message).toBe('Top-level message');
  });

  it('falls back to "Rate limited" when no message field exists', () => {
    const body = JSON.stringify({ code: 'resources_exhausted' });
    expect(parseUsageLimitNotice(body)?.message).toBe('Rate limited');
  });

  it('identifies an unavailable structured error as a service issue', () => {
    const notice = parseUsageLimitNotice(JSON.stringify({ code: 'service_unavailable' }));
    expect(notice?.message).toBe('Service temporarily unavailable');
    expect(notice && getUsageLimitPresentation(notice).title).toBe(
      'Service temporarily unavailable'
    );
  });

  it('detects "overloaded" text pattern', () => {
    const notice = parseUsageLimitNotice('Server is overloaded, please retry');
    expect(notice).not.toBeNull();
    expect(notice?.statusCode).toBe(429);
  });

  it('detects plain service-unavailable text', () => {
    expect(parseUsageLimitNotice('Service temporarily unavailable')).not.toBeNull();
  });

  it('presents explicit quota exhaustion as a reached usage limit', () => {
    expect(getUsageLimitPresentation({ message: 'messages exhausted', unit: 'messages' })).toEqual({
      kind: 'quota',
      title: 'Usage limit reached',
      summary: 'messages exhausted',
    });
  });

  it('presents rate limiting as transient request throttling', () => {
    expect(
      getUsageLimitPresentation({ message: '429 rate limit exceeded', unit: 'requests' })
    ).toEqual({
      kind: 'throttled',
      title: 'Request throttled',
      summary: 'request throttled',
    });
  });

  it('presents provider overload as a temporary service issue', () => {
    expect(
      getUsageLimitPresentation({
        message: 'The engine is currently overloaded, please try again later',
        unit: 'unknown',
      })
    ).toEqual({
      kind: 'overloaded',
      title: 'Service temporarily unavailable',
      summary: 'service disruption',
    });
  });

  it("counts a stopped reply's relative retry hint from when it failed", () => {
    const entry = assistantEntry('assistant-1', {
      name: 'APIError',
      data: { message: '429 usage limit reached, retry in 45s' },
    });
    entry.info.time = { created: 1_000, completed: 2_000 };
    const notice = deriveUsageLimitNotice({
      sessionID: 'session-1',
      status: { type: 'idle' },
      messages: [entry],
    });
    expect(notice?.retryAt).toBe(2_000 + 45_000);
  });

  it('reads the latest future reset among exhausted quota windows', () => {
    const now = 1_000_000;
    const window = (remaining: number, resetAt: number | null) => ({
      id: `w-${remaining}-${resetAt}`,
      label: 'Window',
      unit: 'messages' as const,
      remaining,
      limit: 10,
      resetAt,
    });
    expect(
      getExhaustedQuotaResetAt(
        [
          window(0, now + 60_000),
          window(0, now + 3_600_000),
          window(4, now + 7_200_000),
          window(0, now - 1),
        ],
        now
      )
    ).toBe(now + 3_600_000);
    expect(getExhaustedQuotaResetAt([window(0, now + 60_000), window(0, null)], now)).toBeNull();
    expect(getExhaustedQuotaResetAt([], now)).toBeNull();
  });

  it('suppresses temporary service failures for the first three retries', () => {
    for (const attempt of [1, 2, 3]) {
      expect(
        shouldDisplayUsageLimitNotice({
          message: 'Our servers are currently overloaded. Please try again later.',
          attempt,
        })
      ).toBe(false);
    }

    expect(
      shouldDisplayUsageLimitNotice({
        message: 'Our servers are currently overloaded. Please try again later.',
        attempt: 4,
      })
    ).toBe(true);
  });

  it('does not suppress quota failures or service failures without a retry attempt', () => {
    expect(shouldDisplayUsageLimitNotice({ message: '429 usage limit reached', attempt: 1 })).toBe(
      true
    );
    expect(
      shouldDisplayUsageLimitNotice({ message: 'Service temporarily unavailable', attempt: null })
    ).toBe(true);
  });

  // -- createUsageLimitProviderLimit --

  it('creates a synthetic exhausted provider limit for usage-limit banners', () => {
    const limit = createUsageLimitProviderLimit({
      source: 'message',
      statusCode: 429,
      message: 'Usage limit reached',
      unit: 'messages',
      retryAt: 123_000,
      attempt: 1,
      providerID: 'github-copilot',
      modelID: 'gpt-5.4',
    });

    expect(limit).toEqual({
      providerID: 'github-copilot',
      modelID: 'gpt-5.4',
      status: 'available',
      source: 'provider',
      checkedAt: expect.any(Number),
      note: 'Usage limit reached',
      windows: [
        {
          id: 'messages',
          label: 'Messages',
          unit: 'messages',
          remaining: 0,
          limit: null,
          resetAt: 123_000,
        },
      ],
    });
  });
});

function buildUsageLimitNotice(overrides: Partial<UsageLimitNotice> = {}): UsageLimitNotice {
  return {
    source: 'message',
    statusCode: 429,
    message: 'Usage limit reached',
    unit: 'requests',
    retryAt: null,
    attempt: null,
    ...overrides,
  };
}

describe('isUsageLimitNoticeVisibleForModel', () => {
  const currentModel = { providerID: 'anthropic', modelID: 'claude-opus-5' };

  it('hides when there is no notice', () => {
    expect(isUsageLimitNoticeVisibleForModel(null, currentModel, false)).toBe(false);
    expect(isUsageLimitNoticeVisibleForModel(undefined, currentModel, false)).toBe(false);
  });

  it('shows an unattributed notice regardless of the selected model', () => {
    expect(isUsageLimitNoticeVisibleForModel(buildUsageLimitNotice(), currentModel, false)).toBe(
      true
    );
  });

  it('shows a notice raised for the selected provider and model', () => {
    const limit = buildUsageLimitNotice({ providerID: 'anthropic', modelID: 'claude-opus-5' });
    expect(isUsageLimitNoticeVisibleForModel(limit, currentModel, false)).toBe(true);
  });

  it('hides a notice once the user switches provider', () => {
    const limit = buildUsageLimitNotice({ providerID: 'openai' });
    expect(isUsageLimitNoticeVisibleForModel(limit, currentModel, false)).toBe(false);
  });

  it('hides a notice once the user switches model within the same provider', () => {
    const limit = buildUsageLimitNotice({ providerID: 'anthropic', modelID: 'claude-haiku-4-5' });
    expect(isUsageLimitNoticeVisibleForModel(limit, currentModel, false)).toBe(false);
  });

  it('matches on model alone when the notice carries no provider', () => {
    expect(
      isUsageLimitNoticeVisibleForModel(
        buildUsageLimitNotice({ modelID: 'claude-opus-5' }),
        currentModel,
        false
      )
    ).toBe(true);
    expect(
      isUsageLimitNoticeVisibleForModel(
        buildUsageLimitNotice({ modelID: 'gpt-5' }),
        currentModel,
        false
      )
    ).toBe(false);
  });

  it('keeps a status notice visible while an assistant turn is still on screen', () => {
    const limit = buildUsageLimitNotice({
      source: 'status',
      providerID: 'openai',
      modelID: 'gpt-5',
    });
    expect(isUsageLimitNoticeVisibleForModel(limit, currentModel, true)).toBe(true);
  });

  it('hides a mismatched status notice once no assistant turn remains', () => {
    const limit = buildUsageLimitNotice({
      source: 'status',
      providerID: 'openai',
      modelID: 'gpt-5',
    });
    expect(isUsageLimitNoticeVisibleForModel(limit, currentModel, false)).toBe(false);
  });

  it('does not extend the assistant-context exemption to message notices', () => {
    const limit = buildUsageLimitNotice({ source: 'message', providerID: 'openai' });
    expect(isUsageLimitNoticeVisibleForModel(limit, currentModel, true)).toBe(false);
  });

  it('hides an attributed notice when no model is selected', () => {
    const limit = buildUsageLimitNotice({ providerID: 'anthropic' });
    expect(isUsageLimitNoticeVisibleForModel(limit, {}, false)).toBe(false);
  });
});
