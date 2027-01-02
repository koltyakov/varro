/* oxlint-disable anti-slop/no-module-mocking -- Tests exercise HTTP boundaries with deterministic wire responses and typed fixture assertions. */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type {
  FormInfo,
  IntegrationInfo,
  ModelInfo,
  SessionMessageAssistant,
  SessionMessageUser,
  SessionInfo,
} from '@opencode/client';
import { OpenCodeStartupOutput, openCodeApiVersion } from '../../opencode-connection';
import {
  projectV2Message,
  projectV2Model,
  projectV2Permission,
  projectV2Form,
  v2Action,
  v2Rules,
} from './projection';
import { projectV2Event } from './events';
import { OpenCodeV2Adapter } from './adapter';
import { findProviderLimitAdapter } from '../../provider-limits/index';
import { OpenCodeV2SessionState } from './session-state';
import { OpenCodeTransport } from '../../open-code-transport';
import { getSessionPermissionRulesForMode } from '../../../shared/permission-rules';
import { asRecord } from '../../../shared/type-utils';
import type { UnknownRecord } from '../../../shared/type-utils';
import { parseServerEvent } from '../../../shared/protocol';
import { parseHealthResponse } from '../../../shared/health';
import { isPermissionRejectedToolError } from '../../../shared/error-classification';
import { normalizeRecycleBinSession } from '../../../shared/recycle-bin';
import { formatSkillAttachment } from '../../../shared/skill-reference';
import { pastedTextDataUrl } from '../../../shared/pasted-text';
import { appendPromptTextAttachments } from '../../../shared/prompt-text-attachments';
import { nativePdfFixture } from '../../../shared/native-pdf.test-support';
import { deferred } from '../../rest-proxy.test-support';

vi.mock('../../logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
afterEach(() => vi.unstubAllGlobals());

type ConnectRoute = 'oauth' | 'key' | 'external';
type ConnectResponse = { data: { attemptID: string } } | null;

/**
 * Serves one integration's catalog records and answers its exact `connect/<route>` requests.
 * Anything else throws, as the hand-written fixtures did.
 */
function integrationWire(
  integration: { id: string },
  connect: Partial<Record<ConnectRoute, ConnectResponse>>,
  provider: { integrationID?: string } = {}
) {
  return vi.fn(async (_method: string, path: string) => {
    if (path === '/api/provider') return { data: [] };
    if (path === '/api/integration') return { data: [integration] };
    if (path === `/api/provider/${integration.id}`) return { data: provider };
    if (path === `/api/integration/${integration.id}`) return { data: integration };
    for (const [route, response] of Object.entries(connect))
      if (path === `/api/integration/${integration.id}/connect/${route}`) return response;
    throw new Error(`Unexpected request: ${path}`);
  });
}

/** Answers the native provider, model and config catalogs, with no integrations. */
function catalogAdapter(catalog: { providers?: unknown[]; models?: unknown[]; config: unknown }) {
  return new OpenCodeV2Adapter(async (_method, path) => {
    if (path === '/api/provider') return { data: catalog.providers ?? [] };
    if (path === '/api/model') return { data: catalog.models ?? [] };
    if (path === '/api/integration') return { data: [] };
    if (path === '/api/config') return catalog.config;
    throw new Error(`Unexpected request: ${path}`);
  });
}

function stoppedTransport(
  options: Partial<ConstructorParameters<typeof OpenCodeTransport>[0]> = {}
) {
  return new OpenCodeTransport({
    getUrl: () => 'http://localhost:4096',
    getWorkspaceCwd: () => undefined,
    getStatus: () => ({ state: 'stopped' }),
    isDisposing: () => false,
    updateEventStreamState: () => {},
    emitEvent: () => {},
    ...options,
  });
}

/** An isolated annotation directory under the AI test-data root, removed after the test. */
async function annotationDirectory(prefix: string) {
  const parent = resolve('artifacts/ai-test-data');
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, prefix));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

describe('configured permission ordering', () => {
  it('preserves permissions from every document in priority order, including agent rules', async () => {
    const globalRule = { action: 'shell', resource: 'git *', effect: 'allow' };
    const projectRule = { action: 'shell', resource: 'git push*', effect: 'deny' };
    const globalAgentRule = { action: 'shell', resource: 'git reset*', effect: 'ask' };
    const projectAgentRule = { action: 'edit', resource: '*', effect: 'deny' };
    const adapter = new OpenCodeV2Adapter(async () => [
      {
        info: {
          permissions: [globalRule],
          agents: { build: { permissions: [globalAgentRule] } },
        },
      },
      {
        info: {
          permissions: [projectRule],
          agents: { build: { permissions: [projectAgentRule] } },
        },
      },
    ]);
    expect(await adapter.request('GET', '/config', undefined)).toMatchObject({
      permissions: [globalRule, projectRule],
      permission: [
        { permission: 'bash', pattern: 'git *', action: 'allow' },
        { permission: 'bash', pattern: 'git push*', action: 'deny' },
      ],
      agents: { build: { permissions: [globalAgentRule, projectAgentRule] } },
    });
  });
});

describe('project-scoped session catalog', () => {
  it.each([
    ['server.connected', {}, true],
    ['session.created', { sessionID: 'ses_1' }, true],
    ['session.forked', { sessionID: 'ses_1' }, true],
    ['session.deleted', { sessionID: 'ses_1' }, true],
    ['session.moved', { sessionID: 'ses_1' }, true],
    ['session.archived', { sessionID: 'ses_1' }, true],
    ['session.text.delta', { sessionID: 'ses_1' }, false],
    ['session.execution.started', { sessionID: 'ses_1' }, false],
  ])('%s changes the session list revision: %#', (type, data, changes) => {
    const adapter = new OpenCodeV2Adapter(vi.fn());
    const before = adapter.sessionListRevision;
    adapter.observe(type, data);
    expect(adapter.sessionListRevision !== before).toBe(changes);
  });

  it('filters Worktree history on the server without resolving a location per page', async () => {
    const wire = vi.fn(async () => ({ data: [], cursor: { next: 'next' } }));
    const adapter = new OpenCodeV2Adapter(wire);
    const responseBudget = { bytes: 12345 };
    await expect(
      adapter.request(
        'GET',
        '/experimental/session?roots=true&limit=250&archived=true',
        undefined,
        {
          unscoped: true,
          sessionProjectID: 'project/1',
          captureNextCursor: true,
          responseBudget,
        }
      )
    ).resolves.toEqual({ data: [], nextCursor: 'next' });
    expect(wire).toHaveBeenCalledExactlyOnceWith(
      'GET',
      '/api/session?limit=250&project=project%2F1&parentID=null',
      undefined,
      expect.objectContaining({ unscoped: true, responseBudget })
    );
  });
  it('projects directory pages without looking up annotations or locations', async () => {
    const wire = vi.fn(async () => ({
      data: [
        {
          id: 'ses_1',
          projectID: 'project',
          location: { directory: '/repo/app' },
          title: 'Private',
        },
      ],
      cursor: { next: 'more' },
    }));
    const adapter = new OpenCodeV2Adapter(wire);
    expect(
      await adapter.request('GET', '/experimental/session?roots=true&limit=250', undefined, {
        unscoped: true,
        sessionDirectoriesOnly: true,
        captureNextCursor: true,
      })
    ).toEqual({
      data: [{ id: 'ses_1', projectID: 'project', directory: '/repo/app' }],
      nextCursor: undefined,
    });
    expect(wire).toHaveBeenCalledExactlyOnceWith(
      'GET',
      '/api/session?limit=250&parentID=null',
      undefined,
      expect.objectContaining({ unscoped: true })
    );
  });

  it('ends a short scope page but keeps the cursor when filtering empties a full page', async () => {
    const adapter = new OpenCodeV2Adapter(async () => ({
      data: [{ id: 'ses_1', location: { directory: '/elsewhere' } }],
      cursor: { next: 'last-row' },
    }));
    const page = (limit: number) =>
      adapter.request('GET', `/experimental/session?limit=${limit}`, undefined, {
        unscoped: true,
        sessionDirectoryFilter: () => false,
        captureNextCursor: true,
      });
    await expect(page(1)).resolves.toEqual({ data: [], nextCursor: 'last-row' });
    await expect(page(2)).resolves.toEqual({ data: [], nextCursor: undefined });
  });

  it('loads sessions from the Git project across its worktrees', async () => {
    const wire = vi.fn(async (_method: string, path: string) => {
      if (path === '/api/location?location%5Bdirectory%5D=%2Frepo')
        return { directory: '/repo', project: { id: 'project-1', directory: '/repo' } };
      if (path === '/api/session?limit=10&project=project-1') return { data: [] };
      throw new Error(`Unexpected request: ${path}`);
    });
    const adapter = new OpenCodeV2Adapter(wire);

    expect(
      await adapter.request('GET', '/session?scope=project&limit=10', undefined, {
        directory: '/repo',
      })
    ).toEqual([]);
    expect(wire).toHaveBeenCalledWith(
      'GET',
      '/api/session?limit=10&project=project-1',
      undefined,
      expect.objectContaining({ unscoped: true })
    );
  });
});

describe('saved project worktree inventory', () => {
  it('reads the native bare worktree inventory without loading a destination location', async () => {
    const worktrees = [{ directory: '/worktrees/feature', strategy: 'git' }];
    const wire = vi.fn(async () => worktrees);
    const adapter = new OpenCodeV2Adapter(wire);
    expect(
      await adapter.request('GET', '/experimental/worktree?projectID=project%2F1', undefined, {
        directory: '/repo',
      })
    ).toEqual(worktrees);
    expect(wire).toHaveBeenCalledExactlyOnceWith(
      'GET',
      '/api/worktree?projectID=project%2F1',
      undefined,
      expect.objectContaining({ unscoped: true })
    );
  });

  it('reads the native bare project list without requiring a data envelope or location', async () => {
    const projects = [{ id: 'project-1', canonical: '/repo', vcs: 'git', sandboxes: [] }];
    const wire = vi.fn(async () => projects);
    const adapter = new OpenCodeV2Adapter(wire);
    expect(await adapter.request('GET', '/project', undefined, { directory: '/repo' })).toEqual(
      projects
    );
    expect(wire).toHaveBeenCalledExactlyOnceWith(
      'GET',
      '/api/project',
      undefined,
      expect.objectContaining({ unscoped: true })
    );
  });

  it('requires an explicit project ID before reading worktree inventory', async () => {
    const wire = vi.fn();
    const adapter = new OpenCodeV2Adapter(wire);
    await expect(adapter.request('GET', '/experimental/worktree', undefined)).rejects.toThrow(
      'Worktree inventory requires a project ID'
    );
    expect(wire).not.toHaveBeenCalled();
  });

  it('removes a saved worktree without forcing through the native worktree API', async () => {
    const wire = vi.fn(async () => undefined);
    const adapter = new OpenCodeV2Adapter(wire);
    await expect(
      adapter.request(
        'DELETE',
        '/experimental/worktree?projectID=project%2F1',
        { directory: '/worktrees/feature' },
        { directory: '/repo' }
      )
    ).resolves.toBe(true);
    expect(wire).toHaveBeenCalledExactlyOnceWith(
      'DELETE',
      '/api/worktree',
      { projectID: 'project/1', directory: '/worktrees/feature', force: false },
      expect.objectContaining({ unscoped: true })
    );
  });

  it('refreshes saved worktrees through the native worktree API', async () => {
    const wire = vi.fn(async () => undefined);
    const adapter = new OpenCodeV2Adapter(wire);
    await expect(
      adapter.request(
        'POST',
        '/experimental/worktree/refresh?projectID=project%2F1',
        { projectID: 'project/1' },
        { directory: '/repo' }
      )
    ).resolves.toBe(true);
    expect(wire).toHaveBeenCalledExactlyOnceWith(
      'POST',
      '/api/worktree/refresh',
      { projectID: 'project/1' },
      expect.objectContaining({ unscoped: true })
    );
  });
});

describe('native session forms', () => {
  const form: FormInfo = {
    id: 'frm_fixture',
    sessionID: 'ses_child',
    title: 'Native form',
    metadata: { source: 'fixture', tool: { messageID: 'msg_tool', id: 'call_tool' } },
    fields: [
      { key: 'proxy', type: 'boolean', required: true, default: false },
      {
        key: 'url',
        type: 'string',
        required: true,
        format: 'uri',
        when: [{ key: 'proxy', op: 'eq', value: true }],
      },
      { key: 'count', type: 'integer', minimum: 0, maximum: 10 },
      {
        key: 'region',
        type: 'string',
        options: [
          { value: 'a', label: 'Same' },
          { value: 'b', label: 'Same' },
        ],
      },
      { key: 'external', type: 'external', url: 'https://example.test/setup' },
    ],
  };

  it('projects snapshots and ask events identically without losing native metadata', async () => {
    const adapter = new OpenCodeV2Adapter(async () => ({ data: [form] }));
    expect(await adapter.request('GET', '/question', undefined)).toEqual([projectV2Form(form)]);
    expect(projectV2Event({ type: 'form.created', data: { form } })).toMatchObject([
      { type: 'question.asked', properties: projectV2Form(form) },
    ]);
    expect(projectV2Form(form)).toMatchObject({
      kind: 'native-form',
      form,
      tool: { messageID: 'msg_tool', callID: 'call_tool' },
    });
  });
  it('routes typed keyed values to the owning child session without reconstructing absent fields', async () => {
    const wire = vi.fn(async () => ({ data: [form] }));
    const adapter = new OpenCodeV2Adapter(wire);
    const answer = { proxy: false, count: 0, region: 'b', external: true };
    await adapter.request('POST', '/question/frm_fixture/reply', {
      kind: 'native-form',
      sessionID: form.sessionID,
      answer,
    });
    expect(wire).toHaveBeenLastCalledWith(
      'POST',
      '/api/session/ses_child/form/frm_fixture/reply',
      { answer },
      expect.anything()
    );
  });
  it('leaves location-owned MCP forms out of session snapshots and events without resolving them', async () => {
    const globalForm: FormInfo = { ...form, id: 'frm_global', sessionID: 'global' };
    const wire = vi.fn(async (_method: string) => ({ data: [globalForm, form] }));
    const adapter = new OpenCodeV2Adapter(wire);

    adapter.observe('form.created', { form: globalForm });
    expect(await adapter.request('GET', '/question', undefined)).toEqual([projectV2Form(form)]);
    expect(projectV2Event({ type: 'form.created', data: { form: globalForm } })).toEqual([]);
    for (const type of ['form.replied', 'form.cancelled']) {
      expect(
        projectV2Event({ type, data: { id: globalForm.id, sessionID: globalForm.sessionID } })
      ).toEqual([]);
    }
    await expect(adapter.request('POST', '/question/frm_global/reject', undefined)).rejects.toThrow(
      'OpenCode question is no longer pending'
    );
    expect(wire.mock.calls.every((call) => call[0] === 'GET')).toBe(true);
  });
  it.each([
    { answers: [['No']] },
    { kind: 'native-form', sessionID: 'ses_other', answer: {} },
    { kind: 'native-form', sessionID: 'ses_child', answer: { count: NaN } },
    { kind: 'native-form', sessionID: 'ses_child', answer: { count: null } },
  ])('rejects unsafe or obsolete reply envelopes: %j', async (input) => {
    const wire = vi.fn(async (_method: string) => ({ data: [form] }));
    const adapter = new OpenCodeV2Adapter(wire);
    await expect(adapter.request('POST', '/question/frm_fixture/reply', input)).rejects.toThrow(
      'keyed, typed answers'
    );
    expect(wire.mock.calls.every((call) => call[0] === 'GET')).toBe(true);
  });
  it('keeps the native request cached and retryable after a validation failure', async () => {
    let fail = true;
    const wire = vi.fn(async (method: string) => {
      if (method === 'GET') return { data: [form] };
      if (fail) throw new Error('400 Missing required form field: proxy');
      return {};
    });
    const adapter = new OpenCodeV2Adapter(wire);
    const input = {
      kind: 'native-form',
      sessionID: form.sessionID,
      answer: { proxy: false, external: true },
    };
    await expect(adapter.request('POST', '/question/frm_fixture/reply', input)).rejects.toThrow(
      'Missing required'
    );
    fail = false;
    await expect(adapter.request('POST', '/question/frm_fixture/reply', input)).resolves.toBe(true);
    expect(wire.mock.calls.filter((call) => call[0] === 'GET')).toHaveLength(1);
  });
  it('does not send overlapping native replies or cancellation from multiple views', async () => {
    let acknowledge!: () => void;
    const wire = vi.fn(async (method: string) => {
      if (method === 'GET') return { data: [form] };
      await new Promise<void>((done) => {
        acknowledge = done;
      });
      return {};
    });
    const adapter = new OpenCodeV2Adapter(wire);
    await adapter.request('GET', '/question', undefined);
    const reply = {
      kind: 'native-form',
      sessionID: form.sessionID,
      answer: { proxy: false, external: true },
    };
    const pending = adapter.request('POST', '/question/frm_fixture/reply', reply);
    await expect(adapter.request('POST', '/question/frm_fixture/reply', reply)).rejects.toThrow(
      'already in progress'
    );
    await expect(
      adapter.request('POST', '/question/frm_fixture/reject', undefined)
    ).rejects.toThrow('already in progress');
    expect(wire.mock.calls.filter((call) => call[0] !== 'GET')).toHaveLength(1);
    acknowledge();
    await pending;
  });

  it('does not forward answer values in resolution events', () => {
    const events = projectV2Event({
      type: 'form.replied',
      data: { id: form.id, sessionID: form.sessionID, answer: { secret: 'sensitive' } },
    });
    expect(events).toMatchObject([
      { type: 'question.replied', properties: { requestID: form.id, sessionID: form.sessionID } },
    ]);
    expect(JSON.stringify(events)).not.toContain('sensitive');
  });
});

describe('v2 Windows location paths', () => {
  it.each([
    ['c:\\Users\\Andrew\\Repo', 'C:\\Users\\Andrew\\Repo'],
    ['d:/Projects/Repo', 'D:/Projects/Repo'],
    ['C:\\Repo', 'C:\\Repo'],
    ['/workspaces/repo', '/workspaces/repo'],
    ['\\\\server\\share\\Repo', '\\\\server\\share\\Repo'],
    ['c:relative', 'c:relative'],
  ])('sends %s as %s in location queries', async (directory, expected) => {
    const targets: string[] = [];
    const adapter = new OpenCodeV2Adapter(async (_method, path) => {
      targets.push(path);
      return {};
    });
    for (const path of ['/path', `/path?directory=${encodeURIComponent(directory)}`]) {
      await adapter.request('GET', path, undefined, { directory });
      const target = new URL(targets.at(-1) ?? '', 'http://localhost');
      expect(target.searchParams.get('location[directory]')).toBe(expected);
    }
  });
});

