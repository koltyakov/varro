import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';
import { createOpenCodeMessageID } from '../../src/shared/opencode-id';
import type {
  AssistantMessage,
  Message,
  Part,
  PermissionRule,
  UserMessage,
} from '../../src/shared/opencode-types';
import { workspaceFolder } from './vscode';

const WORKSPACE = workspaceFolder.path;
const SESSION_ID = 'ses_guarded';
const SESSION_PATH = `/session/${SESSION_ID}`;
const MODEL = { providerID: 'test', modelID: 'test-model' };

/** The requests that change the session. A rule replacement uses all but `prompt`. */
type Step = 'metadata' | 'clear' | 'rules' | 'abort' | 'delete' | 'prompt';
type Metadata = { varro?: { permissionRulesStart?: { sessionID: string; index: number } } };
type RequestBody = {
  metadata?: Metadata;
  permission?: PermissionRule[];
  messageID?: string;
  tools?: Record<string, boolean>;
  parts?: { type: string; text?: string; synthetic?: boolean }[];
  command?: string;
};
type EventProperties = {
  info?: Message | ReturnType<V1Server['session']>;
  part?: Part;
  messageID?: string;
  status?: { type: 'busy' | 'idle' };
};

function stepOf(method: string, path: string, body: RequestBody): Step | undefined {
  if (method === 'PATCH') return body.permission ? 'rules' : 'metadata';
  if (method === 'DELETE') return 'delete';
  if (path === `${SESSION_PATH}/abort`) return 'abort';
  if (method === 'POST' && path === `${SESSION_PATH}/message`) return 'clear';
  if (path === `${SESSION_PATH}/prompt_async` || path === `${SESSION_PATH}/command`)
    return 'prompt';
  return undefined;
}

/**
 * An OpenCode V1 server with one session. As in V1, an update appends to the session's rules, a
 * message with `tools` replaces them, and a turn reads them only when it starts.
 */
export class V1Server {
  /** Every step that arrived. */
  readonly steps: Step[] = [];
  /** Every turn that started, with the rules that it uses until it ends. */
  readonly turns: { text: string; rules: PermissionRule[] }[] = [];

  private readonly handlers = new Map<Step, (apply: () => void) => void | Promise<void>>();
  private readonly messages: { info: Message; parts: Part[] }[] = [];
  private readonly streams = new Set<ServerResponse>();
  private readonly http = createServer((request, response) => {
    // Closing the connection is how a client sees a request or a reply that got lost.
    this.respond(request, response).catch(() => request.socket.destroy());
  });
  private metadata: Metadata = {
    varro: { permissionRulesStart: { sessionID: SESSION_ID, index: 0 } },
  };
  private reply: AssistantMessage | undefined;
  private lastID = 0;

  constructor(private rules: PermissionRule[]) {
    this.startTurn('Review the release');
    this.finishTurn();
    this.turns.length = 0;
  }

  async listen() {
    this.http.listen(0, '127.0.0.1');
    await once(this.http, 'listening');
  }

  get url() {
    // SAFETY: The server listens on a TCP port, so its address is never a pipe name.
    return `http://127.0.0.1:${(this.http.address() as AddressInfo).port}`;
  }

  close() {
    this.http.closeAllConnections();
    this.http.close();
  }

  /** Drops every request for this step before it has an effect, until `recover`. */
  fail(step: Step) {
    this.handlers.set(step, () => {
      throw new Error('Request lost');
    });
  }

  recover(step: Step) {
    this.handlers.delete(step);
  }

  /** Applies the next request for this step, but drops the reply. */
  loseReply(step: Step) {
    this.handlers.set(step, (apply) => {
      this.recover(step);
      apply();
      throw new Error('Reply lost');
    });
  }

  /** Runs `effect` after the next request for this step was applied, before its reply. */
  after(step: Step, effect: () => void) {
    this.handlers.set(step, (apply) => {
      this.recover(step);
      apply();
      effect();
    });
  }

  /** Keeps the next request for this step waiting, without an effect, until `release`. */
  hold(step: Step) {
    let arrived = false;
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.handlers.set(step, async (apply) => {
      this.recover(step);
      arrived = true;
      await released;
      apply();
    });
    return { arrived: () => arrived, release };
  }

