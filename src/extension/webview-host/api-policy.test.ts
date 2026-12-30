import { describe, expect, it } from 'vitest';
import { isAllowedApiRequest } from './api-policy';
describe('API route policy', () => {
  it('allows continuation only for scoped wildcard searches and older checks only for discovery', () => {
    const search = '/session?limit=30&roots=true&search=*&directory=%2Frepo';
    const options = '/varro/session-history-scope?directory=%2Frepo&options=true';
    expect(isAllowedApiRequest('GET', `${search}&continuation=7`)).toBe(true);
    expect(isAllowedApiRequest('GET', `${options}&older=true`)).toBe(true);
    for (const path of [
      `${search}&cursor=token`,
      `${search}&continuation=0`,
      `${search}&continuation=1&continuation=2`,
      `${search.replace('*', 'hello')}&continuation=1`,
      '/session?limit=30&roots=true&search=*&continuation=1',
      `${options}&older=true&older=true`,
      `${options}&older=false`,
      '/varro/session-history-scope?directory=%2Frepo&older=true',
    ])
      expect(isAllowedApiRequest('GET', path)).toBe(false);
    expect(isAllowedApiRequest('POST', `${options}&older=true`)).toBe(false);
  });
  it('accepts known API routes used by the webview client', () => {
    expect(isAllowedApiRequest('POST', '/varro/prompt-completion/test')).toBe(true);
    expect(isAllowedApiRequest('POST', '/varro/dictation-polish?directory=%2Frepo')).toBe(true);
    expect(isAllowedApiRequest('GET', '/varro/dictation-polish')).toBe(false);
    expect(isAllowedApiRequest('POST', '/varro/shell-title?directory=%2Frepo')).toBe(true);
    expect(isAllowedApiRequest('GET', '/varro/shell-title')).toBe(false);
    expect(isAllowedApiRequest('POST', '/varro/dictation-polish?model=other')).toBe(false);
    expect(isAllowedApiRequest('POST', '/varro/session/s/followups')).toBe(true);
    expect(isAllowedApiRequest('POST', '/varro/session/s/followups/dismiss')).toBe(true);
    expect(
      isAllowedApiRequest('POST', '/varro/session/s/followups/session?directory=%2Frepo')
    ).toBe(true);
    expect(isAllowedApiRequest('GET', '/varro/session/s/followups/session')).toBe(false);
    expect(isAllowedApiRequest('POST', '/varro/session/s/followups/session?model=other')).toBe(
      false
    );
    expect(isAllowedApiRequest('GET', '/varro/session/s/followups/dismiss')).toBe(false);
    expect(isAllowedApiRequest('POST', '/varro/session/s/followups?directory=%2Frepo')).toBe(true);
    expect(isAllowedApiRequest('GET', '/varro/session/s/followups')).toBe(false);
    expect(isAllowedApiRequest('POST', '/varro/session/s/followups?model=other')).toBe(false);
    expect(isAllowedApiRequest('GET', '/varro/prompt-completion/test')).toBe(false);
    expect(isAllowedApiRequest('POST', '/varro/prompt-completion/test?model=other')).toBe(false);
    expect(isAllowedApiRequest('GET', '/command')).toBe(true);
    expect(isAllowedApiRequest('GET', '/skill')).toBe(true);
    expect(isAllowedApiRequest('GET', '/skill?directory=%2Frepo')).toBe(false);
    expect(isAllowedApiRequest('POST', '/skill')).toBe(false);
    expect(isAllowedApiRequest('GET', '/session')).toBe(true);
    expect(isAllowedApiRequest('GET', '/session?limit=100')).toBe(true);
    expect(isAllowedApiRequest('GET', '/session?limit=30&search=dark+mode&roots=true')).toBe(true);
    expect(isAllowedApiRequest('GET', '/session?limit=100&roots=true&archivedOnly=true')).toBe(
      true
    );
    expect(isAllowedApiRequest('POST', '/session?directory=%2Frepo-a')).toBe(true);
    expect(isAllowedApiRequest('POST', '/session/abc/init')).toBe(true);
    expect(isAllowedApiRequest('POST', '/session/abc/prompt_async')).toBe(true);
    expect(isAllowedApiRequest('POST', '/session/abc/resume-steering')).toBe(true);
    expect(isAllowedApiRequest('POST', '/session/abc/side-question')).toBe(true);
    expect(isAllowedApiRequest('POST', '/session/abc/side-question?directory=%2Frepo')).toBe(true);
    expect(isAllowedApiRequest('GET', '/session/abc/side-question')).toBe(false);
    expect(isAllowedApiRequest('POST', '/session/abc/side-question?model=other')).toBe(false);
    expect(isAllowedApiRequest('POST', '/api/session/abc/generate')).toBe(false);
    expect(isAllowedApiRequest('POST', '/session/abc/resume-steering?directory=%2Frepo-a')).toBe(
      true
    );
    expect(isAllowedApiRequest('GET', '/session/abc/resume-steering')).toBe(false);
    expect(isAllowedApiRequest('POST', '/session/abc/prompt_async?directory=%2Frepo-a')).toBe(true);
    expect(isAllowedApiRequest('POST', '/session/abc/command')).toBe(true);
    expect(isAllowedApiRequest('POST', '/session/abc/fork')).toBe(true);
    expect(isAllowedApiRequest('POST', '/session/abc/share')).toBe(true);
    expect(isAllowedApiRequest('DELETE', '/session/abc/share')).toBe(true);
    expect(isAllowedApiRequest('DELETE', '/session/abc/share?directory=%2Frepo-a')).toBe(true);
    expect(isAllowedApiRequest('GET', '/session/abc/diff?messageID=msg-1')).toBe(true);
    expect(isAllowedApiRequest('GET', '/session/abc/message')).toBe(true);
    expect(isAllowedApiRequest('GET', '/session/abc/message?limit=200')).toBe(true);
    expect(isAllowedApiRequest('GET', '/session/abc/message?limit=200&before=cursor-2')).toBe(true);
    expect(isAllowedApiRequest('DELETE', '/session/abc/message/message-1')).toBe(true);
    expect(isAllowedApiRequest('GET', '/session/abc/todo')).toBe(true);
    expect(isAllowedApiRequest('POST', '/session/abc/unrevert')).toBe(true);
    expect(isAllowedApiRequest('POST', '/session/abc/revert-commit')).toBe(true);
    expect(isAllowedApiRequest('GET', '/session/abc/revert-commit')).toBe(false);
    expect(isAllowedApiRequest('POST', '/question/request-1/reply')).toBe(true);
    expect(isAllowedApiRequest('GET', '/permission')).toBe(true);
    expect(isAllowedApiRequest('POST', '/permission/request-1/reply')).toBe(true);
    expect(isAllowedApiRequest('GET', '/varro/provider-limit?providerID=openai')).toBe(true);
    expect(isAllowedApiRequest('GET', '/varro/workspace-file?path=package.json')).toBe(true);
    expect(isAllowedApiRequest('GET', '/varro/workspace-path/resolve?path=package.json')).toBe(
      true
    );
    expect(isAllowedApiRequest('GET', '/varro/workspace-file/pick')).toBe(true);
    expect(isAllowedApiRequest('GET', '/varro/opencode-config')).toBe(true);
    expect(isAllowedApiRequest('POST', '/varro/mcp-config')).toBe(true);
    expect(isAllowedApiRequest('POST', '/varro/mcp-config/open')).toBe(true);
    expect(isAllowedApiRequest('DELETE', '/varro/mcp-config')).toBe(true);
    expect(isAllowedApiRequest('DELETE', '/varro/mcp-config/open')).toBe(false);
    expect(isAllowedApiRequest('DELETE', '/varro/skill')).toBe(true);
    expect(isAllowedApiRequest('POST', '/varro/skill')).toBe(false);
    expect(isAllowedApiRequest('DELETE', '/varro/skill?path=/etc')).toBe(false);
    expect(isAllowedApiRequest('GET', '/varro/mcp-config')).toBe(false);
    expect(isAllowedApiRequest('GET', '/varro/mcp-config/open')).toBe(false);
    expect(isAllowedApiRequest('POST', '/varro/mcp-config?path=/etc/other.json')).toBe(false);
    expect(isAllowedApiRequest('POST', '/varro/opencode-config/model-routing')).toBe(true);
    expect(isAllowedApiRequest('GET', '/varro/opencode-config/permissions')).toBe(true);
    expect(isAllowedApiRequest('POST', '/varro/opencode-config/permissions')).toBe(true);
    expect(isAllowedApiRequest('GET', '/varro/permission/session-rules?sessionId=session-1')).toBe(
      true
    );
    expect(isAllowedApiRequest('POST', '/varro/permission/session-rules')).toBe(true);
    expect(isAllowedApiRequest('GET', '/varro/permission/server-memory?sessionId=session-1')).toBe(
      true
    );
    expect(isAllowedApiRequest('GET', '/varro/permission/server-memory')).toBe(true);
    expect(isAllowedApiRequest('DELETE', '/varro/permission/server-memory')).toBe(true);
    expect(isAllowedApiRequest('PATCH', '/varro/permission/server-memory')).toBe(true);
    expect(isAllowedApiRequest('PATCH', '/api/permission/saved/saved-1')).toBe(false);
    expect(isAllowedApiRequest('POST', '/varro/permission/server-memory')).toBe(false);
    expect(isAllowedApiRequest('POST', '/varro/permission/judge')).toBe(true);
    expect(isAllowedApiRequest('POST', '/varro/permission/global-allow?directory=%2Frepo-a')).toBe(
      true
    );
    expect(isAllowedApiRequest('GET', '/varro/opencode-config/global-permissions')).toBe(true);
    expect(isAllowedApiRequest('POST', '/varro/opencode-config/global-permissions')).toBe(true);
    expect(isAllowedApiRequest('DELETE', '/varro/opencode-config/global-permissions')).toBe(false);
    expect(isAllowedApiRequest('POST', '/varro/permission/project-allow?directory=%2Frepo-a')).toBe(
      true
    );
    expect(isAllowedApiRequest('POST', '/varro/permission/session-allow?directory=%2Frepo-a')).toBe(
      true
    );
    expect(
      isAllowedApiRequest(
        'GET',
        '/varro/permission/judge/model?providerID=openai&modelID=gpt-5.6&variant=low'
      )
    ).toBe(true);
    expect(isAllowedApiRequest('DELETE', '/varro/session/session-1/worktree')).toBe(true);
    expect(
      isAllowedApiRequest('DELETE', '/varro/session/session-1/worktree?directory=%2Frepo')
    ).toBe(true);
    expect(isAllowedApiRequest('GET', '/varro/session/session-1/worktree')).toBe(false);
    expect(isAllowedApiRequest('POST', '/varro/session/session-1/terminal')).toBe(true);
    expect(isAllowedApiRequest('POST', '/varro/session/session-1/terminal?directory=%2Frepo')).toBe(
      true
    );
    expect(isAllowedApiRequest('GET', '/varro/session/session-1/terminal')).toBe(false);
    expect(isAllowedApiRequest('POST', '/varro/session/session-1/files?directory=%2Frepo')).toBe(
      true
    );
    expect(isAllowedApiRequest('GET', '/varro/session/session-1/files')).toBe(false);
    expect(isAllowedApiRequest('POST', '/varro/session/session-1/changes?directory=%2Frepo')).toBe(
      true
    );
    expect(isAllowedApiRequest('GET', '/varro/session/session-1/changes')).toBe(false);
    expect(isAllowedApiRequest('GET', '/varro/session/session-1/diff-summary')).toBe(true);
    expect(isAllowedApiRequest('GET', '/varro/session/session-1/followup-usage')).toBe(true);
    expect(isAllowedApiRequest('GET', '/varro/session/session-1/step-files')).toBe(true);
    expect(
      isAllowedApiRequest('GET', '/varro/session/session-1/followup-usage?directory=%2Frepo')
    ).toBe(true);
    expect(isAllowedApiRequest('POST', '/varro/session/session-1/pin')).toBe(true);
    expect(isAllowedApiRequest('POST', '/varro/session/session-1/todo')).toBe(true);
    expect(isAllowedApiRequest('GET', '/varro/session/session-1/todo')).toBe(false);
    expect(isAllowedApiRequest('POST', '/varro/session/session-1/rename-if-untitled')).toBe(true);
    expect(isAllowedApiRequest('POST', '/varro/session/session-1/reorder-pin')).toBe(true);
    expect(isAllowedApiRequest('POST', '/varro/session-transfer/hide')).toBe(true);
    expect(isAllowedApiRequest('POST', '/varro/session-transfer/hide?directory=%2Frepo')).toBe(
      true
    );
    expect(isAllowedApiRequest('DELETE', '/varro/session-transfer/hide')).toBe(false);
    expect(isAllowedApiRequest('GET', '/varro/session-transfer/hide')).toBe(false);
    expect(isAllowedApiRequest('POST', '/varro/session-transfer/hide?unexpected=true')).toBe(false);
    expect(isAllowedApiRequest('DELETE', '/varro/session/session-1/delete')).toBe(true);
    expect(isAllowedApiRequest('GET', '/varro/session-trash')).toBe(true);
    expect(isAllowedApiRequest('POST', '/varro/session-trash/session-1/restore')).toBe(true);
    expect(isAllowedApiRequest('DELETE', '/varro/session-trash/session-1/delete')).toBe(true);
    expect(isAllowedApiRequest('DELETE', '/varro/session-trash')).toBe(true);
    expect(isAllowedApiRequest('POST', '/varro/plan/open')).toBe(true);
    expect(isAllowedApiRequest('GET', '/mcp')).toBe(true);
    expect(isAllowedApiRequest('GET', '/lsp')).toBe(true);
    expect(isAllowedApiRequest('POST', '/mcp/browser-bridge/connect')).toBe(true);
    expect(isAllowedApiRequest('POST', '/mcp/browser-bridge/disconnect')).toBe(true);
    expect(isAllowedApiRequest('POST', '/mcp/browser-bridge/auth/authenticate')).toBe(true);
    expect(isAllowedApiRequest('POST', '/mcp/browser-bridge/auth')).toBe(true);
    expect(isAllowedApiRequest('POST', '/mcp/browser-bridge/auth/callback')).toBe(true);
    expect(isAllowedApiRequest('DELETE', '/mcp/browser-bridge/auth')).toBe(true);
    expect(isAllowedApiRequest('GET', '/provider/auth')).toBe(true);
    expect(isAllowedApiRequest('GET', '/provider')).toBe(true);
    expect(isAllowedApiRequest('PUT', '/auth/openai')).toBe(true);
    expect(isAllowedApiRequest('DELETE', '/auth/openai')).toBe(true);
    expect(isAllowedApiRequest('GET', '/vcs/status')).toBe(true);
    expect(isAllowedApiRequest('POST', '/provider/openai/oauth/authorize')).toBe(true);
    expect(isAllowedApiRequest('POST', '/provider/openai/oauth/callback')).toBe(true);
    expect(isAllowedApiRequest('GET', '/experimental/workspace/status')).toBe(true);
    expect(isAllowedApiRequest('POST', '/experimental/workspace/warp')).toBe(true);
    expect(isAllowedApiRequest('GET', '/global/config')).toBe(true);
    expect(isAllowedApiRequest('GET', '/model/default')).toBe(true);
  });

  it('allows only the exact MCP OAuth lifecycle methods without query parameters', () => {
    expect(isAllowedApiRequest('GET', '/mcp/browser-bridge/auth')).toBe(false);
    expect(isAllowedApiRequest('DELETE', '/mcp/browser-bridge/auth/callback')).toBe(false);
    expect(isAllowedApiRequest('POST', '/mcp/browser-bridge/auth?directory=/repo')).toBe(false);
    expect(isAllowedApiRequest('POST', '/mcp/browser-bridge/auth/callback?code=secret')).toBe(
      false
    );
    expect(isAllowedApiRequest('DELETE', '/mcp/browser-bridge/auth?force=true')).toBe(false);
    expect(isAllowedApiRequest('POST', '/mcp/browser-bridge/auth/extra')).toBe(false);
  });

  it('rejects invalid session page limits', () => {
    expect(isAllowedApiRequest('GET', '/session?limit=0')).toBe(false);
    expect(isAllowedApiRequest('GET', '/session?limit=-1')).toBe(false);
    expect(isAllowedApiRequest('GET', '/session?limit=all')).toBe(false);
    expect(isAllowedApiRequest('GET', '/session?limit=100&limit=200')).toBe(false);
    expect(isAllowedApiRequest('GET', '/session?limit=100&start=0')).toBe(false);
    expect(isAllowedApiRequest('GET', '/session?limit=1000001')).toBe(false);
  });

  it('rejects malformed native session searches', () => {
    expect(isAllowedApiRequest('GET', '/session?limit=30&search=&roots=true')).toBe(false);
    expect(isAllowedApiRequest('GET', '/session?limit=30&search=dark')).toBe(false);
    expect(isAllowedApiRequest('GET', '/session?limit=30&search=dark&roots=false')).toBe(false);
    expect(isAllowedApiRequest('GET', '/session?limit=100&archivedOnly=true')).toBe(false);
    expect(isAllowedApiRequest('GET', '/session?limit=100&roots=true&archivedOnly=false')).toBe(
      false
    );
    expect(
      isAllowedApiRequest('GET', '/session?limit=100&roots=true&archivedOnly=true&search=a')
    ).toBe(false);
    expect(isAllowedApiRequest('GET', '/session?limit=30&search=dark&roots=true&roots=true')).toBe(
      false
    );
    expect(isAllowedApiRequest('GET', '/session?limit=30&search=dark&search=mode&roots=true')).toBe(
      false
    );
    expect(isAllowedApiRequest('GET', '/session?limit=30&search=dark&roots=true&start=0')).toBe(
      false
    );
  });

  it('rejects absolute and unsupported API routes', () => {
    expect(isAllowedApiRequest('GET', 'https://example.com/session')).toBe(false);
    expect(isAllowedApiRequest('GET', '//example.com/session')).toBe(false);
    expect(isAllowedApiRequest('GET', '/experimental/console')).toBe(false);
    expect(isAllowedApiRequest('GET', '/file/status')).toBe(false);
    expect(isAllowedApiRequest('POST', '/session?directory=')).toBe(false);
    expect(isAllowedApiRequest('POST', '/session?directory=%2Fa&directory=%2Fb')).toBe(false);
    expect(isAllowedApiRequest('POST', '/session?directory=%2Fa&extra=1')).toBe(false);
    expect(isAllowedApiRequest('POST', '/session/abc/abort?directory=%2Frepo-a')).toBe(true);
    expect(isAllowedApiRequest('GET', '/session/abc/share')).toBe(false);
    expect(isAllowedApiRequest('POST', '/session/abc/share?directory=')).toBe(false);
    expect(isAllowedApiRequest('DELETE', '/session/abc/share?extra=1')).toBe(false);
    expect(isAllowedApiRequest('DELETE', '/config/providers')).toBe(false);
    expect(isAllowedApiRequest('POST', '/model/default')).toBe(false);
    expect(isAllowedApiRequest('GET', '/model/default?directory=%2Frepo')).toBe(false);
    expect(isAllowedApiRequest('GET', '/permission?directory=%2Frepo')).toBe(false);
    expect(isAllowedApiRequest('GET', '/question?directory=%2Frepo')).toBe(false);
    expect(isAllowedApiRequest('GET', '/model/default/extra')).toBe(false);
    expect(isAllowedApiRequest('GET', '/session/abc/diff?messageID=1&extra=1')).toBe(false);
    expect(isAllowedApiRequest('GET', '/session/abc/message?limit=5&extra=1')).toBe(false);
    expect(isAllowedApiRequest('GET', '/session/abc/message?before=cursor-2')).toBe(false);
    expect(isAllowedApiRequest('POST', '/session/abc/message?limit=5')).toBe(false);
    expect(isAllowedApiRequest('GET', '/session/abc/message/message-1')).toBe(false);
    expect(isAllowedApiRequest('GET', '/varro/provider-limit?modelID=gpt')).toBe(false);
    expect(isAllowedApiRequest('GET', '/varro/workspace-file')).toBe(false);
    expect(
      isAllowedApiRequest('GET', '/varro/workspace-file?path=package.json&directory=%2Frepo')
    ).toBe(false);
    expect(isAllowedApiRequest('GET', '/varro/workspace-path/resolve')).toBe(false);
    expect(isAllowedApiRequest('POST', '/varro/opencode-config')).toBe(false);
    expect(isAllowedApiRequest('GET', '/varro/opencode-config/model-routing')).toBe(false);
    expect(isAllowedApiRequest('GET', '/varro/permission/judge')).toBe(false);
    expect(isAllowedApiRequest('POST', '/varro/session/session-1/diff-summary')).toBe(false);
    expect(isAllowedApiRequest('GET', '/varro/session/session-1/pin')).toBe(false);
    expect(isAllowedApiRequest('GET', '/varro/session/session-1/diff-summary?messageID=1')).toBe(
      false
    );
    expect(isAllowedApiRequest('GET', '/varro/session/session-1/diff-summary/extra')).toBe(false);
    expect(isAllowedApiRequest('POST', '/varro/session/session-1/followup-usage')).toBe(false);
    expect(isAllowedApiRequest('POST', '/varro/session/session-1/step-files')).toBe(false);
    expect(isAllowedApiRequest('GET', '/varro/session/session-1/followup-usage?revision=1')).toBe(
      false
    );
    expect(isAllowedApiRequest('GET', '/varro/session/session-1/rename-if-untitled')).toBe(false);
    expect(isAllowedApiRequest('GET', '/varro/plan/open')).toBe(false);
    expect(isAllowedApiRequest('POST', '/varro/session/session-1/delete')).toBe(false);
    expect(isAllowedApiRequest('POST', '/varro/session-trash/session-1/delete')).toBe(false);
    expect(isAllowedApiRequest('DELETE', '/varro/session-trash/session-1/restore')).toBe(false);
    expect(isAllowedApiRequest('GET', '/provider/openai/oauth/authorize')).toBe(false);
    expect(isAllowedApiRequest('POST', '/provider')).toBe(false);
    expect(isAllowedApiRequest('POST', '/auth/openai')).toBe(false);
    expect(isAllowedApiRequest('DELETE', '/auth/openai?force=true')).toBe(false);
    expect(isAllowedApiRequest('POST', '/session/session-1/permissions/perm-1')).toBe(false);
  });

  it('preserves route precedence so specific patterns shadow param patterns', () => {
    // `/session/status` must resolve via its own route, not the `/session/:id`
    // catch-all, so a non-GET method is rejected rather than treated as a session id.
    expect(isAllowedApiRequest('GET', '/session/status')).toBe(true);
    expect(isAllowedApiRequest('DELETE', '/session/status')).toBe(false);
    expect(isAllowedApiRequest('GET', '/session/abc')).toBe(true);
    expect(isAllowedApiRequest('DELETE', '/session/abc')).toBe(true);

    // `/session/:id/diff` is GET-only and must not fall through to the POST action list.
    expect(isAllowedApiRequest('POST', '/session/abc/diff')).toBe(false);
    expect(isAllowedApiRequest('POST', '/session/abc/not-an-action')).toBe(false);

    // Action enums on param routes only accept their whitelisted final segment.
    expect(isAllowedApiRequest('POST', '/mcp/server/connect')).toBe(true);
    expect(isAllowedApiRequest('POST', '/mcp/server/restart')).toBe(false);
    expect(isAllowedApiRequest('POST', '/question/req/reject')).toBe(true);
    expect(isAllowedApiRequest('POST', '/question/req/approve')).toBe(false);

    // Deeper-than-known session paths have no matching route.
    expect(isAllowedApiRequest('GET', '/session/abc/message/extra')).toBe(false);
  });
});