describe('v2 prompt delivery', () => {
  it.each(['steer', 'queue'])(
    'preserves exact PDF bytes and media order with %s delivery',
    async (delivery) => {
      const pdf = nativePdfFixture();
      const wire = vi.fn<ConstructorParameters<typeof OpenCodeV2Adapter>[0]>(
        async (_method, path) => ({
          data: path.startsWith('/api/model?')
            ? [{ providerID: 'fixture', id: 'pdf', capabilities: { input: ['text', 'pdf'] } }]
            : { id: 'ses_pdf' },
        })
      );
      await new OpenCodeV2Adapter(wire).request(
        'POST',
        '/session/ses_pdf/prompt_async',
        {
          model: { providerID: 'fixture', modelID: 'pdf' },
          delivery,
          parts: [
            { type: 'text', text: 'Inspect the attachment.' },
            {
              type: 'file',
              mime: 'image/png',
              filename: 'first.png',
              url: 'data:image/png;base64,AA==',
            },
            { type: 'file', mime: pdf.mime, filename: pdf.filename, url: pdf.url },
            {
              type: 'file',
              mime: 'text/plain',
              filename: 'last.txt',
              url: 'data:text/plain;base64,bGFzdA==',
            },
          ],
        },
        { directory: '/repo' }
      );
      expect(wire).toHaveBeenLastCalledWith(
        'POST',
        '/api/session/ses_pdf/prompt',
        expect.objectContaining({
          delivery,
          files: [
            { uri: 'data:image/png;base64,AA==', name: 'first.png' },
            { uri: pdf.url, name: pdf.filename },
            { uri: 'data:text/plain;base64,bGFzdA==', name: 'last.txt' },
          ],
        }),
        expect.anything()
      );
    }
  );

  it.each([undefined, ['text']])(
    'rejects PDF input before any mutation when native capability is %j',
    async (input) => {
      const pdf = nativePdfFixture();
      const wire = vi.fn<ConstructorParameters<typeof OpenCodeV2Adapter>[0]>(async () => ({
        data: [{ providerID: 'fixture', id: 'pdf', capabilities: { input } }],
      }));
      const adapter = new OpenCodeV2Adapter(wire);
      await expect(
        adapter.request('POST', '/session/ses_pdf/prompt_async', {
          model: { providerID: 'fixture', modelID: 'pdf' },
          parts: [{ type: 'file', mime: pdf.mime, filename: pdf.filename, url: pdf.url }],
        })
      ).rejects.toThrow(input ? 'does not support PDF input' : 'PDF input support is unknown');
      expect(wire.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    }
  );

  it('does not replay an admitted PDF after a provider rejection', async () => {
    const pdf = nativePdfFixture();
    const wire = vi.fn<ConstructorParameters<typeof OpenCodeV2Adapter>[0]>(async (method, path) => {
      if (method === 'GET' && path === '/api/model')
        return { data: [{ providerID: 'fixture', id: 'pdf', capabilities: { input: ['pdf'] } }] };
      if (path.endsWith('/wait')) throw new Error('Provider rejected PDF');
      return { data: { id: 'ses_pdf' } };
    });
    await expect(
      new OpenCodeV2Adapter(wire).request('POST', '/session/ses_pdf/prompt', {
        model: { providerID: 'fixture', modelID: 'pdf' },
        parts: [{ type: 'file', mime: pdf.mime, filename: pdf.filename, url: pdf.url }],
      })
    ).rejects.toThrow('Provider rejected PDF');
    expect(
      wire.mock.calls.filter(([, path]) => path === '/api/session/ses_pdf/prompt')
    ).toHaveLength(1);
  });

  it('rejects malformed PDF bytes, one-shot media and unverified command routing without mutations', async () => {
    const pdf = nativePdfFixture();
    const wire = vi.fn();
    const adapter = new OpenCodeV2Adapter(wire);
    await expect(
      adapter.request('POST', '/session/ses_pdf/prompt_async', {
        parts: [
          {
            type: 'file',
            mime: pdf.mime,
            filename: pdf.filename,
            url: 'data:application/pdf;base64,bm90IGEgcGRm',
          },
        ],
      })
    ).rejects.toThrow('Invalid PDF');
    await expect(
      adapter.request('POST', '/session/ses_pdf/message', {
        system: 'Reply briefly',
        parts: [{ type: 'file', mime: pdf.mime, filename: pdf.filename, url: pdf.url }],
      })
    ).rejects.toThrow('one-shot generation');
    await expect(
      adapter.request('POST', '/session/ses_pdf/command', {
        command: 'review',
        parts: [{ type: 'file', mime: pdf.mime, filename: pdf.filename, url: pdf.url }],
      })
    ).rejects.toThrow('cannot be verified for configured commands');
    expect(wire).not.toHaveBeenCalled();
  });

  it('reports unavailable backend PDF capability without submitting or mutating the session', async () => {
    const pdf = nativePdfFixture();
    const wire = vi.fn<ConstructorParameters<typeof OpenCodeV2Adapter>[0]>(async () => {
      throw new Error('404 native catalog unavailable');
    });
    await expect(
      new OpenCodeV2Adapter(wire).request('POST', '/session/ses_pdf/prompt_async', {
        model: { providerID: 'fixture', modelID: 'pdf' },
        parts: [{ type: 'file', mime: pdf.mime, filename: pdf.filename, url: pdf.url }],
      })
    ).rejects.toThrow('Cannot verify PDF input support from the backend model catalog');
    expect(wire.mock.calls.every(([method]) => method === 'GET')).toBe(true);
  });

  it.each(['steer', 'queue'])(
    'sends selected skills as native attachments with %s delivery',
    async (delivery) => {
      const wire = vi.fn(async () => ({ data: { id: 'ses_skills' } }));
      const adapter = new OpenCodeV2Adapter(wire);
      const text = 'Use $[control] and $[code-review]. Again $[control].';
      await adapter.request('POST', '/session/ses_skills/prompt_async', {
        parts: [
          { type: 'text', text },
          { type: 'text', text: formatSkillAttachment('control') },
          { type: 'text', text: formatSkillAttachment('code-review') },
          { type: 'text', text: formatSkillAttachment('control') },
          { type: 'text', text: '[Attached file: README.md]' },
          { type: 'file', url: 'data:image/png;base64,aGVsbG8=', filename: 'image.png' },
          { type: 'agent', name: 'explore' },
        ],
        delivery,
        noReply: true,
      });
      expect(wire).toHaveBeenLastCalledWith(
        'POST',
        '/api/session/ses_skills/prompt',
        expect.objectContaining({
          text: `${text}\n[Attached file: README.md]`,
          skills: [{ id: 'control' }, { id: 'code-review' }],
          files: [{ uri: 'data:image/png;base64,aGVsbG8=', name: 'image.png' }],
          agents: [{ name: 'explore' }],
          delivery,
          resume: false,
        }),
        expect.anything()
      );
      expect(wire).toHaveBeenCalledTimes(2);
    }
  );

  it('sends pasted text and annotations inside the prompt so compaction keeps them', async () => {
    const wire = vi.fn(async () => ({ data: { id: 'ses_paste' } }));
    const adapter = new OpenCodeV2Adapter(wire);
    const annotation = 'Chat annotation\n\nSelected text:\n> passage\n\nComment:\nКак так?';
    await adapter.request('POST', '/session/ses_paste/prompt_async', {
      parts: [
        { type: 'text', text: 'Check @annotation-a781acb7.txt' },
        {
          type: 'file',
          mime: 'text/plain',
          filename: 'annotation-a781acb7.txt',
          url: pastedTextDataUrl(annotation),
        },
        {
          type: 'file',
          mime: 'image/png',
          url: 'data:image/png;base64,aGVsbG8=',
          filename: 'a.png',
        },
      ],
      noReply: true,
    });
    expect(wire).toHaveBeenLastCalledWith(
      'POST',
      '/api/session/ses_paste/prompt',
      expect.objectContaining({
        text: appendPromptTextAttachments('Check @annotation-a781acb7.txt', [
          { name: 'annotation-a781acb7.txt', text: annotation },
        ]),
        files: [{ uri: 'data:image/png;base64,aGVsbG8=', name: 'a.png' }],
      }),
      expect.anything()
    );
  });

  it('projects prompt text attachments back to file parts', () => {
    const annotation = 'Chat annotation\n\nSelected text:\n> passage\n\nComment:\nnote';
    const user: SessionMessageUser = {
      id: 'msg_paste',
      type: 'user',
      text: appendPromptTextAttachments('Check @annotation-a781acb7.txt', [
        { name: 'annotation-a781acb7.txt', text: annotation },
      ]),
      time: { created: 1 },
      files: [{ data: 'aGVsbG8=', mime: 'image/png', name: 'a.png', source: { type: 'inline' } }],
      agents: [{ name: 'explore' }],
    };
    const projected = projectV2Message(user, 'ses_paste');
    expect(projected.parts).toMatchObject([
      { id: 'msg_paste:content:0', type: 'text', text: 'Check @annotation-a781acb7.txt' },
      { id: 'msg_paste:content:1', type: 'file', filename: 'a.png' },
      {
        id: 'msg_paste:content:2',
        type: 'file',
        mime: 'text/plain',
        filename: 'annotation-a781acb7.txt',
        url: pastedTextDataUrl(annotation),
      },
      { id: 'msg_paste:content:3', type: 'agent', name: 'explore' },
    ]);
  });

  it('keeps unbacked skill markers and attachment examples as plain text', async () => {
    const wire = vi.fn(async () => ({ data: { id: 'ses_skills' } }));
    const adapter = new OpenCodeV2Adapter(wire);
    const text = `Example: ${formatSkillAttachment('control')}\nUnbacked $[code-review]`;
    await adapter.request('POST', '/session/ses_skills/prompt_async', {
      parts: [{ type: 'text', text }],
    });
    expect(wire).toHaveBeenLastCalledWith(
      'POST',
      '/api/session/ses_skills/prompt',
      expect.objectContaining({ text, skills: undefined }),
      expect.anything()
    );
  });

  it('resumes existing steering without touching queued input on 2.6.4', async () => {
    const wire = vi.fn(async (method: string) =>
      method === 'GET'
        ? {
            data: [
              { id: 'msg_queue', type: 'user', delivery: 'queue' },
              { id: 'msg_steer', type: 'user', delivery: 'steer' },
            ],
          }
        : undefined
    );
    const adapter = new OpenCodeV2Adapter(wire);
    adapter.setServerVersion('2.6.4');
    await expect(
      adapter.request('POST', '/session/ses_resume/resume-steering', undefined)
    ).resolves.toBe(true);
    expect(wire).toHaveBeenCalledTimes(2);
    expect(wire).toHaveBeenNthCalledWith(
      1,
      'GET',
      '/api/session/ses_resume/inbox',
      undefined,
      expect.anything()
    );
    expect(wire).toHaveBeenNthCalledWith(
      2,
      'POST',
      '/api/session/ses_resume/interrupt?resume=true',
      {},
      expect.anything()
    );
  });

  it.each(['2.6.5', '2.7.0', undefined])(
    'leaves steering and queued prompts pending when separate resume is unsafe on %s',
    async (version) => {
      const wire = vi.fn(async () => ({
        data: [
          { id: 'msg_steer', type: 'user', delivery: 'steer' },
          { id: 'msg_queue', type: 'user', delivery: 'queue' },
        ],
      }));
      const adapter = new OpenCodeV2Adapter(wire);
      adapter.setServerVersion(version);
      await expect(
        adapter.request('POST', '/session/ses_resume/resume-steering', undefined)
      ).rejects.toThrow('Cannot resume steering separately');
      expect(wire).toHaveBeenCalledExactlyOnceWith(
        'GET',
        '/api/session/ses_resume/inbox',
        undefined,
        expect.anything()
      );
    }
  );

  it('does not resume queued input when steering was already delivered', async () => {
    const wire = vi.fn(async () => ({
      data: [{ id: 'msg_queue', type: 'user', delivery: 'queue' }],
    }));
    const adapter = new OpenCodeV2Adapter(wire);
    await expect(
      adapter.request('POST', '/session/ses_resume/resume-steering', undefined)
    ).resolves.toBe(false);
    expect(wire).toHaveBeenCalledTimes(1);
  });

  it('surfaces a rejected steering resume without dropping the inbox item', async () => {
    const wire = vi.fn(async (method: string) => {
      if (method === 'GET') return { data: [{ id: 'msg_steer', type: 'user', delivery: 'steer' }] };
      throw new Error('Resume failed');
    });
    const adapter = new OpenCodeV2Adapter(wire);
    await expect(
      adapter.request('POST', '/session/ses_resume/resume-steering', undefined)
    ).rejects.toThrow('Resume failed');
    expect(wire).toHaveBeenCalledTimes(2);
  });

  it.each(['', 'Review src/'])(
    'attaches a skill command by ID to its prompt with arguments %j',
    async (argumentsText) => {
      const calls: Array<{ path: string; body: unknown }> = [];
      const adapter = new OpenCodeV2Adapter(async (_method, path, body) => {
        calls.push({ path, body });
        if (path.startsWith('/api/command')) return { data: [] };
        if (path.startsWith('/api/skill'))
          return { data: [{ id: 'code-review', name: 'Code Review' }] };
        return { data: { id: 'ses_skill' } };
      });
      await expect(
        adapter.request('POST', '/session/ses_skill/command', {
          command: 'code-review',
          arguments: argumentsText,
        })
      ).resolves.toBeUndefined();
      expect(calls.some((call) => call.path === '/api/experimental/session/ses_skill/skill')).toBe(
        false
      );
      expect(calls.some((call) => call.path === '/api/session/ses_skill/command')).toBe(false);
      const prompts = calls.filter((call) => call.path === '/api/session/ses_skill/prompt');
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.body).toMatchObject({
        text: argumentsText,
        skills: [{ id: 'code-review' }],
      });
    }
  );

  it('returns no transcript message for an admitted slash command', async () => {
    const wire = vi.fn(async (_method: string, path: string) => ({
      data: path.startsWith('/api/command')
        ? [{ name: 'inspect' }]
        : { id: 'msg_pending', type: 'user', delivery: 'steer' },
    }));
    const adapter = new OpenCodeV2Adapter(wire);
    await expect(
      adapter.request('POST', '/session/ses_command/command', {
        command: 'inspect',
        arguments: 'src/',
      })
    ).resolves.toBeUndefined();
    expect(wire).toHaveBeenLastCalledWith(
      'POST',
      '/api/session/ses_command/command',
      expect.objectContaining({ name: 'inspect', text: 'src/' }),
      expect.anything()
    );
  });

  it.each([
    { providerID: '', modelID: '' },
    { providerID: 'fixture', modelID: '' },
    { providerID: '', modelID: 'selected' },
  ])('keeps the session model when a prompt names an incomplete one: %j', async (model) => {
    const wire = vi.fn(async () => ({ data: {} }));
    await new OpenCodeV2Adapter(wire).request('POST', '/session/ses_retry/prompt_async', {
      messageID: 'msg_retry',
      model,
      parts: [{ type: 'text', text: 'Try again' }],
    });
    expect(wire).not.toHaveBeenCalledWith(
      'POST',
      '/api/session/ses_retry/model',
      expect.anything(),
      expect.anything()
    );
    expect(wire).toHaveBeenCalledWith(
      'POST',
      '/api/session/ses_retry/prompt',
      expect.objectContaining({ id: 'msg_retry', text: 'Try again' }),
      expect.anything()
    );
  });

  it('selects the requested model before compacting', async () => {
    const wire = vi.fn(async () => ({}));
    const adapter = new OpenCodeV2Adapter(wire);
    expect(
      await adapter.request('POST', '/session/ses_compact/summarize', {
        providerID: 'fixture',
        modelID: 'selected',
      })
    ).toBe(true);
    expect(wire.mock.calls).toEqual([
      [
        'POST',
        '/api/session/ses_compact/model',
        { model: { providerID: 'fixture', id: 'selected' } },
        expect.anything(),
      ],
      ['POST', '/api/session/ses_compact/compact', {}, expect.anything()],
    ]);
  });

  it('does not compact with the previous model when selecting a model fails', async () => {
    const wire = vi.fn(async () => {
      throw new Error('Model unavailable');
    });
    const adapter = new OpenCodeV2Adapter(wire);
    await expect(
      adapter.request('POST', '/session/ses_compact/summarize', {
        providerID: 'fixture',
        modelID: 'missing',
      })
    ).rejects.toThrow('Model unavailable');
    expect(wire).toHaveBeenCalledOnce();
  });

  it.each([undefined, 0, 1000])('uses the provider request start timestamp %s', (started) => {
    expect(
      projectV2Event({
        id: 'evt_started',
        type: 'session.step.started',
        created: 2000,
        data: { sessionID: 'ses_one', assistantMessageID: 'msg_one', started },
      })
    ).toMatchObject([
      { type: 'session.next.step.started', properties: { timestamp: started ?? 2000 } },
    ]);
  });

  it.each([
    [undefined, 'steer'],
    ['steer', 'steer'],
    ['queue', 'queue'],
  ])('maps %s delivery to %s', async (delivery, expected) => {
    const wire = vi.fn(async () => ({ data: { id: 'ses_delivery' } }));
    const adapter = new OpenCodeV2Adapter(wire);
    await adapter.request('POST', '/session/ses_delivery/prompt_async', {
      delivery,
      parts: [{ type: 'text', text: 'Create a plan' }],
    });
    expect(wire).toHaveBeenLastCalledWith(
      'POST',
      '/api/session/ses_delivery/prompt',
      expect.objectContaining({ text: 'Create a plan', delivery: expected }),
      expect.anything()
    );
  });
});

describe('Stop during native admission', () => {
  it('interrupts synchronous prompts before /wait finishes', async () => {
    const waiting = deferred<void>();
    const interrupted = deferred<void>();
    const adapter = new OpenCodeV2Adapter(async (_method, path) => {
      if (path.endsWith('/wait')) {
        waiting.resolve();
        await interrupted.promise;
        throw new Error('interrupted');
      }
      if (path.endsWith('/interrupt?resume=false')) interrupted.resolve();
      return { data: { id: 'one' } };
    });
    const send = adapter.request('POST', '/session/one/prompt', {});
    const result = expect(send).rejects.toThrow('interrupted');
    await waiting.promise;
    await adapter.request('POST', '/session/one/abort', {});
    await result;
  });

  it('shares interrupt failure across double Stop and releases the next send', async () => {
    const calls: string[] = [];
    const adapter = new OpenCodeV2Adapter(async (method, path) => {
      if (method === 'POST') calls.push(path);
      if (path.endsWith('/interrupt?resume=false')) throw new Error('offline');
      return { data: { id: 'one' } };
    });
    const stop = () => adapter.request('POST', '/session/one/abort', {});
    const both = [stop(), stop()];
    const next = adapter.request('POST', '/session/one/prompt_async', {});
    await Promise.all(both.map((request) => expect(request).rejects.toThrow('offline')));
    await next;
    expect(calls).toEqual(['/api/session/one/interrupt?resume=false', '/api/session/one/prompt']);
  });
  it('uses matching delivery to interrupt even when the POST response hangs', async () => {
    const posted = deferred<void>();
    const reply = deferred<void>();
    const interrupt = vi.fn();
    const adapter = new OpenCodeV2Adapter(async (_method, path) => {
      if (path.endsWith('/prompt')) {
        posted.resolve();
        await reply.promise;
      }
      if (path.endsWith('/interrupt?resume=false')) interrupt();
      return { data: { id: 'one' } };
    });
    const send = adapter.request('POST', '/session/one/prompt_async', { messageID: 'msg_first' });
    await posted.promise;
    const stop = adapter.request('POST', '/session/one/abort', {});
    adapter.observe('session.inbox.delivered', { sessionID: 'one', inboxID: 'msg_other' });
    await new Promise((done) => setImmediate(done));
    expect(interrupt).not.toHaveBeenCalled();
    adapter.observe('session.inbox.delivered', { sessionID: 'one', inboxID: 'msg_first' });
    await stop;
    expect(interrupt).toHaveBeenCalledOnce();
    reply.resolve();
    await send;
  });
  it.each(['prompt_async', 'command', 'steer', 'queue'])(
    'withholds %s still preparing when stopped',
    async (kind) => {
      const preparing = deferred<void>();
      const release = deferred<void>();
      const calls: string[] = [];
      const adapter = new OpenCodeV2Adapter(async (method, path) => {
        if (method === 'GET' && path === '/api/session/one') {
          preparing.resolve();
          await release.promise;
        }
        if (method === 'POST') calls.push(path);
        if (path === '/api/command') return { data: [{ name: 'test' }] };
        return { data: { id: 'one' } };
      });
      const send = adapter.request(
        'POST',
        `/session/one/${kind === 'command' ? 'command' : 'prompt_async'}`,
        { command: 'test', delivery: kind }
      );
      await preparing.promise;
      const stop = adapter.request('POST', '/session/one/abort', {});
      release.resolve();
      await stop;
      await expect(send).rejects.toThrow(/stopped/i);
      expect(calls).toEqual(['/api/session/one/interrupt?resume=false']);
    }
  );

  it('orders a double Stop between an in-flight admission and an immediate new send', async () => {
    const admitted = deferred<void>();
    const interrupted = deferred<void>();
    const calls: string[] = [];
    const adapter = new OpenCodeV2Adapter(async (method, path, body) => {
      if (method === 'POST' && path.endsWith('/prompt')) {
        const text = String(asRecord(body)?.text);
        calls.push(text);
        if (text === 'P') await admitted.promise;
      }
      if (path.endsWith('/interrupt?resume=false')) {
        calls.push('stop');
        await interrupted.promise;
      }
      return { data: { id: 'one' } };
    });
    const send = (text: string, id = 'one') =>
      adapter.request('POST', `/session/${id}/prompt_async`, { parts: [{ type: 'text', text }] });
    const p = send('P');
    await vi.waitFor(() => expect(calls).toEqual(['P']));
    const stop = () => adapter.request('POST', '/session/one/abort', {});
    const pending = [stop(), stop(), send('R')];
    await send('other', 'two');
    expect(calls).toEqual(['P', 'other']);
    admitted.resolve();
    await p;
    await vi.waitFor(() => expect(calls).toEqual(['P', 'other', 'stop']));
    interrupted.resolve();
    await Promise.all(pending);
    expect(calls).toEqual(['P', 'other', 'stop', 'R']);
  });
});

