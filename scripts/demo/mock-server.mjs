import { EventEmitter } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import edition from './edition.json' with { type: 'json' };

// The recorder bundles this module in place of the network transport, only in its
// disposable extension copy. No listener, CLI, provider credentials or session DB.
export class RestartBlockedError extends Error {}

// The recorder resolves the newest published release before launching VS Code.
const opencodeVersion = process.env.VARRO_DEMO_OPENCODE_VERSION;
if (!opencodeVersion) throw new Error('Missing demo OpenCode version');
const rootID = 'ses_browser_picker';
const childID = 'ses_browser_review';
const mcpServers = { atlassian: false, 'browser-bridge': true, control: true, lightpanda: false };
const providers = edition.providers.map(({ id, name, models, context, catalogOnly = [] }) => ({
  id,
  name,
  source: 'api',
  models: Object.fromEntries([
    ...catalogOnly.map((modelID) => [modelID, { id: modelID, name: modelID }]),
    ...models.map(({ id: modelID, name: modelName, context: modelContext, noVariants }) => [
      modelID,
      {
        id: modelID,
        name: modelName,
        capabilities: {
          reasoning: !noVariants,
          vision: true,
          toolcall: true,
          input: { text: true, image: true, pdf: true },
        },
        limit: { context: modelContext ?? context, output: 32000 },
        cost: { input: 0, output: 0 },
        variants: noVariants ? {} : { medium: {}, high: {} },
      },
    ]),
  ]),
}));

export class ProviderLimitService {
  shouldClearCache() {
    return false;
  }
  clearCache() {}
  dispose() {}
  // Matches the shape of a Claude Code subscription quota: percent-used
  // windows, the plan name, and available usage-limit resets.
  async get(providerID, modelID) {
    const checkedAt = Date.now();
    const hour = 3_600_000;
    const window = (id, label, percent, resetAt) => ({
      id,
      label,
      unit: 'unknown',
      remaining: 100 - percent,
      limit: 100,
      percent,
      resetAt,
    });
    return {
      providerID,
      modelID,
      checkedAt,
      source: 'provider',
      status: 'available',
      planName: 'Max 5x',
      windows: [
        window('five_hour', '5-Hour Limit', 15, checkedAt + 50 * 60_000),
        window('seven_day', 'Weekly All-Model', 33, checkedAt + 96 * hour),
        window('seven_day_fable', 'Weekly Fable', 10, checkedAt + 96 * hour),
      ],
      usageLimitResets: {
        availableCount: 2,
        credits: [
          { title: 'Full reset', expiresAt: checkedAt + 20 * 24 * hour },
          { title: 'Fable reset', expiresAt: checkedAt + 27 * 24 * hour },
        ],
      },
    };
  }
}

export class OpenCodeServer extends EventEmitter {
  url = 'http://127.0.0.1:1';
  apiVersion = 2;
  isAttachOnly = true;
  status = { state: 'stopped' };
  messages = new Map();
  statuses = {};
  sessions = [];
  turn = 0;
  pending = null;
  steering = null;
  todos = [];
  sequence = 0;
  diffs = [];

  constructor() {
    super();
    this.directory = process.env.VARRO_DEMO_WORKSPACE;
    if (!this.directory || !process.env.VARRO_TEST_STATE_ROOT)
      throw new Error('Missing isolated demo workspace');
    this.session(rootID, edition.title);
    this.session('ses_guide', 'Browser quickstart notes');
    this.session('ses_catalog', 'Check worker capabilities');
    this.seedExchange(rootID, edition.openingQuestion, edition.openingAnswer);
    this.seedExchange(
      'ses_guide',
      'Where is the Browser Bridge quickstart?',
      'Start with `docs/quickstart.md` in the Browser Bridge repo. It covers connecting a Chrome window.'
    );
    this.seedExchange(
      'ses_catalog',
      'Check which workers are available.',
      'I’ll check the worker list before choosing where to open a browser.'
    );
    this.statuses.ses_catalog = { type: 'busy' };
    // Rich Markdown for the side panel once the main chat moves to an editor.
    this.session('ses_routing', edition.richTitle);
    this.seedExchange('ses_routing', edition.richQuestion, edition.richAnswer);
  }