  /** Starts a turn, as any client can. It runs until it is finished or aborted. */
  startTurn(text: string, messageID = createOpenCodeMessageID()) {
    this.turns.push({ text, rules: this.rules });
    this.addMessage(this.userMessage(messageID), text);
    this.reply = {
      id: createOpenCodeMessageID(),
      sessionID: SESSION_ID,
      role: 'assistant',
      parentID: messageID,
      time: { created: Date.now() },
      agent: 'build',
      mode: 'build',
      ...MODEL,
      path: { cwd: WORKSPACE, root: WORKSPACE },
      cost: 0,
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    this.addMessage(this.reply, `Reply to: ${text}`);
    this.publish('session.status', { status: { type: 'busy' } });
  }

  finishTurn(error?: AssistantMessage['error']) {
    const { reply } = this;
    if (!reply) return;
    this.reply = undefined;
    reply.time.completed = Date.now();
    if (error) reply.error = error;
    else reply.finish = 'stop';
    this.publish('message.updated', { info: reply });
    this.publish('session.status', { status: { type: 'idle' } });
    this.publish('session.idle', {});
  }

  private async respond(request: IncomingMessage, response: ServerResponse) {
    const method = request.method ?? 'GET';
    const { pathname } = new URL(request.url ?? '/', this.url);
    if (pathname === '/global/event') {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      this.streams.add(response);
      response.on('close', () => this.streams.delete(response));
      this.publish('server.connected', {});
      return;
    }
    // SAFETY: Varro is the only client. Steps read only the fields that it sends for them.
    const body = (method === 'GET' ? {} : await json(request).catch(() => ({}))) as RequestBody;
    const step = stepOf(method, pathname, body);
    if (step) {
      this.steps.push(step);
      const apply = () => this.apply(step, pathname, body);
      await (this.handlers.get(step) ?? ((run) => run()))(apply);
    }
    // V1 answers a slash command with its finished reply, and an update with the session.
    const data = body.command
      ? this.messages.at(-1)
      : !step || method === 'PATCH'
        ? this.read(pathname)
        : true;
    response.writeHead(data === undefined ? 404 : 200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(data ?? {}));
  }

  private apply(step: Step, path: string, body: RequestBody) {
    switch (step) {
      case 'metadata':
      case 'rules':
        this.metadata = body.metadata ?? this.metadata;
        this.rules = [...this.rules, ...(body.permission ?? [])];
        this.publish('session.updated', { info: this.session() });
        return;
      case 'clear':
        this.rules = Object.keys(body.tools ?? {}).map((permission) => ({
          permission,
          pattern: '*',
          action: 'allow',
        }));
        this.addMessage({ ...this.userMessage(body.messageID ?? ''), tools: body.tools });
        return;
      case 'delete': {
        if (this.reply) throw new Error('Session is busy');
        const messageID = path.split('/').at(-1);
        this.messages.splice(
          this.messages.findIndex(({ info }) => info.id === messageID),
          1
        );
        this.publish('message.removed', { messageID });
        return;
      }
      case 'abort':
        this.finishTurn({ name: 'MessageAbortedError', data: { message: 'Aborted' } });
        return;
      case 'prompt':
        this.startTurn(
          body.command
            ? `/${body.command}`
            : (body.parts?.find((part) => part.text && !part.synthetic)?.text ?? ''),
          body.messageID
        );
        this.finishTurn();
    }
  }

  private read(path: string) {
    switch (path) {
      case '/global/health':
        return { healthy: true, version: '1.19.6' };
      case '/session':
        return [this.session()];
      case SESSION_PATH:
        return this.session();
      case `${SESSION_PATH}/message`:
        return this.messages;
      case '/session/status':
        return this.reply ? { [SESSION_ID]: { type: 'busy' } } : {};
      case '/project/current':
        return { id: 'project', worktree: WORKSPACE, time: { created: 1 } };
      case '/agent':
        return [{ name: 'build', mode: 'primary', permission: [], options: {} }];
      case '/command':
        return [
          { name: 'changelog', template: 'Write the changelog', source: 'command', hints: [] },
        ];
      case '/config/providers':
        return {
          providers: [
            {
              id: MODEL.providerID,
              name: 'Test',
              models: {
                [MODEL.modelID]: {
                  id: MODEL.modelID,
                  name: 'Test model',
                  capabilities: {
                    toolcall: true,
                    input: { text: true, audio: false, image: false, video: false, pdf: false },
                    output: { text: true, audio: false, image: false, video: false, pdf: false },
                  },
                  cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
                  limit: { context: 100_000, output: 10_000 },
                },
              },
            },
          ],
          default: { [MODEL.providerID]: MODEL.modelID },
        };
      case '/config':
      case '/mcp':
      case '/provider/auth':
        return {};
      default:
        // V2 has its own prefix. The other lists stay empty in these specs.
        return path.startsWith('/api/') ? undefined : [];
    }
  }

  private session() {
    return {
      id: SESSION_ID,
      projectID: 'project',
      directory: WORKSPACE,
      title: 'Guarded session',
      version: '1.19.6',
      agent: 'build',
      model: { id: MODEL.modelID, providerID: MODEL.providerID },
      time: { created: 1, updated: Date.now() },
      metadata: this.metadata,
      permission: this.rules,
    };
  }

  private userMessage(id: string): UserMessage {
    return {
      id,
      sessionID: SESSION_ID,
      role: 'user',
      time: { created: Date.now() },
      agent: 'build',
      model: MODEL,
    };
  }

  private addMessage(info: Message, text?: string) {
    const parts: Part[] = text
      ? [{ id: this.nextID('prt'), sessionID: SESSION_ID, messageID: info.id, type: 'text', text }]
      : [];
    this.messages.push({ info, parts });
    this.publish('message.updated', { info });
    for (const part of parts) this.publish('message.part.updated', { part });
  }

  private publish(type: string, properties: EventProperties) {
    const payload = {
      id: this.nextID('evt'),
      type,
      properties: { sessionID: SESSION_ID, ...properties },
    };
    const event = `data: ${JSON.stringify({ directory: WORKSPACE, payload })}\n\n`;
    for (const stream of this.streams) stream.write(event);
  }

  private nextID(prefix: string) {
    this.lastID += 1;
    return `${prefix}_${String(this.lastID).padStart(8, '0')}`;
  }
}