describe('v2 session system instructions', () => {
  it.each(['prompt_async', 'prompt', 'message', 'command'])(
    'saves updated workspace instructions before submitting %s',
    async (action) => {
      const calls: Array<{ method: string; path: string; body: unknown }> = [];
      const adapter = new OpenCodeV2Adapter(async (method, path, body) => {
        calls.push({ method, path, body });
        if (path.startsWith('/api/command')) return { data: [{ name: 'review' }] };
        return { data: { id: 'ses_workspace' } };
      });
      // The message route with a system prompt is reserved for one-shot generation.
      if (action === 'message') {
        await adapter.request('POST', '/session/ses_workspace/message', {
          system: 'Generate a title',
          parts: [{ type: 'text', text: 'Title this session' }],
        });
        expect(calls).toEqual([
          {
            method: 'POST',
            path: '/api/session/ses_workspace/generate',
            body: { prompt: 'Generate a title\n\nTitle this session' },
          },
        ]);
        return;
      }
      for (const system of ['Workspace roots: /repo-a, /repo-b', 'Workspace roots: /repo-b']) {
        calls.length = 0;
        await adapter.request('POST', `/session/ses_workspace/${action}`, {
          system,
          command: 'review',
          noReply: true,
          parts: [{ type: 'text', text: 'What folders are in the workspace?' }],
        });
        expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
          'GET /api/session/ses_workspace',
          'PUT /api/experimental/session/ses_workspace/instructions/entries/varro.system',
          ...(action === 'command' ? ['GET /api/command'] : []),
          `POST /api/session/ses_workspace/${action === 'command' ? 'command' : 'prompt'}`,
        ]);
        expect(calls[1]?.body).toEqual({ value: system });
        expect(calls.at(-1)?.body).toMatchObject({ text: 'What folders are in the workspace?' });
      }
    }
  );

  it('does not submit a prompt when saving its instructions fails', async () => {
    const wire = vi.fn(async (method: string) => {
      if (method === 'PUT') throw new Error('Instruction update failed');
      return { data: { id: 'ses_workspace' } };
    });
    const adapter = new OpenCodeV2Adapter(wire);
    await expect(
      adapter.request('POST', '/session/ses_workspace/prompt_async', {
        system: 'Workspace roots: /repo-a, /repo-b',
        parts: [{ type: 'text', text: 'List the workspace roots' }],
      })
    ).rejects.toThrow('Instruction update failed');
    expect(wire.mock.calls.map(([method]) => method)).toEqual(['GET', 'PUT']);
  });
});

