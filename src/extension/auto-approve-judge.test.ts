/* oxlint-disable anti-slop/no-module-mocking, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- These tests exercise module-boundary adapters with malformed model payloads and partial host fixtures. */
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PermissionRule } from '../shared/opencode-types';
import * as extensionConfig from './extension-config';
import { configurePromptTrace } from './prompt-trace';

const mocks = vi.hoisted(() => ({
  logger: { info: vi.fn(), warn: vi.fn() },
}));

vi.mock('./logger', () => ({ logger: mocks.logger }));

import { AutoApproveJudge } from './auto-approve-judge';
import { HiddenSessionManager } from './hidden-session-manager';
import {
  PRIOR_DECISIONS_EVIDENCE,
  PRIOR_REJECTION_ALTERNATIVE_RULE,
  PRIOR_REJECTION_FEEDBACK_RULE,
  PRIOR_REJECTION_RETRY_CONDITION,
} from './permission-review-policy';

const cargoBuildPermission = (id: string) => ({
  id,
  type: 'bash',
  sessionID: 'session-1',
  title: 'Run command: cargo build',
  metadata: { command: 'cargo build' },
});

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function createTemporaryWorkspace(options: { git?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'varro-auto-approve-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  if (options.git) execFileSync('git', ['init', '--quiet', workspace]);
  temporaryDirectories.push(root);
  return { root, workspace };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

/** An OpenCode reply to a judge prompt; extra fields model incidental response data. */
type JudgeMessageResponse = {
  info: { structured?: Record<string, string>; structured_output?: Record<string, string> };
  parts?: never[];
  body?: unknown;
};

type JudgeServerOptions = {
  /** Response to the judge prompt posted to a helper session. */
  reply: (
    sessionID: string,
    body?: unknown
  ) => JudgeMessageResponse | Promise<JudgeMessageResponse>;
  /** `GET /config` response; `null` leaves the route unexpected. */
  config?: Record<string, unknown> | null;
  /** `GET /config/providers` response; the route is unexpected when omitted. */
  providers?: { providers: unknown[] };
  /** ID of the nth created helper session; every session is `judge-session-1` by default. */
  sessionID?: (index: number) => string;
  /** `DELETE` response for a created helper session. */
  deleted?: (sessionID: string) => boolean;
};

/** Serves a judge's OpenCode requests. Any request outside these routes is unexpected. */
function createJudgeServer({
  reply,
  config = {},
  providers,
  sessionID = () => 'judge-session-1',
  deleted = () => true,
}: JudgeServerOptions) {
  const sessions: string[] = [];
  const sessionBodies: unknown[] = [];
  const request = vi.fn(
    async (method: string, path: string, body?: unknown, _options?: unknown) => {
      // Fresh copies per read, as a server would return, so a caller cannot mutate later replies.
      if (method === 'GET' && path === '/config' && config) return structuredClone(config);
      if (method === 'GET' && path === '/config/providers' && providers)
        return structuredClone(providers);
      // Every message comes from a Build agent without rules of its own.
      if (method === 'GET' && path === '/api/agent') {
        const configured = Array.isArray(config?.permissions) ? config.permissions : [];
        const permissions = [{ action: '*', resource: '*', effect: 'allow' }, ...configured];
        return { data: [{ id: 'build', permissions }] };
      }
      if (method === 'GET' && path.startsWith('/api/session/'))
        return { data: { type: 'assistant', agent: 'build' } };
      if (method === 'POST' && path === '/session') {
        const id = sessionID(sessions.length + 1);
        sessions.push(id);
        sessionBodies.push(body);
        return { id };
      }
      const [, id, message] = /^\/session\/([^/]+)(\/message)?$/.exec(path) ?? [];
      if (id && sessions.includes(id)) {
        if (method === 'POST' && message) return reply(id, body);
        if (method === 'DELETE' && !message) return deleted(id);
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    }
  );
  return { request, sessions, sessionBodies };
}

type AgentRuleServerOptions = {
  /** Native `permissions` from global and project config. */
  permissions: unknown[];
  /** Agents with rules resolved as `GET /api/agent` returns them; `null` fails that read. */
  agents?: Array<{ id: string; permissions: unknown[] }> | null;
  /** Agent of each assistant message, keyed by `sessionID/messageID`. */
  messages?: Record<string, string>;
};

/**
 * Serves the V2 reads behind a configured grant: config, resolved agents, and the asking message.
 * Reviewer routes are unexpected, so a request that reaches review reports a failed judge.
 */
function createAgentRuleServer({
  permissions,
  agents = [],
  messages = {},
}: AgentRuleServerOptions) {
  return vi.fn(async (method: string, path: string, _body?: unknown, _options?: unknown) => {
    if (method === 'GET' && path === '/config')
      return { permissions: structuredClone(permissions) };
    if (method === 'GET' && path === '/api/agent') {
      if (!agents) throw new Error('Agents unavailable');
      return { location: { directory: '/owner' }, data: structuredClone(agents) };
    }
    const [, sessionID, messageID] = /^\/api\/session\/([^/]+)\/message\/([^/]+)$/.exec(path) ?? [];
    const agent = messages[`${sessionID}/${messageID}`];
    if (method === 'GET' && agent) {
      return { data: { id: messageID, sessionID, type: 'assistant', agent } };
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
}

/** A judge reply in the current `structured` response field. */
function structuredReply(verdict: Record<string, string>) {
  return { info: { structured: verdict } };
}

/** A judge reply in the legacy `structured_output` response field. */
function structuredOutputReply(verdict: Record<string, string>) {
  return { info: { structured_output: verdict } };
}

/** Gives each created helper session its own ID: `judge-session-1`, `judge-session-2`, ... */
function numberedSession(index: number) {
  return `judge-session-${index}`;
}

function createAskJudgeRequest() {
  return createJudgeServer({
    reply: () => structuredOutputReply({ decision: 'ask', reason: 'Needs user review.' }),
  }).request;
}

function createWorkspaceJudge(request: ReturnType<typeof vi.fn>, workspace: string) {
  return new AutoApproveJudge(
    { request, getWorkspaceCwd: () => workspace } as never,
    new HiddenSessionManager()
  );
}

function judgeBash(judge: AutoApproveJudge, id: string, command: string, workspace: string) {
  return judge.judge(
    { permission: { id, type: 'bash', sessionID: 'session-1', title: `bash ${command}` } },
    workspace
  );
}

function resolveToolAction(rules: PermissionRule[], tool: string) {
  return rules.findLast((rule) => rule.permission === '*' || rule.permission === tool)?.action;
}

/** The awaited step settles within a few ticks, so poll tightly instead of idling for 50 ms. */
function waitFor(check: () => void | Promise<void>) {
  return vi.waitFor(check, { interval: 1 });
}

describe('AutoApproveJudge', () => {
  it('only allows verified editor lookups and preserves mandatory and denied requests', async () => {
    const permission = {
      id: 'per_1',
      sessionID: 'ses_1',
      type: 'vscode_hover',
      pattern: '*',
      metadata: {},
    };
    const permissions: PermissionRule[] = [];
    const rules: { action: string; resource: string; effect: string }[] = [];
    const request = vi.fn(async (method: string, path: string) => {
      if (method === 'GET' && path === '/api/agent')
        return { data: [{ id: 'build', permissions }] };
      if (method === 'GET' && path === '/config') return { permissions: rules };
      throw new Error('Unexpected request');
    });
    const verify = vi.fn(async () => false);
    const judge = new AutoApproveJudge(
      { request, apiVersion: 2 },
      new HiddenSessionManager(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { verify }
    );
    const check = () => judge.judge({ permission, editorOnly: true }, '/repo');
    expect((await check()).decision).toBe('ask');
    verify.mockResolvedValue(true);
    expect((await check()).decision).toBe('allow');
    rules.push({ action: 'vscode_*', resource: '*', effect: 'deny' });
    expect((await check()).decision).toBe('reject');
    permission.metadata = { required: true };
    expect((await check()).decision).toBe('ask');
    expect(verify).toHaveBeenCalledTimes(2);
  });
  describe('configured V2 tool permissions', () => {
    const rules = [
      { action: 'tinyticket_*', resource: '*', effect: 'allow' },
      { action: 'tinyticket_create', resource: '*', effect: 'ask' },
      { action: 'tinyticket_delete', resource: '*', effect: 'deny' },
      { action: 'publish', resource: 'draft/*', effect: 'allow' },
      { action: 'publish', resource: 'draft/private/*', effect: 'ask' },
      { action: 'publish', resource: 'locked/*', effect: 'deny' },
    ];
    const ticket = {
      id: 'perm-ticket',
      sessionID: 'session-1',
      messageID: 'msg-1',
      type: 'tinyticket_update',
      pattern: ['*'],
      metadata: { input: { ticket: 'A', status: 'done' } },
    };

    it.each([
      { type: 'tinyticket_update', pattern: ['*'], decision: 'allow' },
      { type: 'tinyticket_create', pattern: ['*'], decision: 'ask' },
      { type: 'tinyticket_delete', pattern: ['*'], decision: 'reject' },
      { type: 'publish', pattern: ['draft/a', 'draft/b'], decision: 'allow' },
      { type: 'publish', pattern: ['draft/a', 'draft/private/b'], decision: 'ask' },
      { type: 'publish', pattern: ['draft/private/a', 'locked/b'], decision: 'reject' },
    ])('resolves $type $pattern without a reviewer', async ({ type, pattern, decision }) => {
      const request = createAgentRuleServer({
        permissions: rules,
        agents: [{ id: 'build', permissions: rules }],
        messages: { 'session-1/msg-1': 'build' },
      });
      const judge = new AutoApproveJudge({ request, apiVersion: 2 }, new HiddenSessionManager());
      await expect(
        judge.judge({ permission: { ...ticket, type, pattern } }, '/owner')
      ).resolves.toMatchObject({ decision });
      expect(request).toHaveBeenNthCalledWith(1, 'GET', '/config', undefined, {
        directory: '/owner',
        sessionLocation: ticket.sessionID,
      });
      // A failed reviewer also asks, so the decision alone does not show who made it.
      expect(request.mock.calls.filter(([method]) => method !== 'GET')).toEqual([]);
    });

    it.each([
      { type: 'other_update', pattern: ['*'] },
      { type: 'publish', pattern: ['draft/a', 'public/b'] },
      { type: 'tinyticket_update', pattern: undefined },
      { type: 'tinyticket_update', pattern: ['*', null] },
    ])('reviews uncovered or incomplete $type resources: $pattern', async ({ type, pattern }) => {
      const { request, sessions } = createJudgeServer({
        config: { permissions: rules },
        reply: () => structuredReply({ decision: 'ask', reason: 'Reviewer consulted.' }),
      });
      const judge = new AutoApproveJudge({ request, apiVersion: 2 }, new HiddenSessionManager());
      await expect(
        judge.judge({ permission: { ...ticket, type, pattern, always: ['*'] } })
      ).resolves.toMatchObject({ reason: 'Reviewer consulted.' });
      expect(sessions).toHaveLength(1);
    });

    it.each([
      ['*', 'tinyticket_update', '*'],
      ['*_*', 'tinyticket_update', '*'],
      ['?*', 'publish', 'draft/a'],
      ['*', 'bash', 'cargo build'],
      ['shell', 'shell', 'cargo build'],
    ])('keeps %s:* grants subject to Auto review for %s', async (action, type, pattern) => {
      const { request } = createJudgeServer({
        config: { permissions: [{ action, resource: '*', effect: 'allow' }] },
        reply: () => structuredReply({ decision: 'ask', reason: 'Reviewer consulted.' }),
      });
      const judge = new AutoApproveJudge({ request, apiVersion: 2 }, new HiddenSessionManager());
      await expect(
        judge.judge({ permission: { ...ticket, type, pattern } })
      ).resolves.toMatchObject({ decision: 'ask', reason: 'Reviewer consulted.' });
    });

    it('keeps required prompts and external directory checks out of configured grants', async () => {
      const permissions = [
        ...rules,
        { action: 'external_directory', resource: '*', effect: 'allow' },
      ];
      const request = createAgentRuleServer({
        permissions,
        agents: [{ id: 'build', permissions }],
        messages: { 'session-1/msg-1': 'build' },
      });
      const judge = new AutoApproveJudge({ request, apiVersion: 2 }, new HiddenSessionManager());
      for (const permission of [
        { ...ticket, metadata: { required: true } },
        { ...ticket, type: 'external_directory', pattern: ['/outside/*'] },
      ]) {
        await expect(judge.judge({ permission })).resolves.toMatchObject({ decision: 'ask' });
      }
      expect(request.mock.calls.map(([, path]) => path)).not.toContain('/config');
    });

    // Action names and resource shapes as OpenCode sends them. OpenCode itself grants
    // artifact_publish only through an allow naming it exactly, so `artifact_*` would still ask.
    it.each([
      { type: 'artifact_publish', action: 'artifact_*', resource: 'github:public' },
      { type: 'browser', action: 'browser', resource: 'navigate' },
      { type: 'machine_forward', action: 'machine_*', resource: 'mac:3000 linux:3000' },
      { type: 'request_secret', action: 'request_secret', resource: 'GITHUB_TOKEN' },
      { type: 'opencode_list_mcp_events', action: 'opencode_*', resource: 'tinyticket' },
      { type: 'opencode_watch_mcp_event', action: 'opencode_*', resource: 'tinyticket' },
      { type: 'opencode_api', action: 'opencode_*', resource: 'POST /api/session' },
      { type: 'opencode_session_create', action: 'opencode_*', resource: '/workspace' },
      { type: 'opencode_session_interrupt', action: 'opencode_*', resource: 'ses_other' },
      { type: 'opencode_session_move', action: 'opencode_*', resource: '/workspace' },
      { type: 'opencode_session_prompt', action: 'opencode_*', resource: 'ses_other' },
      { type: 'opencode_session_rename', action: 'opencode_*', resource: 'ses_other' },
    ])(
      'keeps the $type built-in subject to Auto review despite a $action grant',
      async ({ type, action, resource }) => {
        const { request, sessions } = createJudgeServer({
          config: { permissions: [{ action, resource: '*', effect: 'allow' }] },
          reply: () => structuredReply({ decision: 'ask', reason: 'Reviewer consulted.' }),
        });
        const judge = new AutoApproveJudge({ request, apiVersion: 2 }, new HiddenSessionManager());
        await expect(
          judge.judge({ permission: { ...ticket, type, pattern: [resource] } })
        ).resolves.toMatchObject({ decision: 'ask', reason: 'Reviewer consulted.' });
        expect(sessions).toHaveLength(1);
      }
    );

    it('leaves V1 tool requests with the reviewer', async () => {
      const { request } = createJudgeServer({
        config: { permissions: rules },
        reply: () => structuredReply({ decision: 'ask', reason: 'Reviewer consulted.' }),
      });
      const judge = new AutoApproveJudge({ request, apiVersion: 1 }, new HiddenSessionManager());
      await expect(judge.judge({ permission: ticket })).resolves.toMatchObject({
        reason: 'Reviewer consulted.',
      });
    });
  });

  describe('configured V2 shell permissions', () => {
    const rules = [
      { action: 'shell', resource: 'git *', effect: 'allow' },
      { action: 'shell', resource: 'git push*', effect: 'deny' },
      { action: 'shell', resource: 'git reset --hard*', effect: 'ask' },
      { action: 'shell', resource: 'git status*', effect: 'ask' },
      { action: 'shell', resource: 'head *', effect: 'allow' },
    ];

    it.each([
      { resources: ['git fetch origin'], decision: 'allow' },
      { resources: ['git fetch origin', 'head -n 5 README.md'], decision: 'allow' },
      { resources: ['git reset --hard HEAD'], decision: 'ask' },
      { resources: ['git status --short'], decision: 'ask' },
      { resources: ['git fetch origin', 'git push origin main'], decision: 'reject' },
    ])('respects configured rules for $resources', async ({ resources, decision }) => {
      const request = createAgentRuleServer({
        permissions: rules,
        agents: [{ id: 'build', permissions: rules }],
      });
      const judge = new AutoApproveJudge({ request, apiVersion: 2 }, new HiddenSessionManager());
      await expect(
        judge.judge(
          {
            permission: {
              ...cargoBuildPermission('perm-config'),
              type: 'shell',
              patterns: resources,
              always: ['*'],
            },
          },
          '/owning-workspace'
        )
      ).resolves.toMatchObject({ decision });
      // An allowance also reads the resolved agents; this request names no message.
      expect(request.mock.calls.map(([, path]) => path)).toEqual(
        decision === 'allow' ? ['/config', '/api/agent'] : ['/config']
      );
      expect(request).toHaveBeenCalledWith('GET', '/config', undefined, {
        directory: '/owning-workspace',
        sessionLocation: expect.any(String),
      });
    });

    it('judges the whole request when only some resources are configured', async () => {
      const original = createAskJudgeRequest();
      const request = vi.fn((method: string, path: string) =>
        path === '/config' ? Promise.resolve({ permissions: rules }) : original(method, path)
      );
      const judge = new AutoApproveJudge({ request, apiVersion: 2 }, new HiddenSessionManager());
      await expect(
        judge.judge({
          permission: {
            ...cargoBuildPermission('perm-mixed'),
            patterns: ['git fetch origin', 'cargo build'],
          },
        })
      ).resolves.toMatchObject({ decision: 'ask', reason: 'Needs user review.' });
      expect(request).toHaveBeenCalledWith('POST', '/session', expect.any(Object));
    });

    it('keeps ordinary ask-by-default shell policies eligible for Auto review', async () => {
      const original = createAskJudgeRequest();
      const request = vi.fn((method: string, path: string) =>
        path === '/config'
          ? Promise.resolve({
              permissions: [{ action: 'shell', resource: '*', effect: 'ask' }],
            })
          : original(method, path)
      );
      const judge = new AutoApproveJudge({ request, apiVersion: 2 }, new HiddenSessionManager());
      await expect(
        judge.judge({
          permission: { ...cargoBuildPermission('perm-default-ask'), patterns: ['cargo build'] },
        })
      ).resolves.toMatchObject({ decision: 'ask', reason: 'Needs user review.' });
      expect(request).toHaveBeenCalledWith('POST', '/session', expect.any(Object));
    });

    it('does not treat save suggestions or command metadata as checked resources', async () => {
      const request = createAskJudgeRequest();
      const judge = new AutoApproveJudge({ request, apiVersion: 2 }, new HiddenSessionManager());
      await expect(
        judge.judge({
          permission: {
            ...cargoBuildPermission('perm-no-resources'),
            always: ['git *'],
          },
        })
      ).resolves.toMatchObject({ decision: 'ask', reason: 'Needs user review.' });
      expect(request).toHaveBeenCalledWith('POST', '/session', expect.any(Object));
    });

    it('asks without consulting a model if config verification fails', async () => {
      const request = vi.fn().mockRejectedValue(new Error('Config unavailable'));
      const judge = new AutoApproveJudge({ request, apiVersion: 2 }, new HiddenSessionManager());
      await expect(
        judge.judge({
          permission: { ...cargoBuildPermission('perm-config-failed'), patterns: ['git fetch'] },
        })
      ).resolves.toMatchObject({
        decision: 'ask',
        reason: 'Cannot verify configured shell permissions.',
      });
      expect(request).toHaveBeenCalledTimes(1);
    });

    it('rechecks changed configuration instead of caching configured grants', async () => {
      const configs = [rules, [...rules, { action: 'shell', resource: 'git *', effect: 'ask' }]];
      const request = vi.fn(async (_method: string, path: string) =>
        path === '/config'
          ? { permissions: configs.shift() }
          : { data: [{ id: 'build', permissions: rules }] }
      );
      const judge = new AutoApproveJudge({ request, apiVersion: 2 }, new HiddenSessionManager());
      const permission = {
        ...cargoBuildPermission('perm-config-changed'),
        patterns: ['git fetch'],
      };
      await expect(judge.judge({ permission })).resolves.toMatchObject({ decision: 'allow' });
      await expect(judge.judge({ permission })).resolves.toMatchObject({ decision: 'ask' });
      expect(request.mock.calls.filter(([, path]) => path === '/config')).toHaveLength(2);
    });

    it('reveals the request when the bounded config read times out', async () => {
      vi.useFakeTimers();
      try {
        const config = deferred<unknown>();
        const request = vi.fn(() => config.promise);
        const judge = new AutoApproveJudge({ request, apiVersion: 2 }, new HiddenSessionManager());
        const pending = judge.judge({
          permission: { ...cargoBuildPermission('perm-config-timeout'), patterns: ['git fetch'] },
        });
        await vi.advanceTimersByTimeAsync(2_000);
        await expect(pending).resolves.toMatchObject({
          decision: 'ask',
          reason: 'Cannot verify configured shell permissions.',
        });
        config.resolve({ permissions: rules });
        await vi.advanceTimersByTimeAsync(0);
        expect(request).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // Auto's session `* -> ask` rule turns an agent's own deny into an ask, so the judge sees
  // requests from agents whose rules override the configured grant.
  describe('configured V2 grants under agent rules', () => {
    const configured = [
      { action: 'tinyticket_*', resource: '*', effect: 'allow' },
      { action: 'shell', resource: 'git *', effect: 'allow' },
    ];
    // OpenCode resolves built-in defaults, then configured rules, then the agent's own rules.
    const agents = [
      {
        id: 'build',
        permissions: [{ action: '*', resource: '*', effect: 'allow' }, ...configured],
      },
      {
        id: 'reviewer',
        permissions: [
          ...configured,
          { action: 'tinyticket_*', resource: '*', effect: 'deny' },
          { action: 'shell', resource: '*', effect: 'deny' },
        ],
      },
      {
        id: 'triage',
        permissions: [...configured, { action: 'tinyticket_update', resource: '*', effect: 'ask' }],
      },
      // Varro's injected read-only Ask agent.
      {
        id: 'ask',
        permissions: [
          ...configured,
          { action: '*', resource: '*', effect: 'deny' },
          { action: 'read', resource: '*', effect: 'allow' },
        ],
      },
    ];
    const messages = {
      'session-1/msg-build': 'build',
      'session-1/msg-reviewer': 'reviewer',
      'session-1/msg-triage': 'triage',
      'session-1/msg-ask': 'ask',
      'session-1/msg-removed': 'removed',
      'child-1/msg-child': 'reviewer',
    };
    // The webview sends an empty message ID when OpenCode names no source message.
    const ticket = (messageID = '', sessionID = 'session-1') => ({
      id: `perm-${messageID || 'none'}`,
      sessionID,
      messageID,
      type: 'tinyticket_update',
      pattern: ['*'],
      metadata: { input: { ticket: 'A', status: 'done' } },
    });
    const createJudge = (request: ReturnType<typeof createAgentRuleServer>) =>
      new AutoApproveJudge({ request, apiVersion: 2 }, new HiddenSessionManager());

    it.each([
      {
        messageID: 'msg-build',
        decision: 'allow',
        reason: 'Allowed by configured tool permissions.',
      },
      {
        messageID: 'msg-reviewer',
        decision: 'reject',
        reason: "Denied by the reviewer agent's configured tool permissions.",
      },
      {
        messageID: 'msg-ask',
        decision: 'reject',
        reason: "Denied by the ask agent's configured tool permissions.",
      },
      {
        messageID: 'msg-triage',
        decision: 'ask',
        reason: "The triage agent's configured tool permissions require confirmation.",
      },
    ])(
      'applies the requesting agent rules for $messageID after a configured grant',
      async ({ messageID, decision, reason }) => {
        const request = createAgentRuleServer({ permissions: configured, agents, messages });
        await expect(
          createJudge(request).judge({ permission: ticket(messageID) }, '/owner')
        ).resolves.toEqual({ decision, reason });
        expect(request).toHaveBeenCalledWith(
          'GET',
          `/api/session/session-1/message/${messageID}`,
          undefined,
          expect.objectContaining({ directory: '/owner' })
        );
      }
    );

    it('uses a subagent child session agent rather than its parent agent', async () => {
      const request = createAgentRuleServer({ permissions: configured, agents, messages });
      const judge = createJudge(request);
      await expect(
        judge.judge({ permission: ticket('msg-child', 'child-1') }, '/owner')
      ).resolves.toEqual({
        decision: 'reject',
        reason: "Denied by the reviewer agent's configured tool permissions.",
      });
      await expect(
        judge.judge({ permission: ticket('msg-build') }, '/owner')
      ).resolves.toMatchObject({ decision: 'allow' });
      expect(request).toHaveBeenCalledWith(
        'GET',
        '/api/session/child-1/message/msg-child',
        undefined,
        expect.objectContaining({ directory: '/owner' })
      );
    });

    it.each([
      {
        messageID: 'msg-build',
        decision: 'allow',
        reason: 'Allowed by configured shell permissions.',
      },
      {
        messageID: 'msg-reviewer',
        decision: 'reject',
        reason: "Denied by the reviewer agent's configured shell permissions.",
      },
    ])(
      'applies the requesting agent shell rules for $messageID',
      async ({ messageID, decision, reason }) => {
        const request = createAgentRuleServer({ permissions: configured, agents, messages });
        await expect(
          createJudge(request).judge({
            permission: {
              ...ticket(messageID),
              type: 'bash',
              pattern: ['git fetch origin'],
              metadata: { command: 'git fetch origin' },
            },
          })
        ).resolves.toEqual({ decision, reason });
      }
    );

    it.each([
      { name: 'names no message', permission: ticket() },
      { name: 'names a message OpenCode cannot return', permission: ticket('msg-missing') },
    ])(
      'asks when a request that $name could come from a restricting agent',
      async ({ permission }) => {
        const request = createAgentRuleServer({ permissions: configured, agents, messages });
        await expect(createJudge(request).judge({ permission })).resolves.toEqual({
          decision: 'ask',
          reason:
            "Cannot tell which agent asked, and another agent's configured tool permissions restrict this request.",
        });
      }
    );

    it('keeps a configured grant without a message when no agent restricts it', async () => {
      const request = createAgentRuleServer({
        permissions: configured,
        agents: agents.slice(0, 1),
      });
      await expect(createJudge(request).judge({ permission: ticket() })).resolves.toEqual({
        decision: 'allow',
        reason: 'Allowed by configured tool permissions.',
      });
      expect(request.mock.calls.map(([, path]) => path)).toEqual(['/config', '/api/agent']);
    });

    it.each([
      {
        name: 'the agents cannot be read',
        server: { agents: null },
        reason: 'Cannot verify configured tool permissions.',
      },
      {
        name: 'the requesting agent is no longer listed',
        server: { agents },
        permission: ticket('msg-removed'),
        reason: 'Cannot verify configured tool permissions for the removed agent.',
      },
      {
        name: 'the requesting agent has an unreadable rule',
        server: { agents: [{ id: 'build', permissions: [...configured, { action: '*' }] }] },
        reason: 'Cannot verify configured tool permissions for the build agent.',
      },
    ])('asks when $name', async ({ server, permission = ticket('msg-build'), reason }) => {
      const request = createAgentRuleServer({ permissions: configured, messages, ...server });
      await expect(createJudge(request).judge({ permission })).resolves.toEqual({
        decision: 'ask',
        reason,
      });
    });

    it('asks when the agent rules do not arrive in time', async () => {
      vi.useFakeTimers();
      try {
        // Never settles.
        const agentRead = deferred<never>();
        const server = createAgentRuleServer({ permissions: configured, agents, messages });
        const request = vi.fn((method: string, path: string, body?: unknown, options?: unknown) =>
          path === '/api/agent' ? agentRead.promise : server(method, path, body, options)
        );
        const pending = new AutoApproveJudge(
          { request, apiVersion: 2 },
          new HiddenSessionManager()
        ).judge({ permission: ticket('msg-build') });
        await vi.advanceTimersByTimeAsync(2_000);
        await expect(pending).resolves.toEqual({
          decision: 'ask',
          reason: 'Cannot verify configured tool permissions.',
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it('bounds the agent and message reads', async () => {
      const request = createAgentRuleServer({ permissions: configured, agents, messages });
      await createJudge(request).judge({ permission: ticket('msg-build') }, '/owner');
      for (const path of ['/api/agent', '/api/session/session-1/message/msg-build']) {
        expect(request).toHaveBeenCalledWith('GET', path, undefined, {
          directory: '/owner',
          maxResponseBytes: expect.any(Number),
          ...(path === '/api/agent' && { sessionLocation: 'session-1' }),
          signal: expect.any(AbortSignal),
        });
      }
    });

    it('never turns an agent-only allowance into a configured grant', async () => {
      const { request, sessions } = createJudgeServer({
        config: { permissions: configured },
        reply: () => structuredReply({ decision: 'ask', reason: 'Reviewer consulted.' }),
      });
      const judge = new AutoApproveJudge({ request, apiVersion: 2 }, new HiddenSessionManager());
      await expect(
        judge.judge({ permission: { ...ticket('msg-build'), type: 'other_update' } })
      ).resolves.toMatchObject({ decision: 'ask', reason: 'Reviewer consulted.' });
      expect(sessions).toHaveLength(1);
    });

    describe('when only the parent agent denies a tool, #98', () => {
      const allow = { action: '*', resource: '*', effect: 'allow' };
      const deny = { action: 'mytool_*', resource: '*', effect: 'deny' };
      const permit = { action: 'mytool_*', resource: '*', effect: 'allow' };
      const call = (sessionID: string) => ({
        id: `perm-${sessionID}`,
        sessionID,
        messageID: 'msg-1',
        type: 'mytool_list',
        pattern: ['*'],
        metadata: {},
      });

      it.each([
        { name: 'its own rules', global: [], parent: [deny] },
        { name: 'the config', global: [deny], parent: [] },
      ])('lets the child run it when the denial is in $name', async ({ global, parent }) => {
        const request = createAgentRuleServer({
          permissions: global,
          agents: [
            { id: 'parent', permissions: [allow, ...global, ...parent] },
            { id: 'child', permissions: [allow, ...global, permit] },
          ],
          messages: { 'ses-parent/msg-1': 'parent', 'ses-child/msg-1': 'child' },
        });
        const judge = createJudge(request);
        await expect(judge.judge({ permission: call('ses-parent') })).resolves.toEqual({
          decision: 'reject',
          reason: "Denied by the parent agent's configured tool permissions.",
        });
        await expect(judge.judge({ permission: call('ses-child') })).resolves.toMatchObject({
          decision: 'allow',
        });
      });

      it('asks the user when the child agent asks', async () => {
        const ask = { action: 'mytool_*', resource: '*', effect: 'ask' };
        const request = createAgentRuleServer({
          permissions: [permit],
          agents: [{ id: 'child', permissions: [allow, permit, ask] }],
          messages: { 'ses-child/msg-1': 'child' },
        });
        await expect(
          createJudge(request).judge({ permission: call('ses-child') })
        ).resolves.toMatchObject({ decision: 'ask' });
      });
    });

    it.each([
      { type: 'websearch', pattern: ['weather'] },
      { type: 'edit', pattern: ['src/a.ts'] },
      { type: 'skill', pattern: ['release'] },
      { type: 'task', pattern: ['general'] },
      { type: 'read', pattern: ['secret/key.pem'] },
    ])('rejects a $type request that the requesting agent denies', async ({ type, pattern }) => {
      const action = type === 'task' ? 'subagent' : type;
      const request = createAgentRuleServer({
        permissions: [],
        agents: [
          { id: 'build', permissions: [{ action: '*', resource: '*', effect: 'allow' }] },
          { id: 'reviewer', permissions: [{ action, resource: '*', effect: 'deny' }] },
        ],
        messages: { 'session-1/msg-1': 'reviewer' },
      });
      const permission = { ...ticket('msg-1'), type, pattern };
      await expect(createJudge(request).judge({ permission })).resolves.toEqual({
        decision: 'reject',
        reason: "Denied by the reviewer agent's configured tool permissions.",
      });
    });

    it('asks about a built-in action when the agent rules cannot be read', async () => {
      const request = createAgentRuleServer({ permissions: [], agents: null, messages });
      const permission = { ...ticket('msg-build'), type: 'websearch', pattern: ['weather'] };
      await expect(createJudge(request).judge({ permission })).resolves.toMatchObject({
        decision: 'ask',
      });
    });
  });

  it('traces the permission owner rather than the temporary judge session', async () => {
    const trace = vi.spyOn(extensionConfig, 'readPromptTrace').mockReturnValue(true);
    configurePromptTrace(extensionConfig.readPromptTrace);
    const request = createAskJudgeRequest();
    const original = request.getMockImplementation()!;
    request.mockImplementation((method, path) =>
      path === '/session/session-1' ? Promise.resolve({ id: 'session-1' }) : original(method, path)
    );
    try {
      const judge = new AutoApproveJudge({ request }, new HiddenSessionManager());
      await expect(
        judge.judge({ permission: cargoBuildPermission('perm-trace') })
      ).resolves.toMatchObject({ decision: 'ask' });
      expect(request).toHaveBeenCalledWith(
        'POST',
        '/session/judge-session-1/message',
        expect.objectContaining({
          system: expect.stringMatching(
            /^VARRO_TRACE_V1 \{"purpose":"permission-judge","sessionID":"session-1","rootSessionID":"session-1","requestID":"perm-trace","helperSessionID":"judge-session-1"\}\n/
          ),
        })
      );
      expect(request).toHaveBeenCalledWith('DELETE', '/session/judge-session-1');
    } finally {
      trace.mockRestore();
      configurePromptTrace(() => false);
    }
  });

  it('scopes model resolution and helper session requests to the permission workspace', async () => {
    const { request } = createJudgeServer({
      providers: { providers: [] },
      reply: () => structuredReply({ decision: 'ask', reason: 'Review.' }),
    });
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());

    await judge.judge(
      { permission: cargoBuildPermission('perm-workspace') },
      '/permission-workspace'
    );

    for (const [method, path, _body, options] of request.mock.calls) {
      expect(options, `${method} ${path}`).toEqual({ directory: '/permission-workspace' });
    }
    expect(request.mock.calls.map(([method, path]) => `${method} ${path}`)).toEqual([
      'GET /config',
      'GET /config/providers',
      'POST /session',
      'POST /session/judge-session-1/message',
      'DELETE /session/judge-session-1',
    ]);
  });

  it('routes webfetch through the model judge', async () => {
    const request = createAskJudgeRequest();
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());

    await expect(
      judge.judge({
        permission: {
          id: 'perm-webfetch',
          type: 'webfetch',
          sessionID: 'session-1',
          title: 'Fetch OpenCode documentation',
          metadata: { url: 'https://opencode.ai/docs' },
        },
      })
    ).resolves.toEqual({ decision: 'ask', reason: 'Needs user review.' });
    expect(request).toHaveBeenCalledWith(
      'POST',
      '/session/judge-session-1/message',
      expect.objectContaining({
        system: expect.stringContaining('For `webfetch`'),
      })
    );
  });

  it.each([
    {
      kind: 'websearch',
      permission: { title: 'Search documentation', metadata: { query: 'OpenCode permissions' } },
      reason: 'Web search.',
    },
    ...['read', 'glob', 'grep', 'list', 'codesearch', 'lsp'].map((type) => ({
      kind: type,
      permission: { title: type },
      reason: 'Known read-only permission.',
    })),
    {
      kind: 'task',
      permission: {
        title: 'task general',
        pattern: 'general',
        metadata: { description: 'Audit upstream release diff', subagent_type: 'general' },
      },
      reason: 'OpenCode subagent launch.',
    },
    {
      kind: 'todowrite',
      permission: { title: 'Update task list' },
      reason: 'Session task list update.',
    },
    {
      kind: 'question',
      permission: { title: 'Ask the user' },
      reason: 'Interactive user question.',
    },
  ])(
    'allows $kind requests without creating a judge session',
    async ({ kind, permission, reason }) => {
      const request = vi.fn();
      const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());

      await expect(
        judge.judge({
          permission: { id: `perm-${kind}`, type: kind, sessionID: 'session-1', ...permission },
        })
      ).resolves.toEqual({ decision: 'allow', reason });
      expect(request).not.toHaveBeenCalled();
    }
  );

  it('allows external directory access contained by prior always-approved scopes', async () => {
    const { root } = createTemporaryWorkspace();
    const approvedOne = join(root, 'external-one');
    const approvedTwo = join(root, 'external-two');
    const nested = join(approvedTwo, 'nested');
    mkdirSync(approvedOne);
    mkdirSync(nested, { recursive: true });
    const request = vi.fn();
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());

    await expect(
      judge.judge({
        permission: {
          id: 'perm-external-approved',
          type: 'external_directory',
          sessionID: 'session-1',
          title: `external_directory ${nested}/*`,
          pattern: `${nested}/*`,
        },
        approvedReferences: [
          {
            type: 'external_directory',
            title: `external_directory ${approvedOne}/*`,
            response: 'always',
            pattern: `${approvedOne}/*`,
          },
          {
            type: 'external_directory',
            title: `external_directory ${approvedTwo}/*`,
            response: 'always',
            pattern: `${approvedTwo}/*`,
          },
        ],
      })
    ).resolves.toEqual({
      decision: 'allow',
      reason: 'Covered by an existing external directory approval.',
    });
    expect(request).not.toHaveBeenCalled();
  });

  it('does not generalize multiple external directory approvals to unrelated sensitive paths', async () => {
    const { root } = createTemporaryWorkspace();
    const approvedOne = join(root, 'external-one');
    const approvedTwo = join(root, 'external-two');
    const secrets = join(root, '.secrets');
    const sibling = `${approvedOne}-secrets`;
    const linkedSecrets = join(approvedOne, 'linked-secrets');
    mkdirSync(approvedOne);
    mkdirSync(approvedTwo);
    mkdirSync(secrets);
    mkdirSync(sibling);
    symlinkSync(secrets, linkedSecrets, process.platform === 'win32' ? 'junction' : 'dir');
    const request = vi.fn();
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());
    const approvedReferences = [
      {
        type: 'external_directory',
        title: `external_directory ${approvedOne}/*`,
        response: 'always' as const,
        pattern: `${approvedOne}/*`,
      },
      {
        type: 'external_directory',
        title: `external_directory ${approvedTwo}/*`,
        response: 'always' as const,
        pattern: `${approvedTwo}/*`,
      },
    ];

    await expect(
      judge.judge({
        permission: {
          id: 'perm-external-secrets',
          type: 'external_directory',
          sessionID: 'session-1',
          title: `external_directory ${secrets}/*`,
          pattern: `${secrets}/*`,
        },
        approvedReferences,
      })
    ).resolves.toEqual({
      decision: 'ask',
      reason: 'External directory access exceeds prior approvals.',
    });
    await expect(
      judge.judge({
        permission: {
          id: 'perm-external-mixed',
          type: 'external_directory',
          sessionID: 'session-1',
          title: 'external_directory mixed paths',
          pattern: [`${approvedOne}/*`, `${secrets}/*`],
        },
        approvedReferences,
      })
    ).resolves.toEqual({
      decision: 'ask',
      reason: 'External directory access exceeds prior approvals.',
    });
    for (const path of [sibling, linkedSecrets]) {
      await expect(
        judge.judge({
          permission: {
            id: `perm-external-${path}`,
            type: 'external_directory',
            sessionID: 'session-1',
            title: `external_directory ${path}/*`,
            pattern: `${path}/*`,
          },
          approvedReferences,
        })
      ).resolves.toEqual({
        decision: 'ask',
        reason: 'External directory access exceeds prior approvals.',
      });
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('requires an always approval with unambiguous external directory paths', async () => {
    const { root } = createTemporaryWorkspace();
    const external = join(root, 'external');
    mkdirSync(external);
    const request = vi.fn();
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());

    await expect(
      judge.judge({
        permission: {
          id: 'perm-external-once',
          type: 'external_directory',
          sessionID: 'session-1',
          title: `external_directory ${external}/*`,
          pattern: `${external}/*`,
        },
        approvedReferences: [
          {
            type: 'external_directory',
            title: `external_directory ${external}/*`,
            response: 'once',
            pattern: `${external}/*`,
          },
        ],
      })
    ).resolves.toEqual({
      decision: 'ask',
      reason: 'External directory access requires approval.',
    });
    await expect(
      judge.judge({
        permission: {
          id: 'perm-external-ambiguous',
          type: 'external_directory',
          sessionID: 'session-1',
          title: 'external_directory *',
          pattern: '*',
        },
      })
    ).resolves.toEqual({
      decision: 'ask',
      reason: 'External directory path is missing or ambiguous.',
    });
    expect(request).not.toHaveBeenCalled();
  });

  it('allows workspace file edits without creating a judge session', async () => {
    const { workspace } = createTemporaryWorkspace({ git: true });
    const filePath = join(workspace, 'src', 'app.ts');
    const request = vi.fn();
    const judge = createWorkspaceJudge(request, workspace);

    await expect(
      judge.judge(
        {
          permission: {
            id: 'perm-edit',
            type: 'edit',
            sessionID: 'session-1',
            title: 'edit src/app.ts',
            metadata: {
              filepath: filePath,
              relativePath: 'src/app.ts',
              files: [{ filePath, relativePath: 'src/app.ts', type: 'update' }],
            },
          },
        },
        workspace
      )
    ).resolves.toEqual({ decision: 'allow', reason: 'Git-backed workspace file edit.' });
    expect(request).not.toHaveBeenCalled();
  });

  it('does not locally allow workspace edits outside a Git work tree', async () => {
    const { workspace } = createTemporaryWorkspace();
    const request = createAskJudgeRequest();
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());

    await expect(
      judge.judge(
        {
          permission: {
            id: 'perm-edit-no-git',
            type: 'edit',
            sessionID: 'session-1',
            title: 'edit src/app.ts',
            metadata: { relativePath: 'src/app.ts' },
          },
        },
        workspace
      )
    ).resolves.toEqual({ decision: 'ask', reason: 'Needs user review.' });
    expect(request).toHaveBeenCalledWith('POST', '/session', expect.any(Object), {
      directory: workspace,
    });
  });

  it('does not locally allow edits to Git metadata', async () => {
    const { workspace } = createTemporaryWorkspace({ git: true });
    const request = createAskJudgeRequest();
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());

    await expect(
      judge.judge(
        {
          permission: {
            id: 'perm-git-config-edit',
            type: 'edit',
            sessionID: 'session-1',
            title: 'edit .git/config',
            metadata: { relativePath: '.git/config' },
          },
        },
        workspace
      )
    ).resolves.toEqual({ decision: 'ask', reason: 'Needs user review.' });
    expect(request).toHaveBeenCalledWith('POST', '/session', expect.any(Object), {
      directory: workspace,
    });
  });

  it('ignores inherited Git environment overrides when checking repository membership', async () => {
    const { root, workspace } = createTemporaryWorkspace();
    const repository = join(root, 'repository');
    mkdirSync(repository);
    execFileSync('git', ['init', '--quiet', repository]);
    const previousGitDir = process.env.GIT_DIR;
    const previousGitWorkTree = process.env.GIT_WORK_TREE;
    process.env.GIT_DIR = join(repository, '.git');
    process.env.GIT_WORK_TREE = workspace;
    const request = createAskJudgeRequest();
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());

    try {
      await expect(
        judge.judge(
          {
            permission: {
              id: 'perm-git-environment',
              type: 'edit',
              sessionID: 'session-1',
              title: 'edit src/app.ts',
              metadata: { relativePath: 'src/app.ts' },
            },
          },
          workspace
        )
      ).resolves.toEqual({ decision: 'ask', reason: 'Needs user review.' });
    } finally {
      if (previousGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previousGitDir;
      if (previousGitWorkTree === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = previousGitWorkTree;
    }
    expect(request).toHaveBeenCalledWith('POST', '/session', expect.any(Object), {
      directory: workspace,
    });
  });

  it('does not locally allow edit permissions outside the workspace or file deletion', async () => {
    const { root, workspace } = createTemporaryWorkspace({ git: true });
    const judge = createWorkspaceJudge(createAskJudgeRequest(), workspace);
    const judgeEdit = (filePath: string, type: string) =>
      judge.judge(
        {
          permission: {
            id: 'perm-edit',
            type: 'edit',
            sessionID: 'session-1',
            title: 'edit file',
            metadata: { files: [{ filePath, type }] },
          },
        },
        workspace
      );
    const inside = join(workspace, 'src', 'old.ts');

    await expect(judgeEdit(inside, 'update')).resolves.toMatchObject({ decision: 'allow' });
    await expect(judgeEdit(join(root, 'outside.ts'), 'update')).resolves.toEqual({
      decision: 'ask',
      reason: 'Needs user review.',
    });
    await expect(judgeEdit(inside, 'delete')).resolves.toEqual({
      decision: 'ask',
      reason: 'Needs user review.',
    });
  });

  it('does not locally allow an edit when any requested path is ambiguous', async () => {
    const { workspace } = createTemporaryWorkspace({ git: true });
    const request = createAskJudgeRequest();
    const judge = createWorkspaceJudge(request, workspace);
    const filePath = join(workspace, 'src', 'app.ts');
    const wildcardPath = join(workspace, 'src', '*.ts');

    await expect(
      judge.judge(
        {
          permission: {
            id: 'perm-ambiguous-pattern',
            type: 'edit',
            sessionID: 'session-1',
            title: 'edit src/app.ts',
            pattern: [filePath, wildcardPath],
          },
        },
        workspace
      )
    ).resolves.toEqual({ decision: 'ask', reason: 'Needs user review.' });
    await expect(
      judge.judge(
        {
          permission: {
            id: 'perm-ambiguous-files',
            type: 'edit',
            sessionID: 'session-1',
            title: 'edit src/app.ts',
            metadata: { files: [{ filePath }, { filePath: wildcardPath }] },
          },
        },
        workspace
      )
    ).resolves.toEqual({ decision: 'ask', reason: 'Needs user review.' });
    expect(request).toHaveBeenCalledWith('POST', '/session', expect.any(Object), {
      directory: workspace,
    });
  });

  it('does not locally allow relative edit paths that escape the workspace', async () => {
    const { workspace } = createTemporaryWorkspace({ git: true });
    const request = createAskJudgeRequest();
    const judge = createWorkspaceJudge(request, workspace);

    await expect(
      judge.judge(
        {
          permission: {
            id: 'perm-traversal',
            type: 'edit',
            sessionID: 'session-1',
            title: 'edit src/../../etc/passwd',
            metadata: { relativePath: 'src/../../etc/passwd' },
          },
        },
        workspace
      )
    ).resolves.toEqual({ decision: 'ask', reason: 'Needs user review.' });
    expect(request).toHaveBeenCalledWith('POST', '/session', expect.any(Object), {
      directory: workspace,
    });
  });

  it('still locally allows relative edit paths that stay inside the workspace', async () => {
    const { workspace } = createTemporaryWorkspace({ git: true });
    const request = vi.fn();
    const judge = createWorkspaceJudge(request, workspace);

    await expect(
      judge.judge(
        {
          permission: {
            id: 'perm-nested',
            type: 'edit',
            sessionID: 'session-1',
            title: 'edit src/app.ts',
            metadata: { relativePath: 'src/features/../app.ts' },
          },
        },
        workspace
      )
    ).resolves.toEqual({ decision: 'allow', reason: 'Git-backed workspace file edit.' });
    expect(request).not.toHaveBeenCalled();
  });

  it('allows contained edits when the workspace is a subdirectory of a Git work tree', async () => {
    const { root, workspace } = createTemporaryWorkspace();
    execFileSync('git', ['init', '--quiet', root]);
    const request = vi.fn();
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());

    await expect(
      judge.judge(
        {
          permission: {
            id: 'perm-git-subdirectory',
            type: 'write',
            sessionID: 'session-1',
            title: 'write src/app.ts',
            metadata: { relativePath: 'src/app.ts' },
          },
        },
        workspace
      )
    ).resolves.toEqual({ decision: 'allow', reason: 'Git-backed workspace file edit.' });
    expect(request).not.toHaveBeenCalled();
  });

  it('coalesces concurrent Git work-tree probes for the same workspace', async () => {
    const { workspace } = createTemporaryWorkspace({ git: true });
    const gitDirectory = join(workspace, '.git');
    const probeResult = deferred<{ gitDirectory: string; commonDirectory: string } | null>();
    const probe = vi.fn(() => probeResult.promise);
    const request = vi.fn();
    const judge = new AutoApproveJudge(
      { request } as never,
      new HiddenSessionManager(),
      async () => false,
      () => null,
      probe
    );
    const permission = {
      id: 'perm-concurrent-one',
      type: 'edit',
      sessionID: 'session-1',
      title: 'edit src/app.ts',
      metadata: { relativePath: 'src/app.ts' },
    };

    const first = judge.judge({ permission }, workspace);
    const second = judge.judge(
      { permission: { ...permission, id: 'perm-concurrent-two' } },
      workspace
    );
    await waitFor(() => expect(probe).toHaveBeenCalledOnce());
    probeResult.resolve({ gitDirectory, commonDirectory: gitDirectory });

    await expect(Promise.all([first, second])).resolves.toEqual([
      { decision: 'allow', reason: 'Git-backed workspace file edit.' },
      { decision: 'allow', reason: 'Git-backed workspace file edit.' },
    ]);
    expect(request).not.toHaveBeenCalled();
  });

  it('uses structured patch paths and rejects patch deletions', async () => {
    const { workspace } = createTemporaryWorkspace({ git: true });
    const request = createAskJudgeRequest();
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());

    await expect(
      judge.judge(
        {
          permission: {
            id: 'perm-patch-update',
            type: 'apply_patch',
            sessionID: 'session-1',
            title: 'apply_patch',
            metadata: {
              patchText:
                '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-old\n+new\n*** End Patch',
            },
          },
        },
        workspace
      )
    ).resolves.toEqual({ decision: 'allow', reason: 'Git-backed workspace file edit.' });
    await expect(
      judge.judge(
        {
          permission: {
            id: 'perm-patch-delete',
            type: 'apply_patch',
            sessionID: 'session-1',
            title: 'apply_patch',
            metadata: {
              patchText: '*** Begin Patch\n*** Delete File: src/app.ts\n*** End Patch',
            },
          },
        },
        workspace
      )
    ).resolves.toEqual({ decision: 'ask', reason: 'Needs user review.' });
    await expect(
      judge.judge(
        {
          permission: {
            id: 'perm-patch-move',
            type: 'apply_patch',
            sessionID: 'session-1',
            title: 'apply_patch',
            metadata: {
              patchText:
                '*** Begin Patch\n*** Update File: src/app.ts\n*** Move to: src/moved.ts\n*** End Patch',
            },
          },
        },
        workspace
      )
    ).resolves.toEqual({ decision: 'ask', reason: 'Needs user review.' });
    expect(request).toHaveBeenCalledWith('POST', '/session', expect.any(Object), {
      directory: workspace,
    });
  });

  it('does not locally allow title-only or malformed edit paths', async () => {
    const { workspace } = createTemporaryWorkspace({ git: true });
    const request = createAskJudgeRequest();
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());

    for (const permission of [
      {
        id: 'perm-title-only',
        type: 'edit',
        sessionID: 'session-1',
        title: 'edit src/app.ts',
      },
      {
        id: 'perm-malformed-pattern',
        type: 'edit',
        sessionID: 'session-1',
        title: 'edit src/app.ts',
        pattern: ['src/app.ts', 42],
      },
      {
        id: 'perm-malformed-files',
        type: 'edit',
        sessionID: 'session-1',
        title: 'edit src/app.ts',
        metadata: { relativePath: 'src/app.ts', files: { path: 'src/app.ts' } },
      },
    ]) {
      await expect(judge.judge({ permission }, workspace)).resolves.toEqual({
        decision: 'ask',
        reason: 'Needs user review.',
      });
    }
    expect(
      request.mock.calls.filter(([method, path]) => method === 'POST' && path === '/session')
    ).toHaveLength(3);
  });

  it('allows safe local bash commands without creating a judge session', async () => {
    const { workspace } = createTemporaryWorkspace();
    mkdirSync(join(workspace, 'packages', 'core'), { recursive: true });
    const request = vi.fn();
    const judge = createWorkspaceJudge(request, workspace);

    const permissions = [
      {
        id: 'perm-git-status',
        type: 'bash',
        sessionID: 'session-1',
        title: 'bash git status --short',
      },
      {
        id: 'perm-git-status-log',
        type: 'bash',
        sessionID: 'session-1',
        title:
          'bash git -C "packages/core" status --short && git -C "packages/core" log --oneline -10',
      },
      {
        id: 'perm-git-diff',
        type: 'bash',
        sessionID: 'session-1',
        title: 'bash git diff -- src/extension/auto-approve-judge.ts',
      },
      {
        id: 'perm-git-diff-pathspecs',
        type: 'bash',
        sessionID: 'session-1',
        title: 'bash git diff -- src/app.ts src/lib.ts',
      },
      {
        id: 'perm-git-diff-revision',
        type: 'bash',
        sessionID: 'session-1',
        title: 'bash git diff HEAD~1 -- src/app.ts',
      },
      {
        id: 'perm-git-rev-parse-branch',
        type: 'bash',
        sessionID: 'session-1',
        title: 'bash git rev-parse --show-toplevel && git branch --show-current',
      },
      {
        id: 'perm-pwd-which',
        type: 'bash',
        sessionID: 'session-1',
        title: 'bash pwd && command -v npm',
      },
    ];

    for (const permission of permissions) {
      await expect(judge.judge({ permission }, workspace)).resolves.toEqual({
        decision: 'allow',
        reason: 'Safe local command.',
      });
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('allows safe command sequences from multi-pattern permission payloads', async () => {
    const { workspace } = createTemporaryWorkspace();
    const request = vi.fn();
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());

    await expect(
      judge.judge(
        {
          permission: {
            id: 'perm-pattern-sequence',
            type: 'bash',
            sessionID: 'session-1',
            title: 'Inspect repository state',
            pattern: ['git status*', 'git log*'],
            metadata: { command: 'git status --short && git log --oneline -10' },
          },
        },
        workspace
      )
    ).resolves.toEqual({ decision: 'allow', reason: 'Safe local command.' });
    expect(request).not.toHaveBeenCalled();
  });

  it('allows strict filesystem reads, version probes, and Git metadata inspection', async () => {
    const { workspace } = createTemporaryWorkspace();
    mkdirSync(join(workspace, 'src'));
    const request = vi.fn();
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());
    const commands = [
      'ls -la src',
      'cat src/app.ts',
      'head -n 10 src/app.ts',
      'tail -n 10 src/app.ts',
      'wc -l src/app.ts',
      'stat src/app.ts',
      'file src/app.ts',
      'du src',
      'node --version',
      'python3 -V',
      'go version',
      'git remote',
      'git tag --list',
      'git stash list',
      'git ls-tree HEAD -- src',
      'git cat-file -t HEAD',
      'git describe --always HEAD',
      'git merge-base HEAD HEAD~1',
    ];

    for (const [index, command] of commands.entries()) {
      await expect(
        judgeBash(judge, `perm-inspection-${index}`, command, workspace)
      ).resolves.toEqual({ decision: 'allow', reason: 'Safe local command.' });
    }
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    'git config --list',
    'git config --show-origin --list',
    'git config --get remote.origin.url',
    'git config --get-urlmatch http https://github.com',
    'git remote -v',
    'git remote --verbose',
    'git remote get-url origin',
  ])('requires manual approval for host Git metadata: %s', async (command) => {
    const { workspace } = createTemporaryWorkspace();
    const request = vi.fn();
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());

    await expect(
      judgeBash(judge, `perm-sensitive-git-${command}`, command, workspace)
    ).resolves.toEqual({
      decision: 'ask',
      reason: 'Command may expose data outside the workspace.',
    });
    expect(request).not.toHaveBeenCalled();
  });

  it('requires manual approval for cmd environment expansion on Windows', async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const { workspace } = createTemporaryWorkspace();
      const request = vi.fn();
      const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());

      for (const command of [
        'cat %USERPROFILE%\\.ssh\\id_rsa',
        'cat %TEMP%\\outside.txt',
        'cat !USERPROFILE!\\.ssh\\id_rsa',
      ]) {
        await expect(
          judgeBash(judge, `perm-windows-expansion-${command}`, command, workspace)
        ).resolves.toEqual({
          decision: 'ask',
          reason: 'Command may expose data outside the workspace.',
        });
      }
      expect(request).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, 'platform', {
        value: originalPlatform,
        configurable: true,
      });
    }
  });

  it.each([
    ['unverified command wrapper', 'rtk git status --short'],
    ['outside read', 'cat /etc/hosts'],
    ['recursive symlink traversal', 'ls -RL src'],
    ['du symlink traversal', 'du -aL src'],
    ['wc external file list', 'wc --files0-from=src/paths.list'],
    ['follow output', 'tail -f src/app.ts'],
    ['file compilation', 'file --compile'],
    ['external file list', 'du --files0-from=/etc/hosts'],
    ['package mutation', 'npm version patch'],
    ['Git text conversion', 'git diff --textconv'],
    ['Git remote mutation', 'git remote add origin https://example.com/repo.git'],
    ['Git tag mutation', 'git tag v1.0.0'],
    ['Git stash mutation', 'git stash pop'],
    ['Git branch mutation', 'git branch new-branch'],
  ])('defers unsafe inspection form %s to the model judge', async (_case, command) => {
    const { workspace } = createTemporaryWorkspace();
    mkdirSync(join(workspace, 'src'));
    const request = createAskJudgeRequest();
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());

    await expect(judgeBash(judge, `perm-unsafe-${_case}`, command, workspace)).resolves.toEqual({
      decision: 'ask',
      reason: 'Needs user review.',
    });
    expect(request).toHaveBeenCalledWith('POST', '/session', expect.any(Object), {
      directory: workspace,
    });
  });

  it('does not locally allow conflicting command metadata', async () => {
    const { workspace } = createTemporaryWorkspace();
    const request = createAskJudgeRequest();
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());

    await expect(
      judge.judge(
        {
          permission: {
            id: 'perm-conflicting-command',
            type: 'bash',
            sessionID: 'session-1',
            title: 'bash pwd',
            metadata: { command: 'pwd', cmd: 'rm -rf src' },
          },
        },
        workspace
      )
    ).resolves.toEqual({ decision: 'ask', reason: 'Needs user review.' });
    expect(request).toHaveBeenCalledWith('POST', '/session', expect.any(Object), {
      directory: workspace,
    });
  });

  it.each([
    ['outside operand', 'git diff --no-index src/app.ts /etc/hosts'],
    ['quoted flag', 'git diff "--no-index" src/app.ts /etc/hosts'],
    ['ANSI-C quoted flag', "git diff $'--no-index' src/app.ts /etc/hosts"],
    ['escaped flag', 'git diff --no\\-index src/app.ts /etc/hosts'],
    ['reversed operands', 'git diff --no-index /etc/hosts src/app.ts'],
    ['option separator', 'git diff --no-index -- src/app.ts /etc/hosts'],
    ['relative escape', 'git diff --no-index src/app.ts src/../../outside.ts'],
    ['git -C', 'git -C nested diff --no-index app.ts ../../outside.ts'],
  ])('does not locally allow git diff --no-index with %s', async (_case, command) => {
    const { workspace } = createTemporaryWorkspace();
    mkdirSync(join(workspace, 'nested'));
    const request = createAskJudgeRequest();
    const judge = createWorkspaceJudge(request, workspace);

    await expect(judgeBash(judge, `perm-${_case}`, command, workspace)).resolves.toEqual({
      decision: 'ask',
      reason: 'Needs user review.',
    });
    expect(request).toHaveBeenCalledWith('POST', '/session', expect.any(Object), {
      directory: workspace,
    });
  });

  it.each([
    ['absolute operands', 'git diff /dev/null /etc/hosts'],
    ['quoted absolute operands', 'git diff "/dev/null" "/etc/hosts"'],
    ['reversed operands', 'git diff /etc/hosts /dev/null'],
    ['option separator', 'git diff -- /dev/null /etc/hosts'],
    ['relative escapes', 'git diff ../outside-one ../outside-two'],
    ['home expansion', 'git diff src/app.ts ~/outside-file'],
    ['git -C', 'git -C nested diff /dev/null ../../outside.ts'],
  ])('does not locally allow implicit git diff no-index mode with %s', async (_case, command) => {
    const { workspace } = createTemporaryWorkspace();
    mkdirSync(join(workspace, 'nested'));
    const request = createAskJudgeRequest();
    const judge = createWorkspaceJudge(request, workspace);

    await expect(judgeBash(judge, `perm-implicit-${_case}`, command, workspace)).resolves.toEqual({
      decision: 'ask',
      reason: 'Needs user review.',
    });
    expect(request).toHaveBeenCalledWith('POST', '/session', expect.any(Object), {
      directory: workspace,
    });
  });

  it.each([
    ['semicolon', 'git status; pwd'],
    ['pipe', 'git status | cat'],
    ['input redirection', 'git diff < /etc/hosts'],
    ['output redirection', 'git diff > /tmp/diff.patch'],
    ['command substitution', 'git diff $(pwd)'],
  ])('does not locally allow shell commands containing %s', async (_case, command) => {
    const { workspace } = createTemporaryWorkspace();
    const request = createAskJudgeRequest();
    const judge = createWorkspaceJudge(request, workspace);

    await expect(judgeBash(judge, `perm-shell-${_case}`, command, workspace)).resolves.toEqual({
      decision: 'ask',
      reason: 'Needs user review.',
    });
    expect(request).toHaveBeenCalledWith('POST', '/session', expect.any(Object), {
      directory: workspace,
    });
  });

  it('defers arbitrary npm scripts and executable version commands to the judge', async () => {
    const request = createAskJudgeRequest();
    const judge = createWorkspaceJudge(request, '/repo');

    for (const permission of [
      {
        id: 'perm-npm',
        type: 'bash',
        sessionID: 'session-1',
        title: 'bash npm run project-defined-script',
      },
      {
        id: 'perm-version',
        type: 'bash',
        sessionID: 'session-1',
        title: 'bash ./project-defined-tool --version',
      },
    ]) {
      await expect(judge.judge({ permission })).resolves.toEqual({
        decision: 'ask',
        reason: 'Needs user review.',
      });
    }

    expect(
      request.mock.calls.filter(([method, path]) => method === 'POST' && path === '/session')
    ).toHaveLength(2);
  });

  it('does not locally allow git -C outside the canonical workspace', async () => {
    const { root, workspace } = createTemporaryWorkspace();
    const outside = join(root, 'outside');
    const linkedOutside = join(workspace, 'linked-outside');
    mkdirSync(outside);
    symlinkSync(outside, linkedOutside, process.platform === 'win32' ? 'junction' : 'dir');
    const request = createAskJudgeRequest();
    const judge = createWorkspaceJudge(request, workspace);

    for (const [id, directory] of [
      ['perm-external-git', outside],
      ['perm-symlinked-external-git', linkedOutside],
    ]) {
      await expect(
        judge.judge(
          {
            permission: {
              id,
              type: 'bash',
              sessionID: 'session-1',
              title: `bash git -C "${directory}" status --short`,
            },
          },
          workspace
        )
      ).resolves.toEqual({ decision: 'ask', reason: 'Needs user review.' });
    }
    expect(request).toHaveBeenCalledWith('POST', '/session', expect.any(Object), {
      directory: workspace,
    });
  });

  it('defers backslash git -C paths even when the host reports Windows', async () => {
    const { workspace } = createTemporaryWorkspace();
    mkdirSync(join(workspace, 'packages\\core'), { recursive: true });
    const request = createAskJudgeRequest();
    const judge = createWorkspaceJudge(request, workspace);
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });

    try {
      await expect(
        judge.judge(
          {
            permission: {
              id: 'perm-native-backslash-git',
              type: 'bash',
              sessionID: 'session-1',
              title: 'bash git -C "packages\\core" status --short',
            },
          },
          workspace
        )
      ).resolves.toEqual({ decision: 'ask', reason: 'Needs user review.' });
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform });
    }

    expect(request).toHaveBeenCalledWith('POST', '/session', expect.any(Object), {
      directory: workspace,
    });
  });

  it('does not locally allow new files through a symlink outside the workspace', async () => {
    const { root, workspace } = createTemporaryWorkspace({ git: true });
    const outside = join(root, 'outside');
    const linkedDirectory = join(workspace, 'linked');
    mkdirSync(outside);
    symlinkSync(outside, linkedDirectory, process.platform === 'win32' ? 'junction' : 'dir');
    const request = createAskJudgeRequest();
    const judge = createWorkspaceJudge(request, workspace);

    await expect(
      judge.judge(
        {
          permission: {
            id: 'perm-symlink-escape',
            type: 'edit',
            sessionID: 'session-1',
            title: 'edit linked/new-file.ts',
            metadata: { filepath: join(linkedDirectory, 'new-file.ts') },
          },
        },
        workspace
      )
    ).resolves.toEqual({ decision: 'ask', reason: 'Needs user review.' });
    expect(request).toHaveBeenCalledWith('POST', '/session', expect.any(Object), {
      directory: workspace,
    });
  });

  it.each([
    [
      'chained local bash commands',
      'node --version',
      ['node --version && rm -rf dist', 'rm -rf dist && node --version'],
    ],
    [
      'chained git commands with unsafe segments',
      'git status --short',
      ['git status --short && git reset --hard', 'git reset --hard && git status --short'],
    ],
    [
      'git inspection commands with write-capable flags',
      'git diff',
      ['git diff --output=/tmp/diff.patch'],
    ],
  ])('does not locally allow %s', async (_case, safeCommand, unsafeCommands) => {
    const { workspace } = createTemporaryWorkspace();
    const judge = createWorkspaceJudge(createAskJudgeRequest(), workspace);

    await expect(judgeBash(judge, 'perm-safe', safeCommand, workspace)).resolves.toEqual({
      decision: 'allow',
      reason: 'Safe local command.',
    });
    for (const command of unsafeCommands) {
      await expect(judgeBash(judge, 'perm-unsafe', command, workspace)).resolves.toEqual({
        decision: 'ask',
        reason: 'Needs user review.',
      });
    }
  });

  it.each([
    ['quoted output option', 'git diff "--output=/tmp/patch"'],
    ['concatenated output option', 'git diff --out"put"=/tmp/patch'],
    ['empty-quoted output option', "git diff --out''put=/tmp/patch"],
    ['escaped output option', 'git diff --out\\put=/tmp/patch'],
    ['quoted ext-diff option', 'git diff "--ext-diff"'],
    ['concatenated ext-diff option', 'git diff --ext"-"diff'],
    ['empty-quoted ext-diff option', "git diff --ext''-diff"],
    ['escaped ext-diff option', 'git diff --ext\\-diff'],
  ])('does not locally allow a reconstructed %s', async (_case, command) => {
    const { workspace } = createTemporaryWorkspace();
    const request = createAskJudgeRequest();
    const judge = createWorkspaceJudge(request, workspace);

    await expect(
      judgeBash(judge, `perm-reconstructed-${_case}`, command, workspace)
    ).resolves.toEqual({ decision: 'ask', reason: 'Needs user review.' });
    expect(request).toHaveBeenCalledWith('POST', '/session', expect.any(Object), {
      directory: workspace,
    });
  });

  it('asks without calling OpenCode when permission context is incomplete', async () => {
    const request = vi.fn();
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());

    await expect(
      judge.judge({
        permission: { id: 'perm-1', type: 'bash', sessionID: 'session-1', title: 'Run' },
      })
    ).resolves.toEqual({
      decision: 'ask',
      reason: 'Permission request lacks enough detail to judge safely.',
    });
    await expect(
      judge.judge({
        permission: { id: 'perm-2', type: 'bash', sessionID: 'session-1', title: 'bash' },
      })
    ).resolves.toEqual({
      decision: 'ask',
      reason: 'Permission request lacks enough detail to judge safely.',
    });
    expect(request).not.toHaveBeenCalled();
  });

  it('uses the VS Code model setting and keeps the deleted session hidden', async () => {
    const hiddenSessions = new HiddenSessionManager();
    let judgeMessageBody: { system?: string } | undefined;
    const { request } = createJudgeServer({
      config: { small_model: 'openai/gpt-5-mini' },
      reply: (_sessionID, body) => {
        judgeMessageBody = body as { system?: string };
        return {
          ...structuredOutputReply({ decision: 'allow', reason: 'Model-reviewed command.' }),
          parts: [],
          body,
        };
      },
    });
    const judge = new AutoApproveJudge(
      { request } as never,
      hiddenSessions,
      async () => false,
      () => 'openai/gpt-5-mini'
    );

    const result = await judge.judge({
      permission: {
        id: 'perm-1',
        type: 'bash',
        sessionID: 'session-1',
        title: 'Run command: npm version patch',
      },
      model: { providerID: 'openai', modelID: 'gpt-5' },
      approvedReferences: [{ type: 'bash', title: 'bash git status --short', response: 'once' }],
    });

    expect(result).toEqual({
      decision: 'allow',
      reason: 'Model-reviewed command.',
      reviewerModel: { providerID: 'openai', modelID: 'gpt-5-mini' },
    });
    expect(hiddenSessions.isHidden('judge-session-1')).toBe(true);
    hiddenSessions.observeEvent({
      type: 'session.updated',
      properties: { info: { id: 'judge-session-1', title: 'Queued helper update' } },
    });
    expect(hiddenSessions.isHidden('judge-session-1')).toBe(true);
    hiddenSessions.observeEvent({
      type: 'session.deleted',
      properties: { info: { id: 'judge-session-1' } },
    });
    expect(hiddenSessions.isHidden('judge-session-1')).toBe(false);
    expect(request).toHaveBeenCalledWith('POST', '/session', {
      title: 'Varro permission judge: perm-1',
      parentID: 'session-1',
      metadata: { varroInternal: 'permission-judge' },
      permission: expect.any(Array),
    });
    expect(request).toHaveBeenCalledWith(
      'POST',
      '/session/judge-session-1/message',
      expect.objectContaining({
        model: { providerID: 'openai', modelID: 'gpt-5-mini' },
        system: expect.stringContaining(
          'An always decision records the user preference to allow materially similar or narrower non-destructive actions'
        ),
        format: expect.objectContaining({ type: 'json_schema' }),
        parts: [
          expect.objectContaining({
            text: expect.stringContaining('priorUserDecisions'),
          }),
        ],
      })
    );
    expect(request).toHaveBeenCalledWith('DELETE', '/session/judge-session-1');
    expect(request).not.toHaveBeenCalledWith('GET', '/config');
    expect(judgeMessageBody?.system).toContain(
      'OpenCode, not the model provider, defines and executes its built-in tools'
    );
    expect(judgeMessageBody?.system).toContain(
      '`todowrite` only manages the coding session task list'
    );
    expect(judgeMessageBody?.system).toContain(
      '`*` is a catch-all for that permission, not a shell glob'
    );
    expect(judgeMessageBody?.system).toContain(
      'Unknown custom or MCP tools can have arbitrary side effects'
    );
    expect(judgeMessageBody?.system).toContain(
      '`opencode_api` calls the OpenCode server API, and `opencode_session_*` acts on OpenCode sessions'
    );
  });

  it('gives the chat judge the same prior-rejection policy and the rejection feedback', async () => {
    let body: { system?: string; parts?: { text?: string }[] } | undefined;
    const { request } = createJudgeServer({
      reply: (_sessionID, payload) => {
        body = payload as typeof body;
        return structuredOutputReply({ decision: 'ask', reason: 'Needs review.' });
      },
    });
    const judge = new AutoApproveJudge(
      { request } as never,
      new HiddenSessionManager(),
      async () => false,
      () => 'openai/gpt-5-mini'
    );

    await judge.judge({
      permission: {
        id: 'perm-1',
        type: 'bash',
        sessionID: 'session-1',
        title: 'Run command: npm version patch',
        metadata: { command: 'npm version patch' },
      },
      approvedReferences: [
        {
          type: 'bash',
          title: 'Run command: npm version major',
          response: 'reject',
          feedback: 'Bump the patch version instead.',
        },
      ],
    });

    expect(body?.system).toContain(`Return reject only when ${PRIOR_REJECTION_RETRY_CONDITION}.`);
    expect(body?.system).toContain(PRIOR_REJECTION_ALTERNATIVE_RULE);
    expect(body?.system).toContain(PRIOR_REJECTION_FEEDBACK_RULE);
    expect(body?.system).toContain(PRIOR_DECISIONS_EVIDENCE);
    expect(body?.system).not.toMatch(/materially equivalent/i);
    expect(body?.parts?.[0]?.text).toContain('"feedback": "Bump the patch version instead."');
    expect(body?.parts?.[0]?.text).toContain(
      'Only the response and feedback fields of priorUserDecisions come from the user.'
    );
  });

  it('prefers GPT Luna from a connected provider when small_model is absent', async () => {
    let messageBody: Record<string, unknown> | undefined;
    const isOpenAIPro = vi.fn(() => Promise.resolve(false));
    const { request } = createJudgeServer({
      providers: {
        providers: [
          {
            id: 'openai',
            models: {
              'gpt-5.6-luna': { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna' },
            },
          },
          {
            id: 'anthropic',
            models: { opus: { id: 'opus', name: 'Claude Opus' } },
          },
        ],
      },
      reply: (_sessionID, body) => {
        messageBody = body as Record<string, unknown>;
        return structuredReply({ decision: 'ask', reason: 'Needs user review.' });
      },
    });
    const judge = new AutoApproveJudge(
      { request } as never,
      new HiddenSessionManager(),
      isOpenAIPro
    );

    await judge.judge({
      permission: cargoBuildPermission('perm-luna'),
      model: { providerID: 'anthropic', modelID: 'opus', variant: 'high' },
    });

    expect(messageBody?.model).toEqual({ providerID: 'openai', modelID: 'gpt-5.6-luna' });
    expect(messageBody).not.toHaveProperty('variant');
    expect(isOpenAIPro).not.toHaveBeenCalled();
  });

  it('prefers OpenAI GPT Luna Fast for a Pro plan', async () => {
    let messageBody: Record<string, unknown> | undefined;
    const isOpenAIPro = vi.fn(() => Promise.resolve(true));
    const { request } = createJudgeServer({
      providers: {
        providers: [
          {
            id: 'openai',
            models: {
              'gpt-5.6-luna': { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna' },
              'gpt-5.6-luna-fast': {
                id: 'gpt-5.6-luna-fast',
                name: 'GPT-5.6 Luna Fast',
              },
            },
          },
        ],
      },
      reply: (_sessionID, body) => {
        messageBody = body as Record<string, unknown>;
        return structuredReply({ decision: 'ask', reason: 'Needs user review.' });
      },
    });
    const judge = new AutoApproveJudge(
      { request } as never,
      new HiddenSessionManager(),
      isOpenAIPro
    );

    await judge.judge({ permission: cargoBuildPermission('perm-luna-fast') });

    expect(messageBody?.model).toEqual({
      providerID: 'openai',
      modelID: 'gpt-5.6-luna-fast',
    });
    expect(isOpenAIPro).toHaveBeenCalledOnce();
  });

  it('uses the request model with low reasoning when GPT Luna is unavailable', async () => {
    let messageBody: Record<string, unknown> | undefined;
    const { request } = createJudgeServer({
      providers: {
        providers: [
          {
            id: 'anthropic',
            models: {
              opus: {
                id: 'opus',
                name: 'Claude Opus',
                variants: {
                  high: { reasoningEffort: 'high' },
                  low: { reasoningEffort: 'low' },
                },
              },
            },
          },
        ],
      },
      reply: (_sessionID, body) => {
        messageBody = body as Record<string, unknown>;
        return structuredReply({ decision: 'ask', reason: 'Needs user review.' });
      },
    });
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());

    await judge.judge({
      permission: cargoBuildPermission('perm-fallback'),
      model: { providerID: 'anthropic', modelID: 'opus', variant: 'high' },
    });

    expect(messageBody?.model).toEqual({ providerID: 'anthropic', modelID: 'opus' });
    expect(messageBody?.variant).toBe('low');
  });

  it.each(['false response', 'rejected request'] as const)(
    'keeps a judge helper session hidden after a %s deletion',
    async (failure) => {
      const hiddenSessions = new HiddenSessionManager();
      const { request } = createJudgeServer({
        sessionID: () => 'judge-session-failed-delete',
        reply: () => structuredReply({ decision: 'ask', reason: 'Needs user review.' }),
        deleted: () => {
          if (failure === 'rejected request') throw new Error('delete failed');
          return false;
        },
      });
      const judge = new AutoApproveJudge({ request } as never, hiddenSessions);

      await judge.judge({ permission: cargoBuildPermission('perm-failed-delete') });

      expect(hiddenSessions.isHidden('judge-session-failed-delete')).toBe(true);
    }
  );

  it('allows only the StructuredOutput synthetic tool in deny-all judge sessions', async () => {
    const { request, sessionBodies } = createJudgeServer({
      reply: () => structuredReply({ decision: 'ask', reason: 'Needs user review.' }),
    });
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());

    await judge.judge({ permission: cargoBuildPermission('perm-structured-permission') });
    const permissionRules = (sessionBodies[0] as { permission: PermissionRule[] }).permission;

    expect(resolveToolAction(permissionRules, 'StructuredOutput')).toBe('allow');
    expect(resolveToolAction(permissionRules, 'unknown_custom_tool')).toBe('deny');
    expect(permissionRules.at(-1)).toEqual({
      permission: 'StructuredOutput',
      pattern: '*',
      action: 'allow',
    });
  });

  it('reads structured judge output from current OpenCode responses', async () => {
    const { request } = createJudgeServer({
      reply: () =>
        structuredReply({
          decision: 'allow',
          reason: 'Current field.',
          actionSummary: 'Run local build.',
        }),
    });
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());

    await expect(
      judge.judge({ permission: cargoBuildPermission('perm-structured') })
    ).resolves.toEqual({
      decision: 'allow',
      reason: 'Current field.',
      actionSummary: 'Run local build',
    });
  });

  it('reuses an allow verdict for an identical permission without a second judge session', async () => {
    const { request, sessions } = createJudgeServer({
      sessionID: numberedSession,
      reply: () =>
        structuredOutputReply({
          decision: 'allow',
          reason: 'Local build.',
          actionSummary: 'Build the project',
        }),
    });
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());

    await expect(judge.judge({ permission: cargoBuildPermission('perm-1') })).resolves.toEqual({
      decision: 'allow',
      reason: 'Local build.',
      actionSummary: 'Build the project',
    });
    await expect(judge.judge({ permission: cargoBuildPermission('perm-2') })).resolves.toEqual({
      decision: 'allow',
      reason: 'Local build.',
      actionSummary: 'Build the project',
    });
    expect(sessions).toHaveLength(1);
  });

  it('returns and reuses a reject verdict for an identical permission', async () => {
    let messageBody: Record<string, unknown> | undefined;
    const { request, sessions } = createJudgeServer({
      sessionID: numberedSession,
      reply: (_sessionID, body) => {
        messageBody = body as Record<string, unknown>;
        return structuredOutputReply({ decision: 'reject', reason: 'Previously denied.' });
      },
    });
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());
    const approvedReferences = [
      { type: 'bash', title: 'bash npm publish', response: 'reject' as const },
    ];
    const permission = {
      id: 'perm-1',
      type: 'bash',
      sessionID: 'session-1',
      title: 'Run command: npm publish',
      metadata: { command: 'npm publish' },
    };

    await expect(judge.judge({ permission, approvedReferences })).resolves.toEqual({
      decision: 'reject',
      reason: 'Previously denied.',
    });
    await expect(
      judge.judge({ permission: { ...permission, id: 'perm-2' }, approvedReferences })
    ).resolves.toEqual({ decision: 'reject', reason: 'Previously denied.' });

    expect(sessions).toHaveLength(1);
    expect(messageBody).toEqual(
      expect.objectContaining({
        format: expect.objectContaining({
          schema: expect.objectContaining({
            properties: expect.objectContaining({
              decision: expect.objectContaining({ enum: ['allow', 'reject', 'ask'] }),
              actionSummary: expect.objectContaining({ maxLength: 80 }),
            }),
            required: ['decision', 'reason', 'actionSummary'],
          }),
        }),
        parts: [expect.objectContaining({ text: expect.stringContaining('"response": "reject"') })],
      })
    );
  });

  it('does not cache an allow verdict that arrives after the judge times out', async () => {
    vi.useFakeTimers();
    try {
      const lateResponse = deferred<JudgeMessageResponse>();
      const { request, sessions } = createJudgeServer({
        sessionID: numberedSession,
        reply: (sessionID) =>
          sessionID === 'judge-session-1'
            ? lateResponse.promise
            : structuredReply({ decision: 'ask', reason: 'Second judge.' }),
      });
      const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());

      const timedOut = judge.judge({ permission: cargoBuildPermission('perm-timeout-1') });
      for (let index = 0; index < 10; index += 1) await Promise.resolve();
      expect(request).toHaveBeenCalledWith(
        'POST',
        '/session/judge-session-1/message',
        expect.anything()
      );

      await vi.advanceTimersByTimeAsync(20_000);
      await expect(timedOut).resolves.toEqual({
        decision: 'ask',
        reason: 'Judge failed; asking user.',
      });

      lateResponse.resolve({
        info: { structured: { decision: 'allow', reason: 'Late allow.' } },
      });
      for (let index = 0; index < 10; index += 1) await Promise.resolve();
      expect(request).toHaveBeenCalledWith('DELETE', '/session/judge-session-1');

      await expect(
        judge.judge({ permission: cargoBuildPermission('perm-timeout-2') })
      ).resolves.toEqual({ decision: 'ask', reason: 'Second judge.' });
      expect(sessions).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not reuse an allow verdict across workspace contexts', async () => {
    const { root, workspace } = createTemporaryWorkspace();
    const otherWorkspace = join(root, 'other-workspace');
    mkdirSync(otherWorkspace);
    const { request, sessions } = createJudgeServer({
      sessionID: numberedSession,
      reply: () => structuredReply({ decision: 'allow', reason: 'Local build.' }),
    });
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());

    await judge.judge({ permission: cargoBuildPermission('perm-workspace-1') }, workspace);
    await judge.judge({ permission: cargoBuildPermission('perm-workspace-2') }, otherWorkspace);

    expect(sessions).toHaveLength(2);
  });

  it('does not reuse an allow verdict across resolved model contexts', async () => {
    let configuredModel = 'openai/model-one';
    const messageModels: unknown[] = [];
    const { request, sessions } = createJudgeServer({
      config: null,
      sessionID: numberedSession,
      reply: (_sessionID, body) => {
        messageModels.push((body as { model?: unknown }).model);
        return structuredReply({ decision: 'allow', reason: 'Local build.' });
      },
    });
    const judge = new AutoApproveJudge(
      { request } as never,
      new HiddenSessionManager(),
      async () => false,
      () => configuredModel
    );

    await expect(
      judge.judge({ permission: cargoBuildPermission('perm-model-1') })
    ).resolves.toMatchObject({ reviewerModel: { providerID: 'openai', modelID: 'model-one' } });
    configuredModel = 'openai/model-two';
    await judge.judge({ permission: cargoBuildPermission('perm-model-2') });

    expect(sessions).toHaveLength(2);
    expect(messageModels).toEqual([
      { providerID: 'openai', modelID: 'model-one' },
      { providerID: 'openai', modelID: 'model-two' },
    ]);
  });

  it('does not reuse an allow verdict when permission metadata changes', async () => {
    const { request, sessions } = createJudgeServer({
      sessionID: numberedSession,
      reply: () => structuredOutputReply({ decision: 'allow', reason: 'Safe fetch.' }),
    });
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());
    const permission = {
      id: 'perm-1',
      type: 'documentation_lookup',
      sessionID: 'session-1',
      title: 'Search documentation',
      metadata: { query: 'one' },
    };

    await judge.judge({ permission });
    await judge.judge({
      permission: {
        ...permission,
        id: 'perm-2',
        metadata: { query: 'two' },
      },
    });

    expect(sessions).toHaveLength(2);
  });

  it('does not reuse ask verdicts or allow verdicts across different prior approvals', async () => {
    let decision: 'allow' | 'ask' = 'ask';
    const { request, sessions } = createJudgeServer({
      sessionID: numberedSession,
      reply: () => structuredOutputReply({ decision, reason: 'Judged.' }),
    });
    const judge = new AutoApproveJudge({ request } as never, new HiddenSessionManager());
    const permission = {
      id: 'perm-1',
      type: 'bash',
      sessionID: 'session-1',
      title: 'Run command: npm install left-pad',
      metadata: { command: 'npm install left-pad' },
    };

    await expect(judge.judge({ permission })).resolves.toEqual({
      decision: 'ask',
      reason: 'Judged.',
    });
    await expect(judge.judge({ permission })).resolves.toEqual({
      decision: 'ask',
      reason: 'Judged.',
    });
    expect(sessions).toHaveLength(2);

    decision = 'allow';
    await expect(judge.judge({ permission })).resolves.toEqual({
      decision: 'allow',
      reason: 'Judged.',
    });
    await expect(
      judge.judge({
        permission,
        approvedReferences: [{ type: 'bash', title: 'bash npm ci', response: 'once' }],
      })
    ).resolves.toEqual({ decision: 'allow', reason: 'Judged.' });
    expect(sessions).toHaveLength(4);
  });

  it('writes an audit line for every configured, local, reviewed and cached decision', async () => {
    mocks.logger.info.mockClear();
    const { workspace } = createTemporaryWorkspace({ git: true });
    const filePath = join(workspace, 'src', 'app.ts');
    const verdicts = [
      { decision: 'allow', reason: 'Local build.' },
      { decision: 'ask', reason: 'Publishes a package.' },
    ];
    const { request } = createJudgeServer({
      config: { permissions: [{ action: 'deploy', resource: '*', effect: 'deny' }] },
      reply: () => structuredReply(verdicts.shift()!),
    });
    const judge = new AutoApproveJudge({ request, apiVersion: 2 }, new HiddenSessionManager());

    for (const permission of [
      { id: 'perm-deploy', type: 'deploy', sessionID: 'session-1', pattern: ['*'] },
      { id: 'perm-edit', type: 'edit', sessionID: 'session-2', metadata: { filepath: filePath } },
      { ...cargoBuildPermission('perm-build'), sessionID: 'session-3' },
      { ...cargoBuildPermission('perm-build-again'), sessionID: 'session-4' },
      {
        id: 'perm-npm',
        type: 'bash',
        sessionID: 'session-5',
        metadata: { command: 'npm publish' },
      },
    ])
      await judge.judge({ permission }, workspace);

    const lines = mocks.logger.info.mock.calls.map(([line]) => String(line));
    expect(lines.filter((line) => line.startsWith('[auto-approve] '))).toEqual([
      expect.stringContaining('reject (configured-rule) deploy "deploy" session=session-1'),
      expect.stringContaining(`allow (local-rule) edit "${filePath}" session=session-2`),
      expect.stringContaining('allow (judge) bash "cargo build" session=session-3'),
      expect.stringContaining('allow (cache) bash "cargo build" session=session-4'),
      expect.stringContaining('ask (judge) bash "npm publish" session=session-5'),
    ]);
  });
});
