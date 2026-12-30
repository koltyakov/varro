import { describe, expect, it } from 'vitest';
import { describeSlowRequests, listSlowRequests } from './slow-requests';

const request = (path: string, method = 'GET') => ({ method, path, startedAt: 0 });

describe('slow request descriptions', () => {
  it.each([
    [['/session/status'], 'session status'],
    [['/session/ses_1/prompt_async'], 'your message'],
    [['/session/ses_1/message'], 'messages'],
    [['/config/providers'], 'models'],
    [['/session/status', '/command'], 'session status and commands'],
    [['/command', '/command'], 'commands'],
    [['/session/status', '/command', '/agent', '/mcp'], 'session status, commands and 2 more'],
    [['/something/new'], 'other data'],
    [['/something/new', '/command'], 'commands and other data'],
  ])('describes %j as %s', (paths, expected) => {
    expect(describeSlowRequests(paths.map((path) => request(path)))).toBe(expected);
  });

  it('lists each exact request once', () => {
    expect(
      listSlowRequests([request('/command'), request('/command'), request('/mcp/a', 'POST')])
    ).toBe('GET /command\nPOST /mcp/a');
  });
});