  seedExchange(sessionID, prompt, text) {
    const agent = 'build';
    const model = edition.openingModel;
    const created = Date.now() - 45000;
    const user = this.message(sessionID, { role: 'user', agent, model, time: { created } }, [
      { type: 'text', text: prompt },
    ]);
    this.message(
      sessionID,
      {
        role: 'assistant',
        parentID: user.info.id,
        time: { created: created + 200, completed: created + 2100 },
        finish: 'stop',
        agent,
        mode: agent,
        ...model,
        path: { cwd: this.directory, root: this.directory },
        tokens: { input: 20, output: 44, reasoning: 0, cache: { read: 860, write: 0 } },
        cost: 0,
      },
      [{ type: 'text', text }]
    );
  }

  session(id, title, parentID) {
    const now = Date.now();
    const item = {
      id,
      title,
      parentID,
      directory: this.directory,
      projectID: 'control',
      version: '2',
      time: { created: now - 60000, updated: now },
      permission: [],
    };
    this.sessions.push(item);
    this.messages.set(id, []);
    return item;
  }
  start() {
    this.status = { state: 'running', url: this.url, version: opencodeVersion, apiVersion: 2 };
    this.emit('status', this.status);
    return this.url;
  }
  async readServerInfo() {
    return { health: { healthy: true, version: opencodeVersion } };
  }
  disconnect() {
    this.removeAllListeners();
  }
  getWorkspaceCwd() {
    return this.directory;
  }
  // The scripted replay has no background processes to judge.
  setBackgroundJudgeModelResolver() {}
  rescopeEventStream() {
    return { state: 'active' };
  }
  event(type, properties) {
    this.emit('event', { type, properties, workspaceDirectory: this.directory });
  }
  statusEvent(sessionID, type) {
    this.statuses[sessionID] = { type };
    this.event('session.status', { sessionID, status: { type } });
  }
  message(sessionID, info, parts = []) {
    const entry = {
      info: {
        id: `msg_demo_${++this.sequence}`,
        time: { created: Date.now() },
        sessionID,
        ...info,
      },
      parts: [],
    };
    this.messages.get(sessionID).push(entry);
    this.event('message.updated', { info: entry.info });
    for (const part of parts) this.part(entry, part);
    return entry;
  }
  part(entry, data) {
    const part = {
      ...data,
      id: data.id ?? `prt_demo_${++this.sequence}`,
      sessionID: entry.info.sessionID,
      messageID: entry.info.id,
    };
    entry.parts.push(part);
    this.event('message.part.updated', { part });
    return part;
  }
  completed(entry) {
    entry.info.time.completed = Date.now();
    entry.info.finish = 'stop';
    this.event('message.updated', { info: entry.info });
  }
  async ask(kind, request) {
    if (this.pending) throw new Error('Previous demo decision still pending');
    const { promise, resolve } = Promise.withResolvers();
    this.pending = { kind, request, resolve };
    this.event(`${kind}.asked`, request);
    await promise;
  }
  async releaseDecisions(answer) {
    const base = { sessionID: rootID };
    await this.ask('permission', {
      ...base,
      id: 'per_read',
      permission: 'read',
      patterns: ['docs/browser.md'],
      metadata: { path: 'docs/browser.md' },
    });
    this.part(answer, {
      type: 'text',
      text: 'Read the updated browser guide. The picker is ready for a release note.',
    });
    await delay(600);
    await this.ask('question', {
      ...base,
      id: 'que_audience',
      questions: [
        {
          header: 'Release note',
          question: 'Who will read the release note?',
          options: [
            { label: 'New users', description: 'Lead with the open Chrome tab.' },
            { label: 'Fleet operators', description: 'Lead with the worker browser.' },
          ],
        },
      ],
    });
  }
  async reply(payload, first) {
    const sessionID = rootID;
    const model = payload.model ?? edition.selected;
    const agent = 'build';
    this.statusEvent(sessionID, 'busy');
    const user = this.message(
      sessionID,
      {
        role: 'user',
        id: payload.messageID ?? `msg_user_${this.turn}`,
        agent,
        model,
        followupTitle: payload.followupTitle,
      },
      payload.parts
    );
    const assistantInfo = {
      role: 'assistant',
      parentID: user.info.id,
      agent,
      mode: agent,
      ...model,
      path: { cwd: this.directory, root: this.directory },
      cost: 0,
      // Most of each prompt is a cached prefix, so the usage report shows a
      // realistic cache rate near 98%.
      tokens: { input: 260, output: 540, reasoning: 220, cache: { read: 13540, write: 0 } },
    };
    let answer = this.message(sessionID, assistantInfo);
    if (first) {
      await this.stream(
        answer,
        'I’ll clone both repositories into `tmp/`, compare their browser guides, and check which tool can reach your open tab.'
      );
      const clone =
        'git clone --depth 1 https://github.com/koltyakov/control tmp/control && git clone --depth 1 https://github.com/koltyakov/browser-bridge tmp/browser-bridge';
      await this.tool(
        answer,
        'bash',
        { command: clone, description: 'Clone both repositories into tmp/' },
        'Cloned control and browser-bridge into tmp/.',
        { title: 'Clone both repositories into tmp/', metadata: { exit: 0 } }
      );
      const child = this.session(childID, 'Compare the two browser guides', sessionID);
      this.event('session.created', { info: child });
      this.statusEvent(childID, 'busy');
      const start = Date.now();
      const input = {
        description: child.title,
        subagent_type: 'review',
        prompt: 'Check docs/browser.md in Control and docs/quickstart.md in Browser Bridge.',
      };
      const task = this.part(answer, {
        type: 'tool',
        tool: 'task',
        callID: 'task_guides',
        state: {
          status: 'running',
          input,
          title: child.title,
          metadata: { sessionId: childID },
          time: { start },
        },
      });
      await delay(1100);
      const request = this.message(childID, { role: 'user', agent: 'review', model }, [
        { type: 'text', text: input.prompt },
      ]);
      this.completed(
        this.message(childID, { ...assistantInfo, parentID: request.info.id, agent: 'review' }, [
          {
            type: 'text',
            text: 'Browser Bridge uses the enabled Chrome window. Control runs a separate browser on a worker.',
          },
        ])
      );
      task.state = {
        ...task.state,
        status: 'completed',
        output: 'Compared the browser guides in both temporary clones.',
        time: { start, end: Date.now() },
      };
      this.event('message.part.updated', { part: task });
      this.statusEvent(childID, 'idle');
      const guide = path.join(this.directory, 'docs/browser.md');
      await this.tool(
        answer,
        'read',
        { filePath: guide },
        readFileSync(guide, 'utf8').split('\n').slice(0, 12).join('\n'),
        { title: 'docs/browser.md' }
      );
      await this.stream(
        answer,
        'Both guides cover setup, but neither says when to pick which browser. Checking the live connections next.'
      );
      for (const [tool, parameters, output] of [
        ['control_control_nodes', { compact: true }, 'Worker discovery returned an online worker.'],
        [
          'browser-bridge_browser_call',
          { method: 'health.ping' },
          'Chrome extension connected. Window access disabled.',
        ],
      ]) {
        const time = Date.now();
        const call = this.part(answer, {
          type: 'tool',
          tool,
          callID: tool,
          state: { status: 'running', input: parameters, time: { start: time } },
        });
        await delay(900);
        call.state = {
          status: 'completed',
          input: parameters,
          output,
          time: { start: time, end: Date.now() },
        };
        this.event('message.part.updated', { part: call });
      }
      const filename = 'docs/browser.md';
      const file = path.join(this.directory, filename);
      const before = readFileSync(file, 'utf8');
      const original = '## Setup';
      const replacement =
        '## Which browser?\n\n- **My open tab:** use [Browser Bridge](https://github.com/koltyakov/browser-bridge) and enable access in that Chrome window.\n- **A worker browser:** use Control to run a separate browser on the worker.\n\n## Setup';
      if (before.split(original).length !== 2)
        throw new Error('Browser guide no longer matches the scripted edit');
      const after = before.replace(original, replacement);
      writeFileSync(file, after);
      this.diffs = [{ file: filename, before, after, additions: 5, deletions: 0 }];
      this.part(answer, {
        type: 'tool',
        tool: 'edit',
        callID: 'edit_guide',
        state: {
          status: 'completed',
          title: filename,
          input: { filePath: file, oldString: original, newString: replacement },
          output: 'Edit applied.',
          metadata: { filediff: this.diffs[0] },
          time: { start, end: Date.now() },
        },
      });
    }
    let text = first ? edition.reply : edition.followupReply;
    if (this.turn === 3) {
      await this.releaseDecisions(answer);
      text = edition.releaseReply;
    }
    if (this.turn === 4) {
      this.steering = Promise.withResolvers();
      this.updateTodos(answer, false);
      const steer = await this.steering.promise;
      answer.info.finish = 'tool_calls';
      answer.info.time.completed = Date.now();
      this.event('message.updated', { info: answer.info });
      const instruction = this.message(
        sessionID,
        { role: 'user', id: steer.messageID, agent, model },
        steer.parts
      );
      answer = this.message(sessionID, { ...assistantInfo, parentID: instruction.info.id });
      this.steering = null;
      await delay(1200);
      writeFileSync(
        path.join(this.directory, 'RELEASE-NOTE.md'),
        `# Browser choice\n\n${edition.releaseReply}\n`,
        {
          flag: 'wx',
        }
      );
      this.updateTodos(answer, true);
      text = edition.savedReply;
    }
    if (this.turn === 5) text = edition.queuedReply;
    await this.stream(answer, text);
    this.completed(answer);
    this.statusEvent(sessionID, 'idle');
    this.event('session.idle', { sessionID });
  }
  async stream(answer, text) {
    const part = this.part(answer, { type: 'text', text: '' });
    for (const chunk of text.match(/[\s\S]{1,6}/gu)) {
      await delay(edition.chunkMs);
      part.text += chunk;
      this.event('message.part.delta', {
        sessionID: answer.info.sessionID,
        messageID: answer.info.id,
        partID: part.id,
        field: 'text',
        delta: chunk,
      });
    }
    this.event('message.part.updated', { part });
  }
  // Shows a tool as running, then completes it after a short pause.
  async tool(answer, tool, input, output, extra = {}) {
    const start = Date.now();
    const call = this.part(answer, {
      type: 'tool',
      tool,
      callID: `${tool}_${++this.sequence}`,
      state: { status: 'running', input, title: extra.title, time: { start } },
    });
    await delay(700);
    call.state = {
      status: 'completed',
      input,
      output,
      title: extra.title,
      metadata: extra.metadata ?? {},
      time: { start, end: Date.now() },
    };
    this.event('message.part.updated', { part: call });
  }
  updateTodos(answer, saved) {
    this.todos = [
      'Compare the browser guides',
      'Draft the announcement',
      'Save the release note',
    ].map((content, i) => ({
      id: `todo_${i}`,
      content,
      status: saved || i < 2 ? 'completed' : 'in_progress',
      priority: 'medium',
    }));
    const now = Date.now();
    this.part(answer, {
      type: 'tool',
      tool: 'todowrite',
      callID: `todos_${saved ? 'saved' : 'draft'}`,
      state: {
        status: 'completed',
        input: { todos: this.todos },
        metadata: { todos: this.todos },
        output: JSON.stringify(this.todos),
        time: { start: now, end: now },
      },
    });
    this.event('todo.updated', { sessionID: rootID, todos: this.todos });
  }
  async request(method, rawPath, body, options = {}) {
    const url = new URL(rawPath, this.url);
    const route = url.pathname;
    const page = (data) => (options.captureNextCursor ? { data } : data);
    const [, , id, action, messageID] = route.split('/');
    const session = this.sessions.find((item) => item.id === id);
    if (method === 'GET') {
      const log = /^\/api\/experimental\/session\/([^/]+)\/log$/.exec(route);
      if (log && this.messages.has(log[1]))
        return `data: ${JSON.stringify({ type: 'log.synced', aggregateID: log[1] })}\n\n`;
      switch (route) {
        case '/global/health':
          return { healthy: true, version: opencodeVersion };
        case '/config/providers':
          return {
            providers,
            default: Object.fromEntries(providers.map((p) => [p.id, Object.keys(p.models)[0]])),
          };
        case '/provider':
          return { all: providers, connected: providers.map((p) => p.id), default: {} };
        case '/config':
        case '/global/config':
          return {
            model: `${edition.openingModel.providerID}/${edition.openingModel.modelID}`,
            agents: { title: { model: edition.routes.title } },
            mcp: {
              servers: Object.fromEntries(
                Object.entries(mcpServers).map(([name, enabled]) => [name, { enabled }])
              ),
            },
          };
        case '/model/default':
          return edition.openingModel;
        case '/agent':
          return ['build', 'review'].map((name) => ({
            name,
            mode: name === 'build' ? 'primary' : 'subagent',
            permission: [],
            description: name === 'review' ? 'Compare the two browser guides' : 'Make a change',
          }));
        case '/command':
          return [
            {
              name: 'release-note',
              source: 'skill',
              template: 'Write a customer-facing release note.',
            },
          ];
        case '/skill':
          return [{ name: 'release-note', description: 'Write a customer-facing release note.' }];
        case '/project/current':
          return { id: 'control', worktree: this.directory };
        case '/session':
        case '/experimental/session':
          return page(
            this.sessions.filter((s) => url.searchParams.get('roots') !== 'true' || !s.parentID)
          );
        case '/session/status':
          return this.statuses;
        case '/mcp':
          return Object.fromEntries(
            Object.entries(mcpServers).map(([name, enabled]) => [
              name,
              { status: enabled ? 'connected' : 'disabled' },
            ])
          );
        case '/provider/auth':
          return {};
        case '/question':
        case '/permission':
          return `/${this.pending?.kind}` === route ? [this.pending.request] : [];
        case '/experimental/worktree':
        case '/lsp':
        case '/experimental/workspace/status':
          return [];
        case '/openapi.json':
          return { paths: { '/api/experimental/generate/text': { post: {} } } };
      }
      if (session) {
        if (!action) return session;
        if (action === 'children') return page(this.sessions.filter((s) => s.parentID === id));
        if (action === 'message')
          return messageID
            ? this.messages.get(id).find((m) => m.info.id === messageID)
            : page(this.messages.get(id));
        if (action === 'diff') return id === rootID ? this.diffs : [];
        if (action === 'goal') return null;
        if (action === 'step-files') return { id, files: [] };
        if (action === 'todo') return id === rootID ? this.todos : [];
        if (action === 'background-process') return [];
      }
    }
    if (method === 'PATCH' && session && !action) {
      Object.assign(session, body);
      return session;
    }
    if (
      method === 'POST' &&
      action === 'reply' &&
      this.pending &&
      route === `/${this.pending.kind}/${this.pending.request.id}/reply`
    ) {
      const { kind, request, resolve } = this.pending;
      if (kind === 'permission' && body.reply !== 'once' && body.response !== 'once')
        throw new Error('Expected a one-time approval');
      if (kind === 'question' && body.answers?.[0]?.[0] !== 'New users')
        throw new Error('Expected the release note for new users');
      this.pending = null;
      this.event(`${kind}.replied`, {
        sessionID: rootID,
        requestID: request.id,
        reply: 'once',
        answers: body.answers,
      });
      resolve();
      return true;
    }
    if (
      method === 'POST' &&
      route === '/api/experimental/generate/text' &&
      body.prompt.includes('required string "subject"')
    )
      return { data: { text: JSON.stringify({ subject: edition.commitSubject }) } };
    if (method === 'POST' && route === '/api/experimental/generate/text')
      return {
        data: {
          text: JSON.stringify({
            summary: 'The browsers keep separate sign-ins.',
            actions: this.turn === 1 ? [edition.followup] : [],
          }),
        },
      };
    if (method === 'POST' && id === rootID && action === 'prompt_async') {
      if (
        body.model?.providerID !== edition.selected.providerID ||
        body.model?.modelID !== edition.selected.modelID
      )
        throw new Error(`Expected prompts to use ${edition.selected.modelID}`);
      if (this.steering && body.parts.some((part) => part.text?.includes(edition.steerPrompt))) {
        this.steering.resolve(body);
        return null;
      }
      const expected = [
        edition.prompt,
        edition.followup.prompt,
        edition.releasePrompt,
        edition.savePrompt,
        edition.queuedPrompt,
      ][this.turn];
      if (!expected || !body.parts.some((part) => part.text?.includes(expected)))
        throw new Error(`Expected demo prompt: ${expected}`);
      this.turn += 1;
      void this.reply(body, this.turn === 1).catch((error) => {
        process.stderr.write(`Demo stream failed: ${error.stack}\n`);
        this.event('session.error', {
          sessionID: rootID,
          error: { name: 'UnknownError', data: { message: error.message } },
        });
      });
      return null;
    }
    throw new Error(`404 Unsupported demo request: ${method} ${route}`);
  }
}