describe('v2 authentication fields', () => {
  it.each([
    { type: 'boolean', value: 'yes' },
    { type: 'number', value: '' },
    { type: 'number', value: 'not-a-number' },
    { type: 'number', value: 'Infinity' },
    { type: 'integer', value: '1.5' },
  ])(
    'rejects invalid $type answers before starting authentication: $value',
    async ({ type, value }) => {
      const wire = vi.fn(async (_method: string, path: string) => {
        if (path === '/api/provider/fixture') return { data: {} };
        if (path === '/api/integration/fixture')
          return {
            data: {
              methods: [
                {
                  type: 'oauth',
                  id: 'login',
                  form: [{ key: 'setting', type }],
                },
              ],
            },
          };
        throw new Error(`Unexpected request: ${path}`);
      });
      const adapter = new OpenCodeV2Adapter(wire);
      await expect(
        adapter.request('POST', '/provider/fixture/oauth/authorize', {
          method: 0,
          inputs: { setting: value },
        })
      ).rejects.toThrow(`Invalid ${type} answer for setting`);
      expect(wire.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    }
  );

  it('supplies hidden API-key defaults when the dialog has no visible form inputs', async () => {
    const wire = vi.fn(async (_method: string, path: string) => {
      if (path === '/api/provider/fixture') return { data: {} };
      if (path === '/api/integration/fixture')
        return {
          data: {
            methods: [
              {
                type: 'key',
                form: [
                  { key: 'server', type: 'string', hidden: true, default: 'https://example.test' },
                ],
              },
            ],
          },
        };
      if (path.endsWith('/connect/key')) return null;
      throw new Error(`Unexpected request: ${path}`);
    });
    await new OpenCodeV2Adapter(wire).request('PUT', '/auth/fixture', {
      type: 'api',
      key: 'fixture-key',
    });
    expect(wire).toHaveBeenLastCalledWith(
      'POST',
      '/api/integration/fixture/connect/key',
      {
        key: 'fixture-key',
        answer: { server: 'https://example.test' },
      },
      expect.anything()
    );
  });

  it.each(['oauth', 'key', 'external'])(
    'preserves scalar defaults and typed %s answers',
    async (type) => {
      const integration = {
        id: 'fixture',
        methods: [
          {
            id: 'login',
            type,
            label: 'Sign in',
            form: [
              { key: 'enabled', type: 'boolean', default: false, required: true },
              { key: 'count', type: 'integer', default: 0 },
              { key: 'ratio', type: 'number' },
              {
                key: 'server',
                type: 'string',
                default: 'https://example.test',
                placeholder: 'Server URL',
              },
              {
                key: 'internal',
                type: 'string',
                hidden: true,
                default: 'internal-default',
                when: [{ key: 'enabled', op: 'eq', value: false }],
              },
              {
                key: 'inactive',
                type: 'string',
                hidden: true,
                default: 'omit',
                when: [{ key: 'enabled', op: 'eq', value: true }],
              },
            ],
          },
        ],
      };
      const wire = integrationWire(integration, {
        oauth: { data: { attemptID: 'attempt' } },
        key: null,
        external: null,
      });
      const adapter = new OpenCodeV2Adapter(wire);
      expect(await adapter.request('GET', '/provider/auth', undefined)).toMatchObject({
        fixture: [
          {
            prompts: [
              {
                key: 'enabled',
                type: 'select',
                default: 'false',
                options: [
                  { value: 'true', label: 'Yes' },
                  { value: 'false', label: 'No' },
                ],
              },
              { key: 'count', default: '0' },
              { key: 'ratio', type: 'text' },
              { key: 'server', default: 'https://example.test', placeholder: 'Server URL' },
              { key: 'internal', hidden: true, default: 'internal-default' },
              { key: 'inactive', hidden: true, default: 'omit' },
            ],
          },
        ],
      });
      const inputs = { enabled: 'false', count: '0', ratio: '1.25', server: 'https://custom.test' };
      await adapter.request(
        type === 'key' ? 'PUT' : 'POST',
        type === 'key' ? '/auth/fixture' : '/provider/fixture/oauth/authorize',
        type === 'key' ? { type: 'api', key: 'token', metadata: inputs } : { method: 0, inputs }
      );
      expect(wire).toHaveBeenLastCalledWith(
        'POST',
        `/api/integration/fixture/connect/${type}`,
        expect.objectContaining({
          answer: {
            enabled: false,
            count: 0,
            ratio: 1.25,
            server: 'https://custom.test',
            internal: 'internal-default',
          },
        }),
        expect.anything()
      );
    }
  );

  it('connects external credentials with custom profile names without an OAuth attempt', async () => {
    const integration = {
      id: 'amazon-bedrock',
      methods: [
        { type: 'env', names: ['AWS_BEARER_TOKEN_BEDROCK'] },
        { type: 'key', label: 'API key' },
        {
          type: 'external',
          id: 'aws-profile',
          label: 'AWS profile',
          form: [
            {
              key: 'profile',
              type: 'string',
              custom: true,
              options: [{ value: 'default', label: 'Default' }],
              placeholder: 'Profile name',
            },
          ],
        },
      ],
    };
    const wire = integrationWire(integration, { external: null });
    const adapter = new OpenCodeV2Adapter(wire);
    expect(await adapter.request('GET', '/provider/auth', undefined)).toMatchObject({
      'amazon-bedrock': [
        { type: 'api' },
        {
          type: 'external',
          prompts: [{ type: 'text', key: 'profile', placeholder: 'Profile name' }],
        },
      ],
    });
    await expect(
      adapter.request('POST', '/provider/amazon-bedrock/oauth/authorize', {
        method: 1,
        inputs: { profile: 'new-profile' },
      })
    ).resolves.toEqual({ url: '', method: 'complete', instructions: '' });
    expect(wire).toHaveBeenLastCalledWith(
      'POST',
      '/api/integration/amazon-bedrock/connect/external',
      {
        methodID: 'aws-profile',
        answer: { profile: 'new-profile' },
      },
      expect.anything()
    );
  });

  it('registers Claude Agent through its Claude Code external login without starting OAuth', async () => {
    const integration = {
      id: 'claude-agent',
      methods: [
        { id: 'claude-login', type: 'external', label: 'Claude Code login (claude auth login)' },
      ],
    };
    const wire = integrationWire(
      integration,
      { external: null },
      { integrationID: 'claude-agent' }
    );
    const adapter = new OpenCodeV2Adapter(wire);
    expect(await adapter.request('GET', '/provider/auth', undefined)).toMatchObject({
      'claude-agent': [{ type: 'external', label: 'Claude Code login (claude auth login)' }],
    });
    await expect(
      adapter.request('POST', '/provider/claude-agent/oauth/authorize', { method: 0 })
    ).resolves.toEqual({ url: '', method: 'complete', instructions: '', pendingCheck: true });
    expect(wire).toHaveBeenLastCalledWith(
      'POST',
      '/api/integration/claude-agent/connect/external',
      { methodID: 'claude-login', answer: undefined },
      expect.anything()
    );
    expect(wire.mock.calls.some(([, path]) => path.includes('/connect/oauth'))).toBe(false);
  });

  describe('Claude Code login check', () => {
    const signedOut = {
      status: 'needs_auth',
      message: 'Claude Code is not logged in. Run `claude auth login` in a terminal.',
    };
    const opus = { id: 'opus', providerID: 'claude-agent' };
    // The adapter polls through node:timers/promises, which only this option fakes.
    beforeEach(() => void vi.useFakeTimers({ fakeNodeBuiltins: true }));
    afterEach(() => void vi.useRealTimers());

    type ListedModel = { id: string; providerID: string; status?: 'deprecated' };
    /** What the server currently reports. Tests change it between polls. */
    type Server = { models: ListedModel[]; signedOut: boolean };

    function check(server: Server, options: { signal?: AbortSignal } = {}) {
      const wire = vi.fn(async (method: string, path: string) => {
        const route = new URL(path, 'http://localhost').pathname;
        if (route === '/api/provider/claude-agent') return { data: {} };
        if (method === 'GET' && route === '/api/model') return { data: server.models };
        if (method === 'GET' && route === '/api/integration/claude-agent') {
          const connection = { type: 'credential', id: 'cred-new', method: 'external' };
          return {
            data: {
              id: 'claude-agent',
              methods: [],
              connections: [
                server.signedOut ? { ...connection, status: signedOut } : connection,
                // Only the active sign-in counts.
                { type: 'credential', id: 'cred-old', method: 'external', status: signedOut },
              ],
            },
          };
        }
        throw new Error(`Unexpected request: ${method} ${path}`);
      });
      const settled = vi.fn();
      const result = new OpenCodeV2Adapter(wire).request(
        'POST',
        '/provider/claude-agent/oauth/callback',
        { method: 0 },
        { ...options, directory: '/repo' }
      );
      result.then(settled, settled);
      return { wire, result, settled };
    }

    it('waits until the provider lists a selectable model', async () => {
      const server: Server = { models: [], signedOut: false };
      const { wire, result, settled } = check(server);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(settled).not.toHaveBeenCalled();

      server.models = [
        { id: 'gpt', providerID: 'openai' },
        { ...opus, status: 'deprecated' },
      ];
      await vi.advanceTimersByTimeAsync(5_000);
      expect(settled).not.toHaveBeenCalled();

      server.models = [opus];
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(result).resolves.toBe(true);
      expect(wire).toHaveBeenCalledWith(
        'GET',
        '/api/model?location[directory]=%2Frepo',
        undefined,
        expect.objectContaining({ unscoped: true })
      );
    });

    // Servers before 2.7.0 keep listing the models while signed out.
    it.each([
      { listed: 'no models', models: [] },
      { listed: 'its models', models: [opus] },
    ])('reports a rejected login while the provider lists $listed', async ({ models }) => {
      const server: Server = { models: [], signedOut: false };
      const { result } = check(server);
      const rejected = expect(result).rejects.toThrow(signedOut.message);
      await vi.advanceTimersByTimeAsync(3_000);
      Object.assign(server, { models, signedOut: true });
      await vi.advanceTimersByTimeAsync(1_000);
      await rejected;
    });

    it('gives up once the server had time for the whole check', async () => {
      const { wire, result, settled } = check({ models: [], signedOut: false });
      const rejected = expect(result).rejects.toThrow(
        'OpenCode could not confirm your Claude Code login.'
      );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10_000);
      await rejected;
      const requests = wire.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(wire).toHaveBeenCalledTimes(requests);
    });

    it('stops polling when the dialog cancels', async () => {
      const controller = new AbortController();
      const { wire, result } = check(
        { models: [], signedOut: false },
        { signal: controller.signal }
      );
      const rejected = expect(result).rejects.toThrow(/abort|cancelled/i);
      await vi.advanceTimersByTimeAsync(2_000);
      controller.abort(new Error('Provider authorization cancelled'));
      await rejected;
      const requests = wire.mock.calls.length;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(wire).toHaveBeenCalledTimes(requests);
    });
  });

  it('does not report an external connection as complete when the server rejects it', async () => {
    const wire = vi.fn(async (method: string, path: string) => {
      if (path === '/api/provider/azure') return { data: {} };
      if (path === '/api/integration/azure')
        return { data: { methods: [{ id: 'azure-cli', type: 'external', label: 'Azure CLI' }] } };
      if (method === 'POST' && path === '/api/integration/azure/connect/external')
        throw new Error('400 Azure resource name is required');
      throw new Error(`Unexpected request: ${path}`);
    });
    await expect(
      new OpenCodeV2Adapter(wire).request('POST', '/provider/azure/oauth/authorize', { method: 0 })
    ).rejects.toThrow('400 Azure resource name is required');
  });

  it.each([undefined, { server: 'https://custom.example' }])(
    'marks hidden prompts and sends their defaults unless supplied: %j',
    async (inputs) => {
      const integration = {
        id: 'opencode',
        methods: [
          {
            id: 'login',
            type: 'oauth',
            label: 'Sign in',
            form: [
              { key: 'server', type: 'string', hidden: true, default: 'https://console.example' },
              { key: 'account', type: 'string', title: 'Account' },
              {
                key: 'inactive',
                type: 'boolean',
                hidden: true,
                default: true,
                when: [{ key: 'account', op: 'eq', value: 'other' }],
              },
            ],
          },
        ],
      };
      const wire = integrationWire(
        integration,
        { oauth: { data: { attemptID: 'attempt-one' } } },
        { integrationID: 'opencode' }
      );
      const adapter = new OpenCodeV2Adapter(wire);
      expect(await adapter.request('GET', '/provider/auth', undefined)).toEqual({
        opencode: [
          {
            id: 'login',
            type: 'oauth',
            label: 'Sign in',
            prompts: [
              {
                key: 'server',
                message: 'server',
                type: 'text',
                required: false,
                hidden: true,
                default: 'https://console.example',
              },
              { key: 'account', message: 'Account', type: 'text', required: false },
              {
                key: 'inactive',
                message: 'inactive',
                type: 'select',
                required: false,
                hidden: true,
                default: 'true',
                when: [{ key: 'account', op: 'eq', value: 'other' }],
                options: [
                  { value: 'true', label: 'Yes' },
                  { value: 'false', label: 'No' },
                ],
              },
            ],
          },
        ],
      });
      await adapter.request('POST', '/provider/opencode/oauth/authorize', { method: 0, inputs });
      expect(wire).toHaveBeenLastCalledWith(
        'POST',
        '/api/integration/opencode/connect/oauth',
        { methodID: 'login', answer: { server: inputs?.server ?? 'https://console.example' } },
        expect.anything()
      );
    }
  );

  it('preserves conditional provider fields and sends key form answers', async () => {
    const integration = {
      id: 'github-copilot',
      methods: [
        {
          type: 'key',
          label: 'Token',
          form: [{ key: 'organization', type: 'string', title: 'Organization' }],
        },
        {
          id: 'device',
          type: 'oauth',
          label: 'Login with GitHub Copilot',
          form: [
            {
              key: 'deploymentType',
              type: 'string',
              title: 'Deployment',
              options: [{ value: 'github.com', label: 'GitHub.com' }],
            },
            {
              key: 'enterpriseUrl',
              type: 'string',
              title: 'Enterprise URL',
              required: true,
              when: [{ key: 'deploymentType', op: 'eq', value: 'enterprise' }],
            },
          ],
        },
      ],
    };
    const wire = integrationWire(integration, { key: null });
    const adapter = new OpenCodeV2Adapter(wire);

    expect(await adapter.request('GET', '/provider/auth', undefined)).toMatchObject({
      'github-copilot': [
        { type: 'api', prompts: [{ key: 'organization' }] },
        {
          type: 'oauth',
          prompts: [
            { key: 'deploymentType' },
            {
              key: 'enterpriseUrl',
              when: [{ key: 'deploymentType', op: 'eq', value: 'enterprise' }],
            },
          ],
        },
      ],
    });
    await adapter.request('PUT', '/auth/github-copilot', {
      type: 'api',
      key: 'token',
      metadata: { organization: 'acme' },
    });
    expect(wire).toHaveBeenLastCalledWith(
      'POST',
      '/api/integration/github-copilot/connect/key',
      { key: 'token', answer: { organization: 'acme' } },
      expect.anything()
    );
  });

  it('cancels the server-side OAuth attempt when inline authentication is aborted', async () => {
    const controller = new AbortController();
    const wire = vi.fn(async (method: string, path: string) => {
      if (path === '/api/provider/openai') return { data: {} };
      if (path === '/api/integration/openai')
        return {
          data: {
            methods: [{ id: 'browser', type: 'oauth', label: 'Browser login' }],
          },
        };
      if (method === 'POST' && path === '/api/integration/openai/connect/oauth')
        return { data: { attemptID: 'attempt-one', mode: 'auto' } };
      if (method === 'GET' && path.endsWith('/connect/oauth/attempt-one')) {
        controller.abort(new Error('Provider authorization cancelled'));
        return { data: { status: 'pending' } };
      }
      if (method === 'DELETE' && path.endsWith('/connect/oauth/attempt-one')) return null;
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const adapter = new OpenCodeV2Adapter(wire);
    await adapter.request('POST', '/provider/openai/oauth/authorize', { method: 0 });

    await expect(
      adapter.request('POST', '/provider/openai/oauth/callback', {}, { signal: controller.signal })
    ).rejects.toThrow(/abort/i);
    expect(wire).toHaveBeenLastCalledWith(
      'DELETE',
      '/api/integration/openai/connect/oauth/attempt-one',
      undefined,
      expect.objectContaining({ signal: undefined, unscoped: true })
    );
  });

  it.each([
    { mode: 'auto', paste: true },
    { mode: 'auto', paste: undefined },
    { mode: 'auto', paste: false },
    { mode: 'code', paste: undefined },
  ])('preserves OAuth mode $mode and optional paste=$paste capability', async ({ mode, paste }) => {
    const wire = vi.fn(async (_method: string, path: string) => {
      if (path === '/api/provider/fixture') return { data: {} };
      if (path === '/api/integration/fixture')
        return { data: { methods: [{ id: 'browser', type: 'oauth' }] } };
      if (path === '/api/integration/fixture/connect/oauth')
        return {
          data: {
            attemptID: 'attempt-paste',
            mode,
            paste,
            url: 'https://example.test/login',
            instructions: 'Sign in using your browser',
          },
        };
      throw new Error(`Unexpected request: ${path}`);
    });
    const adapter = new OpenCodeV2Adapter(wire);
    adapter.setServerVersion(paste === true ? '2.2.6' : '2.0.5');
    const expected = {
      attemptID: 'attempt-paste',
      url: 'https://example.test/login',
      method: mode,
      instructions: 'Sign in using your browser',
    };
    expect(
      await adapter.request('POST', '/provider/fixture/oauth/authorize', { method: 0 })
    ).toStrictEqual(paste === true ? { ...expected, paste: true } : expected);
  });

  it('submits a pasted redirect URL unchanged and waits for authoritative OAuth completion', async () => {
    // The adapter polls through node:timers/promises, which only this option fakes.
    vi.useFakeTimers({ fakeNodeBuiltins: true });
    try {
      let statusReads = 0;
      let firstPoll!: () => void;
      const polled = new Promise<void>((done) => {
        firstPoll = done;
      });
      const wire = vi.fn(async (method: string, path: string) => {
        const route = new URL(path, 'http://localhost').pathname;
        if (route === '/api/provider/fixture') return { data: {} };
        if (route === '/api/integration/fixture')
          return { data: { methods: [{ id: 'browser', type: 'oauth' }] } };
        if (route.endsWith('/connect/oauth'))
          return { data: { attemptID: 'attempt-paste', mode: 'auto', paste: true } };
        if (method === 'POST' && route.endsWith('/complete')) return null;
        if (method === 'GET' && route.endsWith('/attempt-paste')) {
          firstPoll();
          return { data: { status: ++statusReads === 1 ? 'pending' : 'complete' } };
        }
        throw new Error(`Unexpected request: ${method} ${path}`);
      });
      const adapter = new OpenCodeV2Adapter(wire);
      await adapter.request(
        'POST',
        '/provider/fixture/oauth/authorize',
        { method: 0 },
        { directory: '/repo' }
      );
      const redirect =
        'http://127.0.0.1:1455/oauth/callback?code=a%2Bb%2Fc&state=opaque%2Fstate#fragment';
      let finished = false;
      const completion = adapter
        .request(
          'POST',
          '/provider/fixture/oauth/callback',
          { attemptID: 'attempt-paste', code: redirect },
          { directory: '/repo' }
        )
        .then((result) => {
          finished = true;
          return result;
        });
      await polled;
      expect(finished).toBe(false);
      expect(wire).toHaveBeenCalledWith(
        'POST',
        '/api/integration/fixture/connect/oauth/attempt-paste/complete?location[directory]=%2Frepo',
        { code: redirect },
        expect.objectContaining({ unscoped: true })
      );
      await vi.advanceTimersByTimeAsync(500);
      await expect(completion).resolves.toBe(true);
      expect(statusReads).toBe(2);
      expect(wire.mock.calls.some(([method]) => method === 'DELETE')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['accepted', 'rejected', 'aborted'] as const)(
    'keeps the automatic OAuth callback alive after a %s submission-only request',
    async (outcome) => {
      let finishPoll!: (value: { data: { status: string } }) => void;
      let didPoll!: () => void;
      const polled = new Promise<void>((done) => {
        didPoll = done;
      });
      const pending = new Promise<{ data: { status: string } }>((done) => {
        finishPoll = done;
      });
      const submissionController = new AbortController();
      let submissions = 0;
      const wire = vi.fn(async (method: string, path: string) => {
        const route = new URL(path, 'http://localhost').pathname;
        if (route === '/api/provider/fixture') return { data: {} };
        if (route === '/api/integration/fixture')
          return { data: { methods: [{ id: 'browser', type: 'oauth' }] } };
        if (route.endsWith('/connect/oauth'))
          return { data: { attemptID: 'attempt-paste', mode: 'auto', paste: true } };
        if (method === 'GET' && route.endsWith('/attempt-paste')) {
          didPoll();
          return pending;
        }
        if (method === 'POST' && route.endsWith('/complete')) {
          submissions++;
          if (submissions === 1 && outcome === 'rejected') throw new Error('Invalid redirect URL');
          if (submissions === 1 && outcome === 'aborted') {
            submissionController.abort(new Error('Paste cancelled'));
            submissionController.signal.throwIfAborted();
          }
          return null;
        }
        throw new Error(`Unexpected request: ${method} ${path}`);
      });
      const adapter = new OpenCodeV2Adapter(wire);
      const options = { directory: '/repo' };
      await adapter.request('POST', '/provider/fixture/oauth/authorize', { method: 0 }, options);
      let finished = false;
      const completion = adapter
        .request(
          'POST',
          '/provider/fixture/oauth/callback',
          {
            attemptID: 'attempt-paste',
          },
          options
        )
        .then((result) => {
          finished = true;
          return result;
        });
      await polled;
      const redirect =
        'http://127.0.0.1:1455/oauth/callback?code=a%2Bb&state=opaque%2Fstate#fragment';
      const body = { attemptID: 'attempt-paste', code: redirect, submitOnly: true };
      const submission = adapter.request('POST', '/provider/fixture/oauth/callback', body, {
        ...options,
        signal: submissionController.signal,
      });
      if (outcome === 'accepted') await expect(submission).resolves.toBe(true);
      else {
        await expect(submission).rejects.toThrow(
          outcome === 'rejected' ? 'Invalid redirect URL' : 'Paste cancelled'
        );
        await expect(
          adapter.request('POST', '/provider/fixture/oauth/callback', body, options)
        ).resolves.toBe(true);
      }
      expect(finished).toBe(false);
      expect(
        wire.mock.calls.filter(
          ([method, path]) => method === 'GET' && path.includes('/attempt-paste')
        )
      ).toHaveLength(1);
      expect(wire.mock.calls.some(([method]) => method === 'DELETE')).toBe(false);
      expect(wire).toHaveBeenCalledWith(
        'POST',
        '/api/integration/fixture/connect/oauth/attempt-paste/complete?location[directory]=%2Frepo',
        { code: redirect },
        expect.objectContaining({ unscoped: true })
      );
      finishPoll({ data: { status: 'complete' } });
      await expect(completion).resolves.toBe(true);
      await expect(
        adapter.request('POST', '/provider/fixture/oauth/callback', body, options)
      ).rejects.toThrow('attempt was not started');
    }
  );

  it.each([
    { mode: 'auto', paste: true, code: '  ' },
    { mode: 'auto', paste: true, code: undefined },
    { mode: 'auto', paste: undefined, code: 'http://localhost/callback?code=fixture' },
    { mode: 'code', paste: true, code: 'http://localhost/callback?code=fixture' },
  ])(
    'rejects unsupported or empty submission-only OAuth input $mode/$paste/$code without deleting the attempt',
    async ({ mode, paste, code }) => {
      const wire = vi.fn(async (method: string, path: string) => {
        if (path === '/api/provider/fixture') return { data: {} };
        if (path === '/api/integration/fixture')
          return { data: { methods: [{ id: 'browser', type: 'oauth' }] } };
        if (path.endsWith('/connect/oauth'))
          return { data: { attemptID: 'attempt-paste', mode, paste } };
        if (method === 'GET' && path.endsWith('/attempt-paste'))
          return { data: { status: 'complete' } };
        throw new Error(`Unexpected request: ${method} ${path}`);
      });
      const adapter = new OpenCodeV2Adapter(wire);
      await adapter.request('POST', '/provider/fixture/oauth/authorize', { method: 0 });
      await expect(
        adapter.request('POST', '/provider/fixture/oauth/callback', {
          attemptID: 'attempt-paste',
          code,
          submitOnly: true,
        })
      ).rejects.toThrow('does not accept a pasted redirect URL');
      await expect(
        adapter.request('POST', '/provider/fixture/oauth/callback', {
          attemptID: 'attempt-paste',
        })
      ).resolves.toBe(true);
      expect(
        wire.mock.calls.some(([method, path]) => method === 'DELETE' || path.endsWith('/complete'))
      ).toBe(false);
    }
  );

  it.each(['/repo-a', '/repo-b'])(
    'isolates overlapping OAuth code attempts when the second view uses %s',
    async (secondDirectory) => {
      let nextAttempt = 0;
      const wire = vi.fn(async (method: string, path: string) => {
        const route = new URL(path, 'http://localhost').pathname;
        if (route === '/api/provider/fixture') return { data: {} };
        if (route === '/api/integration/fixture')
          return {
            data: {
              methods: [{ id: 'login', type: 'oauth' }],
            },
          };
        if (route.endsWith('/connect/oauth'))
          return {
            data: {
              attemptID: `attempt-${++nextAttempt}`,
              mode: 'code',
            },
          };
        if (method === 'POST' && route.endsWith('/complete')) return null;
        if (method === 'GET') return { data: { status: 'complete' } };
        throw new Error(`Unexpected request: ${method} ${path}`);
      });
      const adapter = new OpenCodeV2Adapter(wire);
      const first = await adapter.request(
        'POST',
        '/provider/fixture/oauth/authorize',
        { method: 0 },
        { directory: '/repo-a' }
      );
      const second = await adapter.request(
        'POST',
        '/provider/fixture/oauth/authorize',
        { method: 0 },
        { directory: secondDirectory }
      );
      expect(first).toMatchObject({ attemptID: 'attempt-1' });
      expect(second).toMatchObject({ attemptID: 'attempt-2' });
      if (secondDirectory === '/repo-a') {
        await expect(
          adapter.request(
            'POST',
            '/provider/fixture/oauth/callback',
            { code: 'ambiguous' },
            { directory: '/repo-a' }
          )
        ).rejects.toThrow('attempt was not started');
      }
      await adapter.request(
        'POST',
        '/provider/fixture/oauth/callback',
        { attemptID: 'attempt-1', code: 'first-code' },
        { directory: '/repo-a' }
      );
      await adapter.request(
        'POST',
        '/provider/fixture/oauth/callback',
        { attemptID: 'attempt-2', code: 'second-code' },
        { directory: secondDirectory }
      );
      expect(
        wire.mock.calls.filter(([method, path]) => method === 'POST' && path.includes('/complete'))
      ).toEqual([
        [
          'POST',
          '/api/integration/fixture/connect/oauth/attempt-1/complete?location[directory]=%2Frepo-a',
          { code: 'first-code' },
          expect.anything(),
        ],
        [
          'POST',
          `/api/integration/fixture/connect/oauth/attempt-2/complete?location[directory]=${encodeURIComponent(secondDirectory)}`,
          { code: 'second-code' },
          expect.anything(),
        ],
      ]);
    }
  );
});

describe('v2 re-authentication', () => {
  const oauthPath = '/api/integration/openai/connect/oauth';
  type SavedConnection = NonNullable<IntegrationInfo['connections']>[number];

  /** A server that, like OpenCode, saves each sign-in beside the earlier ones and lists the active one first. */
  function signInWire(
    options: {
      connections?: SavedConnection[];
      outcome?: 'complete' | 'failed';
      savesNew?: boolean;
      removalFails?: boolean;
    } = {}
  ) {
    const connections = options.connections ?? [
      { type: 'credential', id: 'cred-stale', label: 'OpenAI 2', method: 'oauth' },
      { type: 'credential', id: 'cred-other', label: 'Work', method: 'oauth' },
    ];
    const save = () => {
      if (options.savesNew !== false)
        connections.unshift({
          type: 'credential',
          id: 'cred-new',
          label: 'OpenAI 3',
          method: 'oauth',
        });
    };
    const wire = vi.fn(async (method: string, path: string) => {
      if (path === '/api/provider/openai') return { data: { integrationID: 'openai' } };
      if (path === '/api/integration/openai')
        return {
          data: {
            id: 'openai',
            methods: [
              { id: 'chatgpt-browser', type: 'oauth', label: 'Browser' },
              { type: 'key', label: 'API key' },
              { id: 'cli', type: 'external', label: 'CLI login' },
            ],
            connections: [...connections],
          },
        };
      if (method === 'POST' && path === oauthPath)
        return { data: { attemptID: 'attempt-one', mode: 'auto', url: 'https://example.test' } };
      if (method === 'GET' && path === `${oauthPath}/attempt-one`) {
        if (options.outcome === 'failed') return { data: { status: 'failed', message: 'Denied' } };
        save();
        return { data: { status: 'complete' } };
      }
      if (method === 'POST' && /\/connect\/(?:key|external)$/.test(path)) return save();
      if (method === 'DELETE' && path === `${oauthPath}/attempt-one`) return null;
      if (method === 'DELETE' && path.startsWith('/api/credential/')) {
        if (options.removalFails) throw new Error('503 Unavailable');
        return null;
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const removed = () =>
      wire.mock.calls
        .filter(([method, path]) => method === 'DELETE' && path.startsWith('/api/credential/'))
        .map(([, path]) => path.replace('/api/credential/', ''));
    return { wire, removed };
  }

  async function signIn(wire: ReturnType<typeof signInWire>['wire'], reauthenticate?: true) {
    const adapter = new OpenCodeV2Adapter(wire);
    await adapter.request('POST', '/provider/openai/oauth/authorize', {
      method: 0,
      reauthenticate,
    });
    return adapter.request('POST', '/provider/openai/oauth/callback', { attemptID: 'attempt-one' });
  }

  it('removes only the replaced sign-in, after the new one is saved', async () => {
    const { wire, removed } = signInWire();
    await expect(signIn(wire, true)).resolves.toBe(true);
    expect(removed()).toEqual(['cred-stale']);
    const order = wire.mock.calls.map(([method, path]) => `${method} ${path}`);
    expect(order.indexOf('DELETE /api/credential/cred-stale')).toBeGreaterThan(
      order.indexOf(`GET ${oauthPath}/attempt-one`)
    );
  });

  it('keeps the earlier sign-in when another account is added', async () => {
    const { wire, removed } = signInWire();
    await expect(signIn(wire)).resolves.toBe(true);
    expect(removed()).toEqual([]);
  });

  it('keeps the earlier sign-in when the new one fails', async () => {
    const { wire, removed } = signInWire({ outcome: 'failed' });
    await expect(signIn(wire, true)).rejects.toThrow('Denied');
    expect(removed()).toEqual([]);
  });

  it('never removes the sign-in that is still active', async () => {
    const { wire, removed } = signInWire({ savesNew: false });
    await expect(signIn(wire, true)).resolves.toBe(true);
    expect(removed()).toEqual([]);
  });

  it.each<[string, SavedConnection]>([
    ['environment variable', { type: 'env', name: 'OPENAI_API_KEY' }],
    [
      'shared identity',
      {
        type: 'credential',
        id: 'cred-identity',
        label: 'Company',
        method: 'oauth',
        experimental: { identity: 'Company' },
      },
    ],
  ])('leaves saved sign-ins alone when the active connection is a %s', async (_, active) => {
    const { wire, removed } = signInWire({
      connections: [
        active,
        { type: 'credential', id: 'cred-other', label: 'Work', method: 'oauth' },
      ],
    });
    await expect(signIn(wire, true)).resolves.toBe(true);
    expect(removed()).toEqual([]);
  });

  it('reports success when removing the replaced sign-in fails', async () => {
    const { wire, removed } = signInWire({ removalFails: true });
    await expect(signIn(wire, true)).resolves.toBe(true);
    expect(removed()).toEqual(['cred-stale']);
  });

  it.each([
    ['an API key', 'PUT', '/auth/openai', { type: 'api', key: 'fixture-key' }],
    ['an external login', 'POST', '/provider/openai/oauth/authorize', { method: 2 }],
  ])('replaces a failed sign-in with %s', async (_, method, path, body) => {
    const added = signInWire();
    await new OpenCodeV2Adapter(added.wire).request(method, path, body);
    expect(added.removed()).toEqual([]);

    const replaced = signInWire();
    await new OpenCodeV2Adapter(replaced.wire).request(method, path, {
      ...body,
      reauthenticate: true,
    });
    expect(replaced.removed()).toEqual(['cred-stale']);
  });
});

describe('v2 provider disconnect', () => {
  it('uses saved connections even when Ollama Cloud has no models', async () => {
    let connected = true;
    const wire = vi.fn(async (method: string, path: string) => {
      const integration = {
        id: 'ollama-cloud-account',
        name: 'Ollama Cloud',
        methods: [],
        connections: connected ? [{ type: 'credential', id: 'cloud-key', label: 'Cloud' }] : [],
      };
      if (path === '/api/provider')
        return {
          data: [{ id: 'ollama-cloud', name: 'Ollama Cloud', integrationID: integration.id }],
        };
      if (path === '/api/provider/ollama-cloud') return { data: { integrationID: integration.id } };
      if (path === '/api/model') return { data: [] };
      if (path === '/api/config') return [];
      if (path === '/api/integration') return { data: [integration] };
      if (path === '/api/integration/ollama-cloud-account') return { data: integration };
      if (method === 'DELETE' && path === '/api/credential/cloud-key') {
        connected = false;
        return undefined;
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const adapter = new OpenCodeV2Adapter(wire);
    expect(await adapter.request('GET', '/provider', undefined)).toMatchObject({
      all: [expect.objectContaining({ id: 'ollama-cloud', source: 'api', models: {} })],
      connected: ['ollama-cloud'],
    });
    expect(await adapter.request('GET', '/config/providers', undefined)).toMatchObject({
      providers: [expect.objectContaining({ id: 'ollama-cloud', models: {} })],
    });
    await adapter.request('DELETE', '/auth/ollama-cloud', undefined);
    expect(await adapter.request('GET', '/provider', undefined)).toMatchObject({
      all: [expect.objectContaining({ id: 'ollama-cloud', source: 'custom' })],
      connected: [],
    });
    expect(await adapter.request('GET', '/config/providers', undefined)).toEqual({
      providers: [],
      default: {},
    });
    expect(wire).toHaveBeenCalledWith(
      'DELETE',
      '/api/credential/cloud-key',
      undefined,
      expect.anything()
    );
  });

  it('reports environment connections separately from saved credentials', async () => {
    const adapter = new OpenCodeV2Adapter(async (_method, path) => {
      if (path === '/api/provider' || path === '/api/model') return { data: [] };
      if (path === '/api/config') return [];
      if (path === '/api/integration')
        return {
          data: [
            {
              id: 'ollama-cloud',
              name: 'Ollama Cloud',
              methods: [],
              connections: [{ type: 'env', name: 'OLLAMA_API_KEY' }],
            },
          ],
        };
      throw new Error(`Unexpected request: ${path}`);
    });
    expect(await adapter.request('GET', '/provider', undefined)).toMatchObject({
      all: [
        expect.objectContaining({ id: 'ollama-cloud', source: 'env', env: ['OLLAMA_API_KEY'] }),
      ],
      connected: ['ollama-cloud'],
    });
  });

  it.each(['experimental', 'native', 'mixed'])(
    'offers local-provider disabling without restoring models denied by %s policies',
    async (format) => {
      let disabled = false;
      const adapter = new OpenCodeV2Adapter(async (_method, path) => {
        if (path === '/api/provider')
          return { data: disabled ? [] : [{ id: 'ollama', name: 'Ollama' }] };
        if (path === '/api/model') return { data: [] };
        if (path === '/api/integration')
          return { data: [{ id: 'ollama', name: 'Ollama', methods: [], connections: [] }] };
        if (path === '/api/config') {
          const info: UnknownRecord = { providers: { ollama: { models: { qwen3: {} } } } };
          if (format !== 'native')
            info.experimental = {
              policies: [
                {
                  action: 'provider.use',
                  resource: 'ollama',
                  effect: format === 'mixed' || disabled ? 'deny' : 'allow',
                },
              ],
            };
          if (format !== 'experimental')
            info.policies = [
              { action: 'provider.use', resource: 'ollama', effect: disabled ? 'deny' : 'allow' },
            ];
          return [{ info }];
        }
        throw new Error(`Unexpected request: ${path}`);
      });
      expect(await adapter.request('GET', '/provider', undefined)).toMatchObject({
        all: [
          expect.objectContaining({
            id: 'ollama',
            disconnectMode: 'disable',
            models: expect.objectContaining({ qwen3: expect.objectContaining({ enabled: true }) }),
          }),
        ],
        connected: [],
      });
      disabled = true;
      expect(await adapter.request('GET', '/provider', undefined)).toMatchObject({
        all: [],
        connected: [],
      });
    }
  );
  it('does not report a missing integration as a successful disconnect', async () => {
    const wire = vi.fn(async (_method: string, path: string) => {
      if (path === '/api/provider/ollama') return { data: { id: 'ollama' } };
      if (path === '/api/integration/ollama') throw new Error('404 Integration not found: ollama');
      throw new Error(`Unexpected request: ${path}`);
    });
    const adapter = new OpenCodeV2Adapter(wire);

    await expect(adapter.request('DELETE', '/auth/ollama', undefined)).rejects.toThrow(
      'Disable it in this workspace'
    );
    expect(wire).toHaveBeenCalledWith(
      'GET',
      '/api/integration/ollama',
      undefined,
      expect.anything()
    );
    expect(wire.mock.calls.some(([method]) => method === 'DELETE')).toBe(false);
  });

  it('treats a provider without a registered integration the same way', async () => {
    const wire = vi.fn(async (_method: string, path: string) => {
      if (path === '/api/provider/ollama') throw new Error('404 Provider not found: ollama');
      if (path === '/api/integration/ollama') throw new Error('404 Integration not found: ollama');
      throw new Error(`Unexpected request: ${path}`);
    });
    const adapter = new OpenCodeV2Adapter(wire);

    await expect(adapter.request('DELETE', '/auth/ollama', undefined)).rejects.toThrow(
      'Disable it in this workspace'
    );
  });

  it('deletes saved integration credentials', async () => {
    const wire = vi.fn(async (method: string, path: string) => {
      if (path === '/api/provider/openai') return { data: { integrationID: 'openai' } };
      if (path === '/api/integration/openai')
        return {
          data: {
            connections: [
              { id: 'cred-1', type: 'credential' },
              { id: 'env-1', type: 'environment' },
              { id: 'cred-2', type: 'credential' },
            ],
          },
        };
      if (method === 'DELETE' && path.startsWith('/api/credential/')) return true;
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const adapter = new OpenCodeV2Adapter(wire);

    await expect(adapter.request('DELETE', '/auth/openai', undefined)).resolves.toBe(true);
    const deleted = wire.mock.calls
      .filter(([method]) => method === 'DELETE')
      .map(([, path]) => path);
    expect(deleted.toSorted()).toEqual(['/api/credential/cred-1', '/api/credential/cred-2']);
  });

  it('still explains when only environment connections keep a provider available', async () => {
    const wire = vi.fn(async (_method: string, path: string) => {
      if (path === '/api/provider/amazon-bedrock') return { data: { id: 'amazon-bedrock' } };
      if (path === '/api/integration/amazon-bedrock')
        return { data: { connections: [{ id: 'env-1', type: 'environment' }] } };
      throw new Error(`Unexpected request: ${path}`);
    });
    const adapter = new OpenCodeV2Adapter(wire);

    await expect(adapter.request('DELETE', '/auth/amazon-bedrock', undefined)).rejects.toThrow(
      'Remove the provider environment variable to disconnect this OpenCode integration'
    );
  });
});

describe('v2 provider refresh', () => {
  it.each([
    ['/global/dispose', 'POST', '/api/location/reload'],
    ['/instance/dispose', 'DELETE', '/api/debug/location?location%5Bdirectory%5D=%2Frepo'],
  ])('translates %s into the native reload operation', async (route, method, path) => {
    const wire = vi.fn(async () => undefined);
    const adapter = new OpenCodeV2Adapter(wire);
    await expect(adapter.request('POST', route, undefined, { directory: '/repo' })).resolves.toBe(
      true
    );
    expect(wire).toHaveBeenCalledExactlyOnceWith(
      method,
      path,
      undefined,
      expect.objectContaining({ unscoped: true })
    );
  });
});

describe('Auto approve session rules', () => {
  const auto = getSessionPermissionRulesForMode('auto', 'update');
  const deny = (action: string) => ({ action, resource: '*', effect: 'deny' as const });

  type ServerState = {
    denied: string[];
    stored: unknown[];
    writes: number;
    loading: 'loading plugins' | 'reloading plugins' | 'done';
  };
  function sessionServer(denied: string[]) {
    const state: ServerState = { denied, stored: [], writes: 0, loading: 'done' };
    const agentLocations: (string | null)[] = [];
    const adapter = new OpenCodeV2Adapter(async (method, path, body) => {
      const url = new URL(path, 'http://localhost');
      if (url.pathname === '/api/agent') {
        agentLocations.push(url.searchParams.get('location[directory]'));
        const permissions = state.loading === 'done' ? state.denied.map(deny) : [];
        return { data: [{ id: 'build', permissions, request: {} }] };
      }
      if (url.pathname === '/api/plugin') {
        const plugin = { id: 'opencode.config.agent', state: { status: 'active' } };
        return { data: state.loading === 'loading plugins' ? [] : [plugin] };
      }
      if (url.pathname === '/api/config')
        return [{ type: 'document', info: { permissions: state.denied.map(deny) } }];
      const permissions = asRecord(body)?.permissions;
      if (method !== 'GET' && Array.isArray(permissions)) {
        state.stored = permissions;
        state.writes += 1;
      }
      return {
        data: {
          id: 'ses_1',
          location: { directory: '/stored' },
          time: { created: 1, updated: 1 },
          permissions: state.stored,
        },
      };
    });
    return { adapter, agentLocations, state };
  }

  it('stores configured denials after the Auto rules without reporting them, #97', async () => {
    const { adapter, agentLocations, state } = sessionServer(['mymcp_*']);
    const options = { directory: '/repo' };
    const created = await adapter.request('POST', '/session', { permission: auto }, options);

    expect(state.stored.at(-1)).toEqual(deny('mymcp_*'));
    expect(created).toMatchObject({ permission: auto.map(({ action }) => ({ action })) });
    expect(asRecord(created)?.permission).toHaveLength(auto.length);
    expect(agentLocations).toEqual(['/repo']);
  });

  it('saves the same rules again only when the configured denials changed', async () => {
    const { adapter, agentLocations, state } = sessionServer(['mymcp_*']);
    const save = () => adapter.request('PATCH', '/session/ses_1', { permission: auto });
    await save();
    await save();
    expect(state.writes).toBe(1);

    state.denied = ['mymcp_*', 'websearch'];
    await save();
    expect(state.writes).toBe(2);
    expect(state.stored.slice(-2)).toEqual([deny('mymcp_*'), deny('websearch')]);

    state.denied = [];
    await save();
    expect(state.stored).toHaveLength(auto.length);
    expect(new Set(agentLocations)).toEqual(new Set(['/stored']));
  });

  describe.each(['loading plugins', 'reloading plugins'] as const)(
    'while OpenCode is %s',
    (loading) => {
      // The adapter waits through node:timers/promises, which only this option fakes.
      beforeEach(() => void vi.useFakeTimers({ fakeNodeBuiltins: true }));
      afterEach(() => void vi.useRealTimers());

      it('waits for the configured denials before it saves Auto rules, #97', async () => {
        const { adapter, state } = sessionServer(['mymcp_*']);
        state.loading = loading;
        const saving = adapter.request('PATCH', '/session/ses_1', { permission: auto });
        await vi.advanceTimersByTimeAsync(3_000);
        expect(state.writes).toBe(0);

        state.loading = 'done';
        await vi.advanceTimersByTimeAsync(200);
        await saving;
        expect(state.stored.at(-1)).toEqual(deny('mymcp_*'));
      });

      it('does not save Auto rules when the configured denials never appear', async () => {
        const { adapter, state } = sessionServer(['mymcp_*']);
        state.loading = loading;
        const failed = expect(
          adapter.request('POST', '/session', { permission: auto })
        ).rejects.toThrow('Could not read the deny rules');
        // Before the request itself times out.
        await vi.advanceTimersByTimeAsync(25_000);
        await failed;
        expect(state.writes).toBe(0);
      });
    }
  );

  it('does not save Auto rules when the configured denials are unknown', async () => {
    const wire = vi.fn(async (_method: string, path: string) => {
      if (path.startsWith('/api/agent')) throw new Error('Agents unavailable');
      return { data: { id: 'ses_1', location: { directory: '/repo' }, time: {} } };
    });
    await expect(
      new OpenCodeV2Adapter(wire).request('PATCH', '/session/ses_1', { permission: auto })
    ).rejects.toThrow('Could not read the deny rules');
    expect(wire.mock.calls.map(([method]) => method)).not.toContain('PATCH');
  });

  it('writes the rules of other modes without reading agents', async () => {
    const { adapter, agentLocations, state } = sessionServer(['mymcp_*']);
    const full = getSessionPermissionRulesForMode('full', 'update');
    await adapter.request('PATCH', '/session/ses_1', { permission: full });
    expect(state.stored).toHaveLength(full.length);
    expect(agentLocations).toEqual([]);
  });
});

describe('v2 agent catalog', () => {
  it.each([
    ['omitted', {}, [{ permission: 'edit', pattern: '*', action: 'deny' }]],
    ['explicitly empty', { permissions: [] }, []],
  ])('uses the expected rules when config permissions are %s', async (_, config, expected) => {
    const adapter = new OpenCodeV2Adapter(async (_method, path) => {
      if (path === '/api/agent')
        return {
          data: [
            {
              id: 'review',
              mode: 'subagent',
              permissions: [{ action: 'edit', resource: '*', effect: 'deny' }],
              request: {},
            },
          ],
        };
      if (path === '/api/config') return [{ info: { agents: { review: config } } }];
      throw new Error(`Unexpected request: ${path}`);
    });

    expect(await adapter.request('GET', '/agent', undefined)).toMatchObject([
      { name: 'review', permission: expected },
    ]);
  });

  it('merges configured icons into resolved and config-only agents', async () => {
    const adapter = new OpenCodeV2Adapter(async (_method, path) => {
      if (path === '/api/agent')
        return {
          data: [
            {
              id: 'build',
              name: 'Build',
              mode: 'primary',
              hidden: false,
              permissions: [],
              request: { body: { icon: 'tools', temperature: 0.2 } },
            },
          ],
        };
      if (path === '/api/config')
        return [
          {
            info: {
              agents: {
                build: { request: { body: { icon: 'binocular' } } },
                vision: { mode: 'subagent', request: { body: { icon: 'eye' } } },
              },
            },
          },
        ];
      throw new Error(`Unexpected request: ${path}`);
    });
    expect(await adapter.request('GET', '/agent', undefined)).toMatchObject([
      { name: 'build', options: { icon: 'binocular', temperature: 0.2 } },
      { name: 'vision', mode: 'subagent', options: { icon: 'eye' } },
    ]);
  });

  describe('while OpenCode loads a new folder', () => {
    const nativeAgent = (id: string) => ({ id, mode: 'primary', permissions: [], request: {} });
    const createWire = (readAgents: () => unknown[]) =>
      vi.fn(async (_method: string, path: string) => {
        const route = new URL(path, 'http://localhost').pathname;
        if (route === '/api/agent') return { data: readAgents() };
        if (route === '/api/config') return [{ info: { agents: { ask: { mode: 'primary' } } } }];
        throw new Error(`Unexpected request: ${path}`);
      });
    const countAgentReads = (wire: ReturnType<typeof createWire>) =>
      wire.mock.calls.filter(([, path]) => path.startsWith('/api/agent')).length;

    // The adapter waits through node:timers/promises, which only this option fakes.
    beforeEach(() => void vi.useFakeTimers({ fakeNodeBuiltins: true }));
    afterEach(() => void vi.useRealTimers());

    it('waits for the full list instead of offering only configured agents', async () => {
      let reads = 0;
      const wire = createWire(() =>
        ++reads === 1 ? [] : [nativeAgent('build'), nativeAgent('plan'), nativeAgent('ask')]
      );
      const agents = new OpenCodeV2Adapter(wire).request('GET', '/agent', undefined, {
        directory: '/new-folder',
      });
      await vi.runAllTimersAsync();

      expect(await agents).toMatchObject([{ name: 'build' }, { name: 'plan' }, { name: 'ask' }]);
      expect(countAgentReads(wire)).toBe(2);
    });

    it('stops waiting in time for the two-second Ask-agent check', async () => {
      const wire = createWire(() => []);
      const agents = new OpenCodeV2Adapter(wire).request('GET', '/agent', undefined);
      await vi.advanceTimersByTimeAsync(1_000);

      expect(await agents).toMatchObject([{ name: 'ask' }]);
      expect(countAgentReads(wire)).toBe(5);
    });

    it('stops reading when the request is cancelled', async () => {
      const wire = createWire(() => []);
      const controller = new AbortController();
      const agents = new OpenCodeV2Adapter(wire).request('GET', '/agent', undefined, {
        signal: controller.signal,
      });
      const rejected = expect(agents).rejects.toMatchObject({ name: 'AbortError' });
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      await rejected;
      await vi.runAllTimersAsync();

      expect(countAgentReads(wire)).toBe(1);
    });
  });
});

describe('v2 configured model catalogs', () => {
  const tier = { tier: { type: 'context', size: 128_000 }, input: 4, output: 16 };
  const base = { input: 2, output: 8, cache: { read: 0.5, write: 1 } };

  it.each([undefined, '2.2.0'])(
    'filters unsupported subscription models from both catalogs and defaults on %s',
    async (version) => {
      const providers = [
        {
          id: 'openai',
          name: 'OpenAI',
          settings: { baseURL: 'https://chatgpt.com/backend-api/codex' },
        },
        {
          id: 'subscription-alias',
          name: 'Subscription',
          settings: { baseURL: 'https://chatgpt.com/backend-api/codex/' },
        },
        {
          id: 'api',
          name: 'API',
          settings: { baseURL: 'https://api.openai.com/v1' },
        },
      ];
      const definitions = [
        { id: 'flex', settings: { serviceTier: 'flex' } },
        { id: 'renamed-tier', body: { service_tier: 'flex' } },
        { id: 'gpt-6-cyber', modelID: 'gpt-6-cyber' },
        { id: 'gpt-5.6-cyber', modelID: 'gpt-5.6-cyber' },
        { id: 'gpt-6-cyber-fast', modelID: 'gpt-6-cyber', settings: { serviceTier: 'priority' } },
        { id: 'security-alias', modelID: 'gpt-6-cyber' },
        { id: 'gpt-5.5-cyber-preview', modelID: 'gpt-5.5-cyber-preview' },
        { id: 'standard' },
        { id: 'fast', settings: { serviceTier: 'priority' } },
        { id: 'flexible-name', name: 'Flex', settings: { serviceTier: 'priority' } },
        { id: 'cyber-name', name: 'Cyber', modelID: 'gpt-6.1-sol' },
        { id: 'gpt-6-cyber-alias', modelID: 'gpt-6.1-sol' },
        {
          id: 'api-override',
          settings: { serviceTier: 'flex', baseURL: 'https://api.openai.com/v1' },
        },
        {
          id: 'body-override',
          settings: { serviceTier: 'flex' },
          body: { service_tier: 'default' },
        },
      ];
      const models = providers.flatMap((provider) =>
        definitions.map((definition) => ({
          modelID: 'gpt-6.1-sol',
          providerID: provider.id,
          name: definition.id,
          capabilities: { tools: true, input: ['text'], output: ['text'] },
          variants: [],
          time: { released: 0 },
          cost: [base],
          enabled: true,
          ...definition,
        }))
      );
      const adapter = catalogAdapter({
        providers,
        models,
        config: [
          {
            info: {
              providers: {
                openai: {
                  models: {
                    'configured-flex': { settings: { serviceTier: 'flex' } },
                    'configured-cyber': { modelID: 'gpt-6-cyber' },
                  },
                },
              },
            },
          },
        ],
      });
      adapter.setServerVersion(version);
      for (const route of ['/provider', '/config/providers']) {
        const catalog = asRecord(await adapter.request('GET', route, undefined));
        const entries = catalog?.all ?? catalog?.providers;
        if (!Array.isArray(entries)) throw new Error('Missing provider catalog');
        for (const entry of entries) {
          const provider = asRecord(entry);
          const available = Object.keys(asRecord(provider?.models) ?? {});
          expect(available).toEqual(
            definitions
              .filter(
                (definition) =>
                  provider?.id === 'api' ||
                  (![
                    'flex',
                    'renamed-tier',
                    'gpt-6-cyber',
                    'gpt-5.6-cyber',
                    'gpt-6-cyber-fast',
                    'security-alias',
                    'gpt-5.5-cyber-preview',
                  ].includes(definition.id) &&
                    !(provider?.id === 'openai' && definition.id === 'api-override'))
              )
              .map((definition) => definition.id)
          );
        }
        expect(catalog?.default).toEqual({
          openai: 'standard',
          'subscription-alias': 'standard',
          api: 'flex',
        });
      }
      // Projection must not change the backend's catalog objects.
      expect(models[0]?.settings).toEqual({ serviceTier: 'flex' });
      expect(models).toHaveLength(providers.length * definitions.length);
    }
  );

  it('restores restricted entries after switching from a subscription endpoint to the API', async () => {
    let baseURL = 'https://chatgpt.com/backend-api/codex';
    const adapter = new OpenCodeV2Adapter(async (_method, path) => {
      if (path === '/api/provider')
        return { data: [{ id: 'openai', activation: 'enabled', settings: { baseURL } }] };
      if (path === '/api/model')
        return {
          data: [
            {
              id: 'flex',
              providerID: 'openai',
              settings: { serviceTier: 'flex' },
              time: { released: 0 },
              variants: [],
            },
            {
              id: 'gpt-6-cyber',
              providerID: 'openai',
              time: { released: 0 },
              variants: [],
            },
          ],
        };
      if (path === '/api/integration') return { data: [] };
      if (path === '/api/config') return [{ info: {} }];
      throw new Error(`Unexpected request: ${path}`);
    });
    expect(await adapter.request('GET', '/config/providers', undefined)).toMatchObject({
      default: { openai: '' },
    });
    baseURL = 'https://api.openai.com/v1';
    expect(await adapter.request('GET', '/config/providers', undefined)).toMatchObject({
      default: { openai: 'flex' },
      providers: [{ models: { flex: expect.any(Object), 'gpt-6-cyber': expect.any(Object) } }],
    });
  });

  it('offers only enabled, explicitly zero-priced public OpenCode chat models', async () => {
    const template = {
      providerID: 'opencode',
      enabled: true,
      time: { released: 0 },
      variants: [],
      capabilities: { input: ['text'], output: ['text'] },
      cost: [{ input: 0, output: 0 }],
    };
    const adapter = catalogAdapter({
      providers: [{ id: 'opencode', activation: 'enabled' }],
      models: [
        { ...template, id: 'public-chat' },
        { ...template, id: 'unknown-free', cost: [] },
        { ...template, id: 'disabled', enabled: false },
        { ...template, id: 'embedding', type: 'embedding' },
        { ...template, id: 'paid', cost: [...template.cost, { input: 1, output: 2 }] },
        { ...template, id: 'cache', cost: [{ input: 0, output: 0, cache: { write: 1 } }] },
      ],
      config: [{ info: {} }],
    });
    expect(await adapter.request('GET', '/config/providers', undefined)).toMatchObject({
      providers: [{ id: 'opencode', freeModelIDs: ['public-chat'] }],
    });
  });

  it('keeps modern native catalogs authoritative for chat models and defaults', async () => {
    const adapter = catalogAdapter({
      providers: [{ id: 'custom', name: 'Custom' }],
      models: [
        {
          id: 'chat',
          modelID: 'chat',
          providerID: 'custom',
          name: 'Chat',
          capabilities: { tools: true, input: ['text'], output: ['text'] },
          variants: [],
          time: { released: 0 },
          cost: [base],
          enabled: true,
          limit: { context: 32000, output: 1000 },
        },
      ],
      config: [
        {
          info: {
            providers: {
              custom: {
                models: {
                  picture: { type: 'image' },
                  judge: { type: 'decision' },
                  excluded: {},
                  chat: { limit: { context: 999 } },
                },
              },
              unavailable: { models: { hidden: {} } },
            },
          },
        },
      ],
    });
    adapter.setServerVersion('2.2.0');
    for (const route of ['/provider', '/config/providers']) {
      const catalog = asRecord(await adapter.request('GET', route, undefined));
      const providers = catalog?.all ?? catalog?.providers;
      expect(providers).toHaveLength(1);
      if (!Array.isArray(providers)) throw new Error('Missing provider catalog');
      const models = asRecord(asRecord(providers[0])?.models);
      expect(asRecord(providers[0])?.source).toBe('config');
      expect(Object.keys(models ?? {})).toEqual(['chat']);
      expect(models?.chat).toMatchObject({ limit: { context: 32000 } });
      expect(catalog?.default).toEqual({ custom: 'chat' });
    }
  });

  it.each([
    [undefined, false],
    ['2.0.5', false],
    ['2.1.1', false],
    ['opencode v2.1.1', false],
    ['2.1.2-beta.1', false],
    ['2.1.2', true],
    ['opencode v2.1.2', true],
  ] as const)(
    'respects native OpenCode model exclusions on %s while retaining custom providers',
    async (version, nativeExclusions) => {
      const ids = ['opencode', 'opencode-go', 'custom'];
      const adapter = catalogAdapter({
        providers: ids.map((id) => ({ id, name: id })),
        models: ids.map((providerID) => ({
          id: 'available',
          modelID: 'available',
          providerID,
          name: 'Available',
          capabilities: { tools: true, input: ['text'], output: ['text'] },
          variants: [],
          time: { released: 0 },
          cost: [base],
          enabled: true,
          limit: { context: 32000, output: 1000 },
        })),
        config: [
          {
            info: {
              providers: Object.fromEntries(
                ids.map((id) => [
                  id,
                  {
                    models: {
                      hidden: { cost: { input: 0, output: 0 } },
                      available: { limit: { context: 64000 } },
                    },
                  },
                ])
              ),
            },
          },
        ],
      });
      adapter.setServerVersion(version);
      for (const route of ['/provider', '/config/providers']) {
        const catalog = asRecord(await adapter.request('GET', route, undefined));
        const providers = catalog?.all ?? catalog?.providers;
        if (!Array.isArray(providers)) throw new Error('Missing provider catalog');
        for (const id of ids) {
          const provider = providers.map(asRecord).find((entry) => entry?.id === id);
          const models = asRecord(provider?.models);
          expect(models?.available).toMatchObject({
            limit: { context: 64000, output: 1000 },
          });
          const excluded = id !== 'custom' && nativeExclusions;
          expect(Object.hasOwn(models ?? {}, 'hidden')).toBe(!excluded);
        }
      }
      adapter.reset();
      expect(await adapter.request('GET', '/config/providers', undefined)).toMatchObject({
        providers: ids.map((id) => ({ id, models: { hidden: expect.any(Object) } })),
      });
    }
  );

  it('does not restore image, decision, excluded models or unavailable providers on 2.2.0', async () => {
    const adapter = catalogAdapter({
      providers: [{ id: 'custom', name: 'Custom' }],
      config: [
        {
          info: {
            providers: {
              custom: {
                models: { picture: { type: 'image' }, judge: { type: 'decision' }, excluded: {} },
              },
              unavailable: { models: { hidden: {} } },
            },
          },
        },
      ],
    });
    adapter.setServerVersion('2.2.0');
    expect(await adapter.request('GET', '/config/providers', undefined)).toMatchObject({
      providers: [{ id: 'custom', models: {} }],
      default: { custom: '' },
    });
    const catalog = asRecord(await adapter.request('GET', '/provider', undefined));
    expect(catalog?.all).toHaveLength(1);
  });

  it('forwards the Claude CLI limits descriptors and polls its renamed provider endpoint', async () => {
    const settings = {
      providerLimits: {
        schemaVersion: 1,
        transport: 'rpc',
        rpcID: 'varro-claude',
        method: 'limits',
        event: 'usage',
      },
      'varro-claude': {
        providerLimits: {
          schemaVersion: 1,
          transport: 'http',
          url: 'http://127.0.0.1:43127/provider-limits',
          token: 'local-secret',
        },
      },
    };
    const adapter = catalogAdapter({
      providers: [
        { id: 'varro-claude', name: 'Claude Code (CLI)', activation: 'enabled', settings },
      ],
      config: [{ info: {} }],
    });
    const catalog = asRecord(await adapter.request('GET', '/config/providers', undefined));
    const providers = catalog?.providers;
    if (!Array.isArray(providers)) throw new Error('Missing provider catalog');
    const provider = asRecord(providers[0]);
    expect(provider).toMatchObject({
      id: 'varro-claude',
      name: 'Claude Code (CLI)',
      options: settings,
    });
    const metadata = {
      id: 'varro-claude',
      models: {},
      options: asRecord(provider?.options) ?? {},
    };
    const limits = findProviderLimitAdapter(metadata, {});
    if (!limits) throw new Error('Missing Claude CLI limits adapter');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          schemaVersion: 1,
          providerLimit: {
            providerID: 'varro-claude',
            modelID: null,
            source: 'provider',
            status: 'available',
            checkedAt: 1_000,
            note: 'Reported by the local Claude Code executable',
            windows: [
              {
                id: 'current-session',
                label: 'Current session',
                unit: 'unknown',
                remaining: 85,
                limit: 100,
                resetAt: 2_000,
                percent: 15,
              },
              {
                id: 'current-week-all-models',
                label: 'Current week (all models)',
                unit: 'unknown',
                remaining: 98,
                limit: 100,
                resetAt: 3_000,
                percent: 2,
              },
            ],
          },
        })
      )
    );
    await expect(
      limits.fetch({ provider: metadata, authStore: {}, modelID: 'opus', checkedAt: 5_000 })
    ).resolves.toMatchObject({
      providerID: 'varro-claude',
      modelID: 'opus',
      status: 'available',
      checkedAt: 1_000,
      windows: [
        { remaining: 85, percent: 15, resetAt: 2_000 },
        { remaining: 98, percent: 2, resetAt: 3_000 },
      ],
    });
    expect(fetch).toHaveBeenCalledWith(
      'http://127.0.0.1:43127/provider-limits',
      expect.objectContaining({
        headers: { Accept: 'application/json', Authorization: 'Bearer local-secret' },
        redirect: 'error',
      })
    );
  });

  it.each([
    ['single price', base, 0.5, 1, []],
    ['tiered prices', [tier, base], 0.5, 1, [tier]],
    ['omitted cache prices', { input: 2, output: 8 }, 0, 0, []],
  ])('normalizes configured %s for catalog consumers', async (_name, cost, read, write, tiers) => {
    const adapter = catalogAdapter({
      config: [
        {
          info: {
            providers: { fixture: { models: { priced: { cost, limit: { context: 64000 } } } } },
          },
        },
      ],
    });
    expect(await adapter.request('GET', '/config/providers', undefined)).toMatchObject({
      providers: [
        {
          id: 'fixture',
          models: {
            priced: {
              cost: {
                input: 2,
                output: 8,
                cache_read: read,
                cache_write: write,
                cache: { read, write },
                tiers,
              },
              limit: { context: 64000, output: 0 },
            },
          },
        },
      ],
    });
  });

  it('preserves resolved prices and output limits when configuration only overrides context', async () => {
    const model: ModelInfo = {
      id: 'priced',
      modelID: 'priced',
      providerID: 'fixture',
      name: 'Priced',
      capabilities: { tools: true, input: ['text'], output: ['text'] },
      variants: [],
      time: { released: 0 },
      cost: [base],
      status: 'active',
      enabled: true,
      limit: { context: 32000, input: 30000, output: 1000 },
    };
    const adapter = catalogAdapter({
      providers: [{ id: 'fixture', name: 'Fixture' }],
      models: [model],
      config: [
        { info: { providers: { fixture: { models: { priced: { limit: { context: 64000 } } } } } } },
      ],
    });
    expect(await adapter.request('GET', '/provider', undefined)).toMatchObject({
      all: [
        {
          models: {
            priced: {
              cost: { ...base, cache_read: 0.5, cache_write: 1, tiers: [] },
              limit: { context: 64000, input: 30000, output: 1000 },
            },
          },
        },
      ],
    });
  });
});

describe('v2 model release dates', () => {
  const model: ModelInfo = {
    id: 'model',
    modelID: 'model',
    providerID: 'provider',
    name: 'Model',
    capabilities: { tools: true, input: ['text'], output: ['text'] },
    variants: [],
    time: { released: Date.parse('2026-09-17T12:00:00Z') },
    cost: [],
    status: 'active',
    enabled: true,
    limit: { context: 400_000, output: 32_000 },
  };

  it('projects the native timestamp into the release date used by model ordering and display', () => {
    expect(projectV2Model(model).release_date).toBe('2026-09-17');
  });

  it.each([0, -1, NaN, Infinity, 1e20])(
    'omits unknown or invalid release timestamps: %s',
    (released) => {
      expect(projectV2Model({ ...model, time: { released } }).release_date).toBeUndefined();
    }
  );
});

describe('OpenCode connection discovery', () => {
  it('recognizes supported families without relying on the binary name', () => {
    expect(openCodeApiVersion('opencode v2.0.5')).toBe(2);
    expect(openCodeApiVersion('1.18.31')).toBe(1);
    expect(openCodeApiVersion('3.0.0')).toBeNull();
  });

  it('captures and redacts passwords at every chunk boundary', () => {
    const bytes = Buffer.from('listening\nserver password private-password\nready\n');
    for (let split = 1; split < bytes.length; split++) {
      const passwords: string[] = [];
      const reader = new OpenCodeStartupOutput((password) => passwords.push(password));
      const first = reader.write(bytes.subarray(0, split));
      const second = reader.write(bytes.subarray(split));
      expect(Buffer.concat([first, second]).toString()).toBe(
        'listening\nserver password [redacted]\nready\n'
      );
      expect(passwords).toEqual(['private-password']);
    }
  });

  it('keeps large ordinary output undecoded and drops oversized credential lines', () => {
    const capture = vi.fn();
    const reader = new OpenCodeStartupOutput(capture);
    const bulk = Buffer.alloc(1024 * 1024, 'x');
    expect(reader.write(bulk)).toBe(bulk);
    const text = Buffer.concat([
      reader.write(Buffer.from(`server password ${'secret'.repeat(3000)}`)),
      reader.write(Buffer.from('more-secret\nready\n')),
    ]).toString();
    expect(text).toBe('server password [redacted]\nready\n');
    expect(capture).not.toHaveBeenCalled();
  });

  it.each(['/api/status', '/api/info'])(
    'detects v2 behind HTML fallback and authenticates translated requests using %s',
    async (healthPath) => {
      const calls: Array<{ url: string; headers: Headers }> = [];
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        calls.push({ url, headers: new Headers(init.headers) });
        const path = new URL(url).pathname;
        if (path === '/global/health')
          return new Response('<html>app</html>', { headers: { 'content-type': 'text/html' } });
        if (path === healthPath) return Response.json({ version: '2.0.5', pid: 123, urls: [] });
        if (path === '/api/status' || path === '/api/info')
          return new Response('', { status: 404 });
        if (path === '/api/session/active')
          return Response.json({ data: { ses_busy: { type: 'running' } } });
        if (path === '/api/shell') return Response.json({ data: [] });
        throw new Error(`Unexpected request: ${path}`);
      });
      const transport = stoppedTransport({
        getWorkspaceCwd: () => '/workspace',
        getAuthorization: () => 'Basic fixture',
      });
      expect(await transport.readHealthInfo()).toEqual({ healthy: true, version: '2.0.5' });
      expect(parseHealthResponse(await transport.request('GET', '/global/health'))).toEqual({
        healthy: true,
        version: '2.0.5',
      });
      expect(calls.at(-1)?.url).toBe(`http://localhost:4096${healthPath}`);
      expect(await transport.request('GET', '/session/status')).toEqual({
        ses_busy: { type: 'busy' },
      });
      expect(calls.every((call) => call.headers.get('authorization') === 'Basic fixture')).toBe(
        true
      );
      await expect(transport.request('GET', 'https://example.com/session')).rejects.toThrow(
        'Unsupported OpenCode API path'
      );
      expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
        '/global/health',
        '/api/info',
        ...(healthPath === '/api/status' ? ['/api/status'] : []),
        healthPath,
        '/api/session/active',
        '/api/shell',
      ]);
    }
  );

  it('cancels an in-flight v2 webview health request when the transport stops', async () => {
    vi.stubGlobal('fetch', async (url: string) =>
      new URL(url).pathname === '/api/status'
        ? Response.json({ version: '2.0.5', pid: 123, urls: [] })
        : new Response('', { status: 404 })
    );
    const transport = stoppedTransport();
    expect((await transport.readHealthInfo()).healthy).toBe(true);
    vi.stubGlobal(
      'fetch',
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        })
    );
    const pending = transport.request('GET', '/global/health');
    const rejected = expect(pending).rejects.toThrow();
    transport.abortRequests();
    await rejected;
    await transport.waitForRequestsToSettle();
  });

  it('distinguishes failed authentication from a startup timeout', async () => {
    vi.stubGlobal('fetch', async () => new Response('', { status: 401 }));
    const transport = stoppedTransport();
    expect(await transport.readHealthInfo()).toEqual({ healthy: false });
    expect(transport.healthError).toContain('authentication failed');
  });
});

describe('v2 transcript and permission projection', () => {
  it('lists skills by their invocable IDs and preserves command name precedence', async () => {
    const adapter = new OpenCodeV2Adapter(async (_method, path) => {
      if (path.startsWith('/api/config')) return [];
      if (path.startsWith('/api/skill'))
        return {
          data: [
            {
              id: 'code-review',
              name: 'Code Review',
              description: 'Inspect code',
              content: 'Review instructions',
            },
            { id: 'inspect', name: 'Shadowed skill', content: 'Ignore' },
          ],
        };
      return { data: [{ name: 'inspect' }] };
    });
    expect(await adapter.request('GET', '/command', undefined)).toEqual([
      { name: 'inspect', description: '', source: 'command', template: '', hints: [] },
      {
        name: 'code-review',
        description: 'Inspect code',
        template: 'Review instructions',
        source: 'skill',
        hints: [],
      },
    ]);
  });

  it('uses the native registry without leaking templates or guessing delegation from config', async () => {
    const paths: string[] = [];
    const adapter = new OpenCodeV2Adapter(async (_method, path) => {
      paths.push(path);
      return path.startsWith('/api/config')
        ? [{ type: 'document', info: { commands: { local: { template: 'Local prompt' } } } }]
        : {
            data: path.startsWith('/api/skill')
              ? []
              : [{ name: 'inspect' }, { name: 'explain', description: 'Explain this code' }],
          };
    });
    expect(await adapter.request('GET', '/command', undefined)).toEqual([
      { name: 'inspect', description: '', source: 'command', template: '', hints: [] },
      {
        name: 'explain',
        description: 'Explain this code',
        source: 'command',
        template: '',
        hints: [],
      },
    ]);
    expect(paths.some((path) => path.startsWith('/api/config'))).toBe(false);
  });
  const message: SessionMessageAssistant = {
    id: 'msg_assistant',
    type: 'assistant',
    time: { created: 10, completed: 20 },
    agent: 'build',
    model: { id: 'model', providerID: 'provider' },
    native: { responseID: 'provider-response' },
    content: [
      { type: 'text', text: 'Hello', native: { signature: 'text-signature' } },
      { type: 'reasoning', text: 'Thinking', native: { signature: 'reasoning-signature' } },
      {
        type: 'tool',
        id: 'tool_call',
        name: 'shell',
        native: { status: 'provider-replay', signature: 'tool-signature' },
        state: {
          status: 'completed',
          input: { command: 'pwd' },
          content: [
            { type: 'text', text: '/workspace' },
            { type: 'file', uri: 'file:///workspace/output.png', mime: 'image/png' },
          ],
          metadata: { title: 'Working directory' },
        },
        time: { created: 11, ran: 12, completed: 15 },
      },
    ],
  };

  it.each(['called', 'success', 'failed'] as const)(
    'projects both pre-2.1 and native tool %s replay data',
    (phase) => {
      const replay = { signature: 'opaque-provider-data' };
      for (const field of ['native', phase === 'called' ? 'state' : 'resultState']) {
        const event = parseServerEvent(
          projectV2Event({
            id: `evt_tool_${phase}`,
            created: 10,
            type: `session.tool.${phase}`,
            data: {
              sessionID: 'ses_one',
              assistantMessageID: message.id,
              id: 'tool_call',
              name: 'shell',
              input: { command: 'pwd' },
              [field]: replay,
              metadata: { title: 'Working directory' },
              content: [{ type: 'text', text: '/workspace' }],
              error: phase === 'failed' ? { message: 'Tool failed' } : undefined,
            },
          })[0]
        );
        expect(event?.type).toBe(`session.next.tool.${phase}`);
        expect(event?.properties).toMatchObject({
          callID: 'tool_call',
          name: 'bash',
          [phase === 'called' ? 'provider' : 'result']: replay,
          structured: { title: 'Working directory' },
          output: '/workspace',
        });
      }
    }
  );

  it('omits durable resume data from running tool history', () => {
    const history = projectV2Message(
      {
        ...message,
        content: [
          {
            type: 'tool',
            id: 'call_shell',
            name: 'shell',
            time: { created: 11, ran: 12 },
            state: {
              status: 'running',
              input: { description: 'Check workspace' },
              metadata: { title: 'Working directory' },
              data: { shellID: 'shell_internal', command: 'pwd && env' },
            },
          },
        ],
      },
      'ses_one'
    );
    expect(history.parts[0]).toEqual({
      id: 'call_shell',
      callID: 'call_shell',
      sessionID: 'ses_one',
      messageID: message.id,
      type: 'tool',
      tool: 'bash',
      state: {
        status: 'running',
        input: { description: 'Check workspace' },
        title: 'Working directory',
        metadata: { title: 'Working directory' },
        time: { start: 12, end: undefined },
      },
    });
  });

  it.each([
    [null, undefined],
    [42, undefined],
    ['  ', undefined],
    ['shell', undefined],
    ['Code Mode script', undefined],
    ['Find TODO comments', undefined],
    [' Run the\n  unit tests ', 'Run the unit tests'],
  ])('projects a running tool title of %j as %j in history and events', (title, expected) => {
    const metadata = { title };
    const history = projectV2Message(
      {
        ...message,
        content: [
          {
            type: 'tool',
            id: 'call_shell',
            name: 'shell',
            time: { created: 11, ran: 12 },
            state: { status: 'running', input: { command: 'npm test' }, metadata },
          },
        ],
      },
      'ses_one'
    );
    expect(asRecord(history.parts[0]?.state)?.title).toBe(expected);
    const progress = parseServerEvent(
      projectV2Event({
        id: 'evt_progress',
        created: 10,
        type: 'session.tool.progress',
        data: {
          sessionID: 'ses_one',
          assistantMessageID: message.id,
          id: 'call_shell',
          metadata,
        },
      })[0]
    );
    expect(asRecord(progress?.properties)?.title).toBe(expected);
  });

  it('keeps a running title through message reads until the tool settles', async () => {
    const running: SessionMessageAssistant = {
      ...message,
      time: { created: 10 },
      content: [
        {
          type: 'tool',
          id: 'call_shell',
          name: 'shell',
          time: { created: 11, ran: 12 },
          // OpenCode does not save progress with the message.
          state: { status: 'running', input: { command: 'npm test' }, metadata: {} },
        },
      ],
    };
    const adapter = new OpenCodeV2Adapter(async (_method, path) => {
      if (path.endsWith('/inbox')) return { data: [] };
      return path.includes(`/message/${message.id}`)
        ? { data: running }
        : { data: [running], cursor: {} };
    });
    const titles = async () => {
      const list = await adapter.request('GET', '/session/ses_one/message', undefined);
      const single = await adapter.request(
        'GET',
        `/session/ses_one/message/${message.id}`,
        undefined
      );
      return [...(Array.isArray(list) ? list : []), single].map((entry) => {
        const parts = asRecord(entry)?.parts;
        return asRecord(asRecord(Array.isArray(parts) ? parts[0] : null)?.state)?.title;
      });
    };
    const event = { sessionID: 'ses_one', assistantMessageID: message.id, id: 'call_shell' };

    expect(await titles()).toEqual([undefined, undefined]);
    adapter.observe('session.tool.progress', { ...event, metadata: { title: 'Run unit tests' } });
    adapter.observe('session.tool.progress', { ...event, metadata: { output: 'ok' } });
    expect(await titles()).toEqual(['Run unit tests', 'Run unit tests']);
    adapter.observe('session.tool.success', event);
    expect(await titles()).toEqual([undefined, undefined]);
  });

  it('uses the same part identities for history and incremental events', () => {
    const history = projectV2Message(message, 'ses_one');
    const text = parseServerEvent(
      projectV2Event({
        id: 'evt_text',
        created: 10,
        type: 'session.text.delta',
        data: { sessionID: 'ses_one', assistantMessageID: message.id, ordinal: 0, delta: 'Hello' },
      })[0]
    );
    expect(asRecord(text?.properties)?.textID).toBe(history.parts[0]?.id);
    const reasoning = parseServerEvent(
      projectV2Event({
        id: 'evt_reasoning',
        created: 10,
        type: 'session.reasoning.delta',
        data: {
          sessionID: 'ses_one',
          assistantMessageID: message.id,
          ordinal: 0,
          delta: 'Thinking',
        },
      })[0]
    );
    expect(asRecord(reasoning?.properties)?.reasoningID).toBe(history.parts[1]?.id);
    expect(asRecord(reasoning?.properties)?.reasoningID).not.toBe(
      asRecord(text?.properties)?.textID
    );
    expect(history.parts[2]).toMatchObject({
      id: 'tool_call',
      callID: 'tool_call',
      tool: 'bash',
      state: {
        status: 'completed',
        title: 'Working directory',
        output: '/workspace',
        time: { start: 12, end: 15 },
        attachments: [{ url: 'file:///workspace/output.png' }],
      },
    });
  });

  it.each(['started', 'delta', 'ended'])(
    'matches type-local ordinals for interleaved text and reasoning %s events',
    (phase) => {
      const interleaved: SessionMessageAssistant = {
        ...message,
        content: [
          { type: 'reasoning', text: 'Inspecting' },
          message.content[2]!,
          { type: 'text', text: '' },
          { type: 'reasoning', text: 'Checked' },
          { type: 'text', text: 'Final answer' },
        ],
      };
      const history = projectV2Message(interleaved, 'ses_one');
      const identities: unknown[] = [];
      for (const [type, ordinal, index] of [
        ['reasoning', 0, 0],
        ['text', 0, 2],
        ['reasoning', 1, 3],
        ['text', 1, 4],
      ] as const) {
        const event = parseServerEvent(
          projectV2Event({
            id: `evt_${type}_${ordinal}`,
            created: 10,
            type: `session.${type}.${phase}`,
            data: {
              sessionID: 'ses_one',
              assistantMessageID: message.id,
              ordinal,
              delta: 'chunk',
              text: 'Final answer',
            },
          })[0]
        );
        const id = asRecord(event?.properties)?.[`${type}ID`];
        expect(id).toBe(history.parts[index]?.id);
        identities.push(id);
      }
      expect(new Set(identities).size).toBe(4);
    }
  );

  it('leaves untitled shell calls available for the command-preview fallback', () => {
    const untitled: SessionMessageAssistant = {
      ...message,
      content: message.content.map((part) =>
        part.type === 'tool' ? { ...part, state: { ...part.state, metadata: {} } } : part
      ),
    };
    const projected = projectV2Message(untitled, 'ses_one');
    expect(projected.parts[2]).toMatchObject({
      tool: 'bash',
      state: { input: { command: 'pwd' }, title: undefined },
    });
  });

  it('resolves an assistant parent outside the requested page without changing page identity', async () => {
    const adapter = new OpenCodeV2Adapter(async (_method, path) => {
      if (path.endsWith('/inbox')) return { data: [] };
      const url = new URL(path, 'http://localhost');
      return url.searchParams.get('cursor') === 'older'
        ? {
            data: [
              {
                id: 'msg_user',
                type: 'user',
                text: 'Hi',
                time: { created: 1 },
                files: [],
                agents: [],
                skills: [],
              },
            ],
            cursor: {},
          }
        : { data: [message], cursor: { next: 'older' } };
    });
    const page = asRecord(
      await adapter.request('GET', '/session/ses_one/message?limit=1', undefined, {
        captureNextCursor: true,
      })
    );
    expect(page?.data).toHaveLength(1);
    expect(page?.data).toMatchObject([{ info: { id: 'msg_assistant', parentID: 'msg_user' } }]);
    expect(page?.nextCursor).toBe('older');
  });

  it('preserves action rules, ordering, and child request ownership', () => {
    expect(
      v2Rules([
        { permission: '*', pattern: '*', action: 'ask' },
        { permission: 'task', pattern: '*', action: 'allow' },
        { permission: 'bash', pattern: 'git push *', action: 'ask' },
      ])
    ).toEqual([
      { action: '*', resource: '*', effect: 'ask' },
      { action: 'subagent', resource: '*', effect: 'allow' },
      { action: 'shell', resource: 'git push *', effect: 'ask' },
    ]);
    expect(v2Action('toString')).toBe('toString');
    expect(
      projectV2Permission({
        id: 'perm_one',
        sessionID: 'ses_child',
        action: 'shell',
        resources: ['git push'],
        source: { type: 'tool', messageID: 'msg_child', id: 'call_child' },
      })
    ).toMatchObject({
      id: 'perm_one',
      sessionID: 'ses_child',
      permission: 'bash',
      always: [],
      tool: { messageID: 'msg_child', callID: 'call_child' },
    });
    expect(() => v2Rules([{ permission: '*', pattern: '*', action: 'invalid' }])).toThrow(
      'Invalid OpenCode permission rule'
    );
  });

  it('preserves sequence accounting and waits for the execution boundary', () => {
    expect(
      parseServerEvent(
        projectV2Event({
          id: 'evt_move',
          created: 49,
          type: 'session.moved',
          location: { directory: '/old' },
          data: { sessionID: 'ses_one', location: { directory: '/new' } },
        })[0]
      )
    ).toMatchObject({
      type: 'session.next.moved',
      properties: { sessionID: 'ses_one', location: { directory: '/new' } },
    });
    const ended = parseServerEvent(
      projectV2Event({
        id: 'evt_one',
        created: 50,
        type: 'session.step.ended',
        durable: { seq: 7 },
        location: { directory: '/repo' },
        data: { sessionID: 'ses_one', assistantMessageID: 'msg_one', finish: 'stop' },
      })[0]
    );
    expect(ended).toMatchObject({
      type: 'session.next.step.ended',
      seq: 7,
      workspaceDirectory: '/repo',
      properties: { executionContinues: true },
    });
    const idle = parseServerEvent(
      projectV2Event({
        id: 'evt_two',
        created: 51,
        type: 'session.execution.succeeded',
        durable: { seq: 8 },
        data: { sessionID: 'ses_one' },
      })[0]
    );
    expect(idle).toMatchObject({
      type: 'session.status',
      seq: 8,
      properties: { status: { type: 'idle' }, timestamp: 51 },
    });
    const unknown = parseServerEvent(
      projectV2Event({
        id: 'evt_three',
        type: 'session.future.event',
        durable: { seq: 9 },
        data: { sessionID: 'ses_one' },
      })[0]
    );
    expect(unknown).toMatchObject({ sequenceOnly: true, seq: 9 });
  });

  it.each([
    ['session.step.first-token', {}],
    ['session.step.future', {}],
    ['session.tool.durable', { id: 'call_one', data: { jobID: 'job_one' } }],
    ['session.tool.future', { id: 'call_one' }],
  ] as const)(
    'preserves sequence accounting for unprojected event %s without UI activity',
    (type, details) => {
      const events = projectV2Event({
        id: 'evt_unprojected',
        created: 50,
        type,
        durable: { aggregateID: 'ses_one', seq: 8, version: 1 },
        location: { directory: '/repo' },
        data: { sessionID: 'ses_one', assistantMessageID: 'msg_one', ...details },
      });

      expect(events).toHaveLength(1);
      expect(parseServerEvent(events[0])).toEqual({
        id: 'evt_unprojected',
        type: 'session.next.context.updated',
        sequenceOnly: true,
        seq: 8,
        workspaceDirectory: '/repo',
        properties: { sessionID: 'ses_one' },
      });
    }
  );

  it('preserves execution interruption before idle and advances the durable sequence once', () => {
    const events = projectV2Event({
      id: 'evt_interrupted',
      created: 20,
      type: 'session.execution.interrupted',
      durable: { seq: 8 },
      data: { sessionID: 'ses_one' },
    }).map(parseServerEvent);
    expect(events[0]).toMatchObject({
      type: 'session.error',
      seq: 8,
      properties: { sessionID: 'ses_one', error: { name: 'MessageAbortedError' } },
    });
    expect(events[1]).toMatchObject({
      type: 'session.status',
      properties: { sessionID: 'ses_one', status: { type: 'idle' } },
    });
    expect(events[1]?.seq).toBeUndefined();
  });

  it('delivers execution failures before idle and advances the durable sequence once', () => {
    const events = projectV2Event(
      {
        id: 'evt_failed',
        created: 20,
        type: 'session.execution.failed',
        durable: { seq: 8 },
        data: {
          sessionID: 'ses_one',
          error: { type: 'api', message: 'Provider failed', status: 503 },
        },
      },
      { hasAssistant: true }
    ).map(parseServerEvent);
    expect(events[0]).toMatchObject({
      type: 'session.error',
      seq: 8,
      properties: { error: { data: { message: 'Provider failed', statusCode: 503 } } },
    });
    expect(events[1]).toMatchObject({
      type: 'session.status',
      properties: { status: { type: 'idle' } },
    });
    expect(events[1]?.seq).toBeUndefined();
  });

  describe('the message that carries an execution failure', () => {
    const refusal = { type: 'provider.unknown', message: 'Request refused' };
    const aborted = { type: 'aborted', message: 'Interrupted repeatedly' };
    const step = { sessionID: 'ses_one', assistantMessageID: 'msg_step' };
    const started = ['session.step.started', step] as const;

    it.each([
      [
        'the failed step',
        [started, ['session.step.failed', { ...step, error: refusal }]],
        'msg_step',
      ],
      [
        'a failed step whose start was missed',
        [['session.step.failed', { ...step, error: refusal }]],
        'msg_step',
      ],
      ['the turn end when no step failed', [started], 'msg_end'],
      [
        'the turn end after an aborted step',
        [started, ['session.step.failed', { ...step, error: aborted }]],
        'msg_end',
      ],
      [
        'the turn end for a new prompt after a failed step',
        [
          ['session.step.failed', { ...step, error: refusal }],
          ['session.inbox.enqueued', { inboxID: 'msg_user', item: { type: 'user' } }],
          ['session.inbox.delivered', { inboxID: 'msg_user' }],
        ],
        'msg_end',
      ],
    ] as const)('is %s', (_name, before, failedMessageID) => {
      const adapter = new OpenCodeV2Adapter(async () => ({ data: [] }));
      for (const [type, data] of before) adapter.observe(type, { sessionID: 'ses_one', ...data });
      const data = { sessionID: 'ses_one', error: refusal };
      adapter.observe('session.execution.failed', data, 'evt_end');
      const events = projectV2Event(
        { id: 'evt_end', created: 20, type: 'session.execution.failed', durable: { seq: 8 }, data },
        adapter.eventContext('ses_one')
      ).map(parseServerEvent);

      expect(events.find((event) => event?.type === 'session.error')).toMatchObject({
        properties: { sessionID: 'ses_one', failedMessageID },
      });
      // A separate row would repeat an error that the failed step already shows.
      if (failedMessageID === 'msg_step')
        expect(events.some((event) => event?.type === 'message.updated')).toBe(false);
    });
  });

  it('reports exhausted native recovery as a terminal failure before idle', () => {
    const failureMessage =
      'Execution was interrupted repeatedly and will not be resumed automatically.';
    const events = projectV2Event({
      id: 'evt_exhausted',
      created: 20,
      type: 'session.execution.failed',
      durable: { seq: 8 },
      data: { sessionID: 'ses_one', error: { type: 'aborted', message: failureMessage } },
    }).map(parseServerEvent);

    expect(events[0]).toMatchObject({
      type: 'message.updated',
      properties: { info: { error: { data: { message: failureMessage } } } },
    });
    expect(events[1]).toMatchObject({
      type: 'session.error',
      properties: { error: { data: { message: failureMessage } } },
    });
    expect(events[2]).toMatchObject({
      type: 'session.status',
      properties: { status: { type: 'idle' } },
    });
  });

  it('creates an error row before reporting a pre-turn authentication failure', () => {
    const events = projectV2Event(
      {
        id: 'evt_failed',
        created: 20,
        type: 'session.execution.failed',
        durable: { seq: 8 },
        data: { sessionID: 'ses_one', error: { type: 'unknown', message: 'Request failed: 401' } },
      },
      { agent: 'build', model: { providerID: 'openai', id: 'model' }, parentID: 'msg_user' }
    ).map(parseServerEvent);
    expect(events[0]).toMatchObject({
      type: 'message.updated',
      properties: {
        info: {
          id: 'msg_failed',
          parentID: 'msg_user',
          role: 'assistant',
          providerID: 'openai',
          error: { data: { statusCode: 401 } },
        },
      },
    });
    expect(events[1]).toMatchObject({ type: 'session.error', seq: 8 });
    expect(events[2]).toMatchObject({
      type: 'session.status',
      properties: { status: { type: 'idle' } },
    });
    expect(events.filter((event) => event?.seq !== undefined)).toHaveLength(1);
  });

  it('retains synthetic notices while paginating past internal instructions', async () => {
    const wire = vi.fn(async (_method: string, path: string) => {
      if (path.endsWith('/inbox')) return { data: [] };
      const cursor = new URL(path, 'http://localhost').searchParams.get('cursor');
      if (!cursor)
        return {
          data: [
            {
              id: 'msg_catalog',
              type: 'system',
              text: 'The Code Mode tool catalog has changed.',
              time: { created: 3 },
            },
            {
              id: 'msg_restart',
              type: 'synthetic',
              text: 'The server restarted while you were working.',
              time: { created: 2 },
            },
          ],
          cursor: { next: 'older' },
        };
      expect(cursor).toBe('older');
      return {
        data: [{ id: 'msg_user', type: 'user', text: 'Continue', time: { created: 1 } }],
        cursor: {},
      };
    });
    const adapter = new OpenCodeV2Adapter(wire);
    const page = await adapter.request('GET', '/session/ses_one/message?limit=2', undefined, {
      captureNextCursor: true,
    });
    expect(page).toMatchObject({
      data: [
        { info: { id: 'msg_user', role: 'user' }, parts: [{ text: 'Continue' }] },
        {
          info: { id: 'msg_restart', role: 'user' },
          parts: [{ synthetic: true, text: 'The server restarted while you were working.' }],
        },
      ],
      nextCursor: undefined,
    });
    expect(asRecord(page)?.data).toHaveLength(2);
    expect(wire).toHaveBeenCalledTimes(3);
  });

  it('adds recorded shell-step files only to claude-agent steps', async () => {
    const shellStep = (id: string, providerID: string, created: number) => ({
      id,
      type: 'assistant',
      agent: 'build',
      model: { providerID, id: 'model' },
      time: { created, completed: created + 1 },
      content: [
        {
          type: 'tool',
          id: `call_${id}`,
          name: 'shell',
          time: { created },
          state: {
            status: 'completed',
            input: { command: 'sed -i s/a/b/ src/a.ts' },
            content: [{ type: 'text', text: '' }],
          },
        },
      ],
      snapshot: { start: 'a'.repeat(40), end: 'b'.repeat(40), files: ['src/a.ts', 'src/b.ts'] },
    });
    const user = {
      id: 'msg_user',
      type: 'user',
      text: 'Edit',
      time: { created: 1 },
      files: [],
      agents: [],
      skills: [],
    };
    const paths: string[] = [];
    const wire = async (_method: string, path: string) => {
      paths.push(path);
      if (path.endsWith('/inbox')) return { data: [] };
      if (path === '/api/session/ses_one')
        return { data: { id: 'ses_one', projectID: 'project', location: { directory: '/repo' } } };
      if (path.endsWith('/message/msg_claude')) return { data: records[0] };
      return { data: records, cursor: {} };
    };
    let records: unknown[] = [shellStep('msg_openai', 'openai', 2), user];
    const adapter = new OpenCodeV2Adapter(wire);
    const parts = async () =>
      // SAFETY: The adapter returns projected message entries for this route.
      (
        (await adapter.request('GET', '/session/ses_one/message?directory=%2Frepo', undefined)) as {
          parts: UnknownRecord[];
        }[]
      ).flatMap((entry) => entry.parts.map((part) => part.tool ?? part.type));

    // Another provider's step reads nothing more and gains nothing.
    expect(await parts()).toEqual(['text', 'bash']);
    expect(paths).not.toContain('/api/session/ses_one');

    records = [shellStep('msg_claude', 'claude-agent', 3), ...records];
    expect(await parts()).toEqual(['text', 'bash', 'bash', 'varro_step_files']);
    expect(paths.filter((path) => path === '/api/session/ses_one')).toHaveLength(1);
    // SAFETY: The adapter returns one projected message entry for this route.
    const single = (await adapter.request(
      'GET',
      '/session/ses_one/message/msg_claude',
      undefined
    )) as { parts: UnknownRecord[] };
    expect(single.parts.map((part) => part.tool)).toEqual(['bash', 'varro_step_files']);
  });

  it('hides v2 control records and retains failures when history is reopened', async () => {
    const records = [
      { id: 'msg_failed', type: 'idle', outcome: 'failed', time: { created: 4 } },
      {
        id: 'msg_user',
        type: 'user',
        text: 'Test message',
        time: { created: 3 },
        files: [],
        agents: [],
        skills: [],
      },
      {
        id: 'msg_model',
        type: 'model-switched',
        model: { providerID: 'openai', id: 'model' },
        time: { created: 2 },
      },
      { id: 'msg_agent', type: 'agent-switched', agent: 'build', time: { created: 1 } },
    ];
    const wire = async (_method: string, path: string) => ({
      data: path.endsWith('/inbox') ? [] : records,
      cursor: {},
    });
    const adapter = new OpenCodeV2Adapter(wire);
    adapter.observe(
      'session.execution.failed',
      { sessionID: 'ses_one', error: { type: 'unknown', message: 'Request failed: 401' } },
      'evt_failed'
    );
    const messages = await adapter.request('GET', '/session/ses_one/message', undefined);
    expect(messages).toMatchObject([
      {
        info: {
          id: 'msg_user',
          role: 'user',
          agent: 'build',
          model: { providerID: 'openai', modelID: 'model' },
        },
        parts: [{ text: 'Test message' }],
      },
      {
        info: {
          id: 'msg_failed',
          role: 'assistant',
          parentID: 'msg_user',
          error: { data: { statusCode: 401, message: 'Request failed: 401' } },
        },
      },
    ]);
    expect(messages).toHaveLength(2);
    const reopened = await new OpenCodeV2Adapter(wire).request(
      'GET',
      '/session/ses_one/message',
      undefined
    );
    expect(reopened).toMatchObject([
      { info: { id: 'msg_user' } },
      {
        info: {
          id: 'msg_failed',
          error: { data: { message: expect.stringContaining('Check the provider connection') } },
        },
      },
    ]);
    expect(reopened).toHaveLength(2);
  });

  it.each([false, true])(
    'keeps exhausted recovery visible after an aborted step, paginated: %s',
    async (paginated) => {
      const error = {
        type: 'aborted',
        message: 'Execution was interrupted repeatedly and will not be resumed automatically.',
      };
      const failure = {
        id: 'msg_failed',
        type: 'idle',
        outcome: 'failed',
        time: { created: 3 },
        error,
      };
      const preceding = [
        {
          id: 'msg_step',
          type: 'assistant',
          model: { providerID: 'fixture', id: 'fixture' },
          time: { created: 2, completed: 3 },
          content: [],
          error,
        },
        { id: 'msg_user', type: 'user', time: { created: 1 }, text: 'Run' },
      ];
      const adapter = new OpenCodeV2Adapter(async (_method, path) => {
        if (path.endsWith('/inbox')) return { data: [] };
        if (path.includes('cursor=previous')) return { data: preceding, cursor: {} };
        return paginated
          ? { data: [failure], cursor: { next: 'previous' } }
          : { data: [failure, ...preceding], cursor: {} };
      });
      const messages = await adapter.request(
        'GET',
        `/session/ses_one/message?limit=${paginated ? 1 : 3}`,
        undefined
      );
      expect(messages).toMatchObject([
        ...(paginated ? [] : [{ info: { id: 'msg_user' } }, { info: { id: 'msg_step' } }]),
        {
          info: {
            id: 'msg_failed',
            parentID: 'msg_user',
            error: { name: 'UnknownError', data: { message: error.message } },
          },
        },
      ]);
    }
  );

  it('keeps a cached authentication failure attached to its original provider', async () => {
    const adapter = new OpenCodeV2Adapter(async (_method, path) => ({
      data: path.endsWith('/inbox')
        ? []
        : [{ id: 'msg_failed', type: 'idle', outcome: 'failed', time: { created: 4 } }],
      cursor: {},
    }));
    adapter.observe('session.model.selected', {
      sessionID: 'ses_one',
      model: { providerID: 'openai', id: 'original' },
    });
    adapter.observe(
      'session.execution.failed',
      { sessionID: 'ses_one', error: { type: 'unknown', message: 'Request failed: 401' } },
      'evt_failed'
    );
    adapter.observe('session.model.selected', {
      sessionID: 'ses_one',
      model: { providerID: 'different', id: 'recovery' },
    });
    expect(
      await adapter.request('GET', '/session/ses_one/message?limit=1', undefined)
    ).toMatchObject([
      {
        info: {
          providerID: 'openai',
          modelID: 'original',
          error: { data: { providerID: 'openai', statusCode: 401 } },
        },
      },
    ]);
  });

  it('maps v2 provider updates to a recognized catalog event', () => {
    expect(
      parseServerEvent(
        projectV2Event({ id: 'evt_provider', type: 'provider.updated', data: {} })[0]
      )?.type
    ).toBe('catalog.updated');
  });

  it('reports a remotely resolved permission using the stale-request error contract', async () => {
    const wire = vi.fn(async () => ({ data: [] }));
    const adapter = new OpenCodeV2Adapter(wire);
    adapter.observe('permission.asked', { id: 'perm_one', sessionID: 'ses_child' });
    adapter.observe('permission.replied', { requestID: 'perm_one', sessionID: 'ses_child' });

    await expect(
      adapter.request('POST', '/permission/perm_one/reply', { reply: 'always' })
    ).rejects.toThrow('404 Permission request not found: perm_one');
    expect(wire).toHaveBeenCalledTimes(1);
    expect(wire).toHaveBeenCalledWith(
      'GET',
      '/api/permission/request',
      undefined,
      expect.anything()
    );
  });

  it('does not discard requests when the server rejects the reply', async () => {
    const calls: string[] = [];
    const adapter = new OpenCodeV2Adapter(async (_method, path, body) => {
      calls.push(path);
      if (path.endsWith('/reply')) {
        expect(body).toEqual({ decision: 'once', message: undefined });
        throw new Error('503 busy');
      }
      throw new Error('Unexpected snapshot request');
    });
    adapter.observe('permission.asked', { id: 'perm_one', sessionID: 'ses_child' });
    await expect(
      adapter.request('POST', '/permission/perm_one/reply', { reply: 'once' })
    ).rejects.toThrow('503 busy');
    await expect(
      adapter.request('POST', '/permission/perm_one/reply', { reply: 'once' })
    ).rejects.toThrow('503 busy');
    expect(calls).toEqual([
      '/api/session/ses_child/permission/perm_one/reply',
      '/api/session/ses_child/permission/perm_one/reply',
    ]);
  });

  it('sends rejection feedback with the V1 rejection wording and drops it for approvals', async () => {
    const bodies: unknown[] = [];
    const adapter = new OpenCodeV2Adapter(async (_method, path, body) => {
      if (path.endsWith('/reply')) {
        bodies.push(body);
        return undefined;
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    for (const [id, reply, feedback] of [
      ['perm_reject', 'reject', '  Use the existing helper instead.  '],
      ['perm_blank', 'reject', '   '],
      ['perm_once', 'once', 'ignored'],
    ] as const) {
      adapter.observe('permission.asked', { id, sessionID: 'ses_child' });
      await adapter.request('POST', `/permission/${id}/reply`, { reply, message: feedback });
    }

    expect(bodies).toEqual([
      {
        decision: 'reject',
        message:
          'The user rejected permission to use this specific tool call with the following feedback: Use the existing helper instead.',
      },
      { decision: 'reject', message: undefined },
      { decision: 'once', message: undefined },
    ]);
    expect(
      isPermissionRejectedToolError({
        status: 'error',
        error: String(asRecord(bodies[0])?.message),
      })
    ).toBe(true);
  });

  it('restores the parked fork notice without waking the model when redo fails', async () => {
    const notice = {
      id: 'msg_fork_notice_ses_one',
      type: 'synthetic',
      delivery: 'steer',
      payload: { text: 'Fork context', description: 'Fork', metadata: { source: 'parent' } },
    };
    const wire = vi.fn(async (method: string, path: string) => {
      if (method === 'GET' && path.endsWith('/inbox')) return { data: [notice] };
      if (method === 'DELETE' && path.endsWith('/revert')) throw new Error('Restore failed');
      return undefined;
    });
    const adapter = new OpenCodeV2Adapter(wire);
    await expect(adapter.request('POST', '/session/ses_one/unrevert', {})).rejects.toThrow(
      'Restore failed'
    );
    expect(wire).toHaveBeenCalledWith(
      'DELETE',
      `/api/session/ses_one/inbox/${notice.id}`,
      undefined,
      expect.anything()
    );
    expect(wire).toHaveBeenLastCalledWith(
      'POST',
      '/api/session/ses_one/synthetic',
      { ...notice.payload, id: notice.id, delivery: 'steer', resume: false },
      expect.anything()
    );
  });

  it('lets redo resume a real prompt alongside the fork notice in original order', async () => {
    const writes: string[] = [];
    const adapter = new OpenCodeV2Adapter(async (method, path) => {
      if (method !== 'GET') {
        writes.push(`${method} ${path}`);
        return undefined;
      }
      if (path.endsWith('/inbox'))
        return {
          data: [
            { type: 'synthetic', id: 'msg_fork_notice_ses_one', payload: { text: 'Fork context' } },
            { type: 'user', id: 'msg_user', delivery: 'steer' },
          ],
        };
      return {
        data: {
          id: 'ses_one',
          location: { directory: '/repo' },
          title: 'Fork',
          time: { created: 1, updated: 2 },
        },
      };
    });
    await adapter.request('POST', '/session/ses_one/unrevert', {});
    expect(writes).toEqual(['DELETE /api/session/ses_one/revert']);
  });

  it('commits a staged rewind and returns the refreshed session', async () => {
    let committed = false;
    const adapter = new OpenCodeV2Adapter(async (method, path) => {
      if (method === 'POST' && path === '/api/session/ses_one/revert/commit') {
        committed = true;
        return undefined;
      }
      if (method === 'GET' && path === '/api/session/ses_one')
        return {
          data: {
            id: 'ses_one',
            projectID: 'project-1',
            location: { directory: '/repo' },
            title: committed ? 'After the rewind' : 'Before the rewind',
            time: { created: 1, updated: committed ? 3 : 2 },
          },
        };
      return { data: [] };
    });

    await expect(
      adapter.request('POST', '/session/ses_one/revert-commit', undefined)
    ).resolves.toMatchObject({ id: 'ses_one', title: 'After the rewind', time: { updated: 3 } });
  });

  it.each([true, undefined])(
    'preserves optional paste=%s for MCP OAuth and forwards redirect URLs',
    async (paste) => {
      const redirect = 'http://127.0.0.1:1455/callback?code=a%2Bb&state=opaque%2Fstate';
      const wire = vi.fn(async (method: string, path: string) => {
        const route = new URL(path, 'http://localhost').pathname;
        if (route === '/api/mcp')
          return {
            data: [
              {
                name: 'fixture',
                integrationID: 'fixture-integration',
                status: { status: 'connected' },
              },
            ],
          };
        if (route === '/api/integration/fixture-integration')
          return { data: { methods: [{ id: 'login', type: 'oauth' }] } };
        if (route.endsWith('/connect/oauth'))
          return {
            data: {
              attemptID: 'attempt-one',
              url: 'https://example.test/login',
              mode: 'auto',
              paste,
            },
          };
        if (method === 'POST' && route.endsWith('/complete')) return null;
        if (route.endsWith('/connect/oauth/attempt-one')) return { data: { status: 'complete' } };
        throw new Error(`Unexpected OAuth request ${method} ${path}`);
      });
      const adapter = new OpenCodeV2Adapter(wire);
      const expected = {
        authorizationUrl: 'https://example.test/login',
        oauthState: 'attempt-one',
      };
      expect(await adapter.request('POST', '/mcp/fixture/auth', {})).toStrictEqual(
        paste === true ? { ...expected, paste: true } : expected
      );
      expect(
        await adapter.request('POST', '/mcp/fixture/auth/callback', { code: redirect })
      ).toEqual({ status: 'connected' });
      expect(wire).toHaveBeenCalledWith(
        'POST',
        '/api/integration/fixture-integration/connect/oauth/attempt-one/complete',
        { code: redirect },
        expect.objectContaining({ unscoped: true })
      );
    }
  );

  it('uses native OAuth attempts for MCP authentication and waits for completion', async () => {
    const opened = vi.fn(async () => true);
    const adapter = new OpenCodeV2Adapter(
      async (method, path, body) => {
        const route = new URL(path, 'http://localhost').pathname;
        if (route === '/api/mcp')
          return { data: [{ name: 'fixture', integrationID: 'fixture-integration' }] };
        if (route === '/api/integration/fixture-integration')
          return { data: { methods: [{ id: 'login', type: 'oauth', label: 'Sign in' }] } };
        if (route.endsWith('/connect/oauth') && method === 'POST') {
          expect(body).toMatchObject({ methodID: 'login' });
          return {
            data: {
              attemptID: 'attempt-one',
              url: 'https://example.com/fixture-auth',
              mode: 'auto',
              instructions: 'Sign in',
            },
          };
        }
        if (route.endsWith('/connect/oauth/attempt-one')) return { data: { status: 'complete' } };
        throw new Error(`Unexpected OAuth request ${method} ${route}`);
      },
      undefined,
      opened
    );
    expect(await adapter.request('POST', '/mcp/fixture/auth/authenticate', {})).toBe(true);
    expect(opened).toHaveBeenCalledWith('https://example.com/fixture-auth');
  });

  it.each(['before-request', 'during-read'])(
    'does not save local annotations when cancelled %s',
    async (when) => {
      const directory = await annotationDirectory('cancelled-annotations-');
      const state = new OpenCodeV2SessionState(directory);
      const wire = vi.fn();
      const adapter = new OpenCodeV2Adapter(wire, state);
      await state.update('ses_fixture', { metadata: { label: 'original' } });
      const controller = new AbortController();
      if (when === 'before-request') controller.abort(new Error('Cancelled fixture request'));
      else {
        const read = state.read.bind(state);
        vi.spyOn(state, 'read').mockImplementationOnce(async (id) => {
          controller.abort(new Error('Cancelled fixture request'));
          return read(id);
        });
      }

      await expect(
        adapter.request(
          'PATCH',
          '/session/ses_fixture',
          {
            metadata: { label: 'cancelled' },
          },
          { signal: controller.signal }
        )
      ).rejects.toThrow('Cancelled fixture request');

      expect(await state.read('ses_fixture')).toEqual({
        metadata: { label: 'original' },
        time: {},
      });
      expect(wire).not.toHaveBeenCalled();
    }
  );

  it('persists host annotations without issuing unsupported native patches', async () => {
    const directory = await annotationDirectory('annotations-');
    const session: SessionInfo = {
      id: 'ses_local',
      title: 'Original',
      projectID: 'project',
      location: { directory: '/repo' },
      time: { created: 1, updated: 2 },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    const wire = vi.fn(async () => ({ data: session }));
    const state = new OpenCodeV2SessionState(directory);
    const adapter = new OpenCodeV2Adapter(wire, state);
    expect(
      normalizeRecycleBinSession(await adapter.request('GET', '/session/ses_local', undefined))
    ).toMatchObject({
      id: session.id,
      directory: '/repo',
      version: '2',
    });
    wire.mockClear();
    const metadata = { varro: { permissionMode: 'auto' } };
    await adapter.request('PATCH', '/session/ses_local', { metadata });
    expect(wire.mock.calls).toHaveLength(1);
    expect(
      asRecord(
        await new OpenCodeV2Adapter(wire, new OpenCodeV2SessionState(directory)).request(
          'GET',
          '/session/ses_local',
          undefined
        )
      )?.metadata
    ).toEqual(metadata);
    expect(JSON.parse(await readFile(join(directory, 'ses_local.json'), 'utf8'))).toMatchObject({
      metadata,
    });
    await expect(state.read('../escape')).rejects.toThrow('Invalid OpenCode session ID');
  });
});

describe('OpenCodeV2Adapter turn diffs', () => {
  it.each([
    ['the user prompt that opened an assistant reply', 'msg_assistant', '?from=msg_user'],
    ['a requested user prompt', 'msg_user', '?from=msg_user'],
    ['an older message outside the recent page as given', 'msg_old', '?from=msg_old'],
  ])('anchors a diff on %s', async (_label, messageID, query) => {
    const wire = vi.fn(async (_method: string, path: string) => {
      if (path.startsWith('/api/session/ses_one/message?'))
        return {
          data: [
            { id: 'msg_assistant', type: 'assistant' },
            { id: 'msg_user', type: 'user' },
            { id: 'msg_previous', type: 'assistant' },
          ],
          cursor: {},
        };
      if (path.startsWith('/api/session/ses_one/diff')) return { data: [{ file: 'a.ts' }] };
      throw new Error(`Unexpected request: ${path}`);
    });
    const adapter = new OpenCodeV2Adapter(wire);

    await expect(
      adapter.request('GET', `/session/ses_one/diff?messageID=${messageID}`, undefined)
    ).resolves.toEqual([{ file: 'a.ts' }]);

    expect(wire).toHaveBeenCalledWith(
      'GET',
      '/api/session/ses_one/message?limit=200&order=desc',
      undefined,
      expect.anything()
    );
    expect(wire).toHaveBeenCalledWith(
      'GET',
      `/api/session/ses_one/diff${query}`,
      undefined,
      expect.anything()
    );
  });
});

describe('OpenCodeV2Adapter turn diffs without an anchor', () => {
  it('returns no diff for a reply whose opening prompt is outside the scanned page', async () => {
    const wire = vi.fn(async (_method: string, path: string) => {
      if (path.startsWith('/api/session/ses_one/message?'))
        return { data: [{ id: 'msg_assistant', type: 'assistant' }], cursor: {} };
      throw new Error(`Unexpected request: ${path}`);
    });

    await expect(
      new OpenCodeV2Adapter(wire).request(
        'GET',
        '/session/ses_one/diff?messageID=msg_assistant',
        undefined
      )
    ).resolves.toEqual([]);
    expect(wire.mock.calls.some(([, path]) => path.includes('/diff'))).toBe(false);
  });
});
