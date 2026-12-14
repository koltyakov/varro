/* oxlint-disable anti-slop/no-runtime-typeof -- Validate external capture data and HTTP query parameters. */
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { isAbsolute, relative } from 'node:path';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import { V2_REPLAY_EVENTS } from './ai-streaming-v2.mjs';
import { ReplayProjection } from './ai-replay-projection.mjs';

const EVENT_TYPES = new Set([
  'message.updated',
  'message.removed',
  'message.part.updated',
  'message.part.delta',
  'message.part.removed',
  'session.updated',
  'session.status',
  'session.idle',
  'todo.updated',
  'session.diff',
  ...V2_REPLAY_EVENTS,
]);
const MAX_SUBSCRIBER_BUFFER_BYTES = 8 * 1024 * 1024;
// The extension reconnects an event stream after 45 s without bytes. Live OpenCode sends
// heartbeats; without them an armed or paused replay loses its subscriber mid-reconnect.
const HEARTBEAT_MS = 15_000;

/**
 * await createStreamingServer({ capture, timeline, directory }) binds 127.0.0.1:0.
 * capture: { session, initialMessages, finalMessages, events?, initialStatus?,
 *            initialTodos?, initialDiff? }; messages are SDK {info, parts} entries.
 * timeline: [{delayMs, event, offsetMs?, sourceGapMs?}], already compressed by
 * buildReplayTimeline. delayMs is a nonnegative gap, not an absolute deadline.
 * directory: absolute replay workspace path; never read, created, or written.
 *
 * Returns {url, port, start, pause, resume, close, getResult}. start() synchronously rejects a
 * closed/already-started server or absence of a /global/event subscriber, then
 * returns a Promise<Result>. Deadlines are cumulative delayMs from one monotonic
 * epoch, so delivery work does not accumulate timing drift. Subscriber loss at
 * delivery fails the run; reconnecting does not restart it or resend old events.
 * close(): Promise<void>, idempotent, cancels waits, resolves an active start()
 * with state 'cancelled', and destroys ALL sockets, including SSE/idle sockets.
 * Optional checkpoints: increasing applied-event counts; delivery pauses at each.
 * Subscribers receive an SSE comment every heartbeatMs (default 15 s) so idle hosts stay connected.
 * pause()/resume() control delivery only. Paused time shifts the monotonic epoch,
 * preserving the remaining gap without a catch-up burst. close() releases pauses.
 * getResult(): detached snapshot with state ready/running/paused/completed/cancelled/
 * failed, error, sessionID, directory, finalMessages, expectedMessages,
 * canonicalMatch (null until completed), and scheduler timing metrics. Equality
 * compares all JSON fields, ignoring object key order but preserving array order.
 * This is transcript verification, NOT a visual pass or delivery acknowledgement.
 *
 * Single-session captures only. Routing sessionID/sessionId references are
 * remapped recursively, including task metadata; foreign sessions are rejected.
 * Session IDs/project IDs are unique per instance; the session is detached from
 * any source parent. Message/part IDs and transcript content are preserved.
 * Session directory and assistant path cwd/root use the supplied directory.
 * No source filesystem paths in tool output are dereferenced. Use a clean editor
 * fixture: this server cannot prevent the extension itself from opening files.
 *
 * Supported events are listed in EVENT_TYPES. Invalid ordering (e.g. delta before
 * part creation), foreign routing, unsupported types and invalid delays reject
 * before listening. Message info updates merge; part updates replace snapshots;
 * deltas append to text/reasoning text only. Todo/diff events replace snapshots.
 * initialStatus defaults idle; initialTodos/initialDiff default empty. No final
 * capture state is exposed through REST until events actually produce it.
 *
 * GET-only API: bootstrap routes below, session catalog/detail/status/children,
 * messages/detail, todo/diff. Messages return chronological arrays; limit selects
 * the newest N before an opaque cursor, with x-next-cursor and Link headers for
 * older pages. Cursors retain identity boundaries across removals, not indexes.
 * All non-GET requests return 405, including config/dispose/prompt/abort/auth.
 * There are NO bootstrap mutation exceptions, model calls, tools, or FS access.
 */
export async function createStreamingServer({
  capture,
  timeline,
  directory,
  checkpoints = [],
  heartbeatMs = HEARTBEAT_MS,
  onMessagePage,
  beforeMessagePage,
}) {
  if (!isAbsolute(directory ?? '')) throw new Error('directory must be an absolute path');
  const sourceID = capture?.session?.id;
  if (typeof sourceID !== 'string' || !sourceID) throw new Error('capture.session.id is required');
  if (!Array.isArray(timeline)) throw new Error('timeline must be an array');
  const sessionID = `ses_replay_${randomUUID().replaceAll('-', '')}`;
  const projectID = `replay_${randomUUID()}`;

  function remap(value) {
    if (Array.isArray(value)) return value.map(remap);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => {
        if (key === 'sessionID' || key === 'sessionId') {
          if (child !== sourceID) throw new Error(`Foreign session routing: ${String(child)}`);
          return [key, sessionID];
        }
        return [key, remap(child)];
      })
    );
  }

  function sessionInfo(info) {
    if (info?.id !== sourceID) throw new Error('Foreign session info');
    // Ancestry is metadata, not a replay routing destination. Detach only these
    // session-level fields; nested foreign routing in messages/events still fails.
    const { parentID: _parentID, fork: _fork, ...detached } = info;
    const mapped = remap(detached);
    delete mapped.parentID;
    return { ...mapped, id: sessionID, projectID, directory };
  }

  function messageInfo(info) {
    if (!info?.id || info.sessionID !== sourceID) throw new Error('Invalid message info');
    const mapped = remap(info);
    if (mapped.path) mapped.path = { ...mapped.path, cwd: directory, root: directory };
    return mapped;
  }

  function messagesSnapshot(messages) {
    if (!Array.isArray(messages)) throw new Error('Capture messages must be arrays');
    const ids = new Set();
    return messages.map(({ info, parts }) => {
      if (ids.has(info?.id)) throw new Error('Duplicate message ID');
      ids.add(info?.id);
      if (!Array.isArray(parts)) throw new Error('Message parts must be arrays');
      const partIDs = new Set();
      for (const part of parts) {
        if (
          !part.id ||
          part.messageID !== info.id ||
          part.sessionID !== sourceID ||
          partIDs.has(part.id)
        ) {
          throw new Error('Invalid or duplicate message part');
        }
        partIDs.add(part.id);
      }
      return { info: messageInfo(info), parts: remap(parts) };
    });
  }

  function mapEvent(event) {
    if (!EVENT_TYPES.has(event?.type)) throw new Error(`Unsupported capture event: ${event?.type}`);
    // Validate and detach session ancestry before recursively validating routing.
    const mapped =
      event.type === 'session.updated'
        ? {
            ...remap({ ...event, properties: { ...event.properties, info: null } }),
            properties: {
              ...remap({ ...event.properties, info: null }),
              info: sessionInfo(event.properties.info),
            },
          }
        : remap(event);
    // Capture sequence numbers belong to a different stream and must not dedupe replay events.
    delete mapped.id;
    delete mapped.seq;
    delete mapped.sequenceOnly;
    if ('workspaceDirectory' in mapped) mapped.workspaceDirectory = directory;
    if (event.type === 'message.updated')
      mapped.properties.info = messageInfo(event.properties.info);
    const routing =
      mapped.properties?.sessionID ??
      mapped.properties?.info?.sessionID ??
      mapped.properties?.part?.sessionID ??
      mapped.properties?.info?.id;
    if (routing !== sessionID) throw new Error(`Missing session routing: ${event.type}`);
    return mapped;
  }

  const initial = {
    session: sessionInfo(capture.session),
    messages: messagesSnapshot(capture.initialMessages),
    status: structuredClone(capture.initialStatus ?? { type: 'idle' }),
    todos: remap(capture.initialTodos ?? []),
    diff: remap(capture.initialDiff ?? []),
  };
  const expectedMessages = messagesSnapshot(capture.finalMessages);
  const projection = new ReplayProjection(expectedMessages);
  for (const entry of capture.events ?? []) mapEvent(entry.event);
  let durationMs = 0;
  const entries = timeline.map((entry) => {
    if (!Number.isFinite(entry.delayMs) || entry.delayMs < 0)
      throw new Error('Invalid timeline delayMs');
    durationMs += entry.delayMs;
    if (!Number.isSafeInteger(Math.ceil(durationMs)))
      throw new Error('Timeline duration is too large');
    return { scheduledMs: durationMs, event: mapEvent(entry.event) };
  });
  if (
    !Array.isArray(checkpoints) ||
    checkpoints.some(
      (count, index) =>
        !Number.isSafeInteger(count) ||
        count < 0 ||
        count > entries.length ||
        (index > 0 && count <= checkpoints[index - 1])
    )
  ) {
    throw new Error('Checkpoints must be increasing event counts between 0 and timeline length');
  }
  const pendingCheckpoints = new Set(checkpoints);

  // Preflight, browser replay, and delivery use identical projection rules.
  function apply(state, event) {
    projection.apply(state, event);
  }

  const validation = structuredClone(initial);
  for (const entry of entries) apply(validation, entry.event);
  const state = structuredClone(initial);
  const subscribers = new Set();
  const sockets = new Set();
  const cursors = new Map();
  let phase = 'ready';
  let error = null;
  let closed = false;
  let closePromise;
  let timer;
  let cancelWait;
  let epoch;
  let elapsedMs = 0;
  let pausedAt;
  let pausedMs = 0;
  const pauses = [];
  const timings = [];

  function activeElapsed() {
    return (pausedAt ?? performance.now()) - epoch;
  }

  function wake() {
    clearTimeout(timer);
    cancelWait?.();
  }

  function pause(reason = 'controller') {
    if (closed || phase !== 'running') throw new Error(`Cannot pause replay in ${phase}`);
    pausedAt = performance.now();
    phase = 'paused';
    pauses.push({ afterEvents: timings.length, activeMs: activeElapsed(), reason });
    wake();
  }

  function resume() {
    if (closed || phase !== 'paused') throw new Error(`Cannot resume replay in ${phase}`);
    const duration = performance.now() - pausedAt;
    pauses.at(-1).durationMs = duration;
    pausedMs += duration;
    epoch += duration;
    pausedAt = undefined;
    phase = 'running';
    wake();
  }

  async function waitAtCheckpoint(count) {
    if (closed) return;
    if (pendingCheckpoints.delete(count) && phase === 'running') pause('checkpoint');
    for (;;) {
      if (phase !== 'paused' || closed) break;
      await new Promise((resolve) => {
        cancelWait = resolve;
      });
      cancelWait = undefined;
    }
  }

  function getResult() {
    return structuredClone({
      state: phase,
      error,
      sessionID,
      directory,
      finalMessages: state.messages,
      expectedMessages,
      canonicalMatch:
        phase === 'completed' ? isDeepStrictEqual(state.messages, expectedMessages) : null,
      scheduler: {
        scheduledDurationMs: durationMs,
        elapsedMs: ['running', 'paused'].includes(phase) ? activeElapsed() : elapsedMs,
        pausedMs: pausedMs + (pausedAt === undefined ? 0 : performance.now() - pausedAt),
        checkpoints,
        pauses,
        scheduledEvents: entries.length,
        appliedEvents: timings.length,
        maxLatenessMs: timings.reduce((max, entry) => Math.max(max, entry.latenessMs), 0),
        timings,
      },
    });
  }

  const project = {
    id: projectID,
    worktree: directory,
    time: { created: 0, updated: 0 },
    sandboxes: [],
  };
  const bootstrap = new Map([
    ['/global/health', { healthy: true, version: '1.18.30' }],
    ['/config', {}],
    ['/global/config', {}],
    ['/config/providers', { providers: [], default: {} }],
    ['/provider', { all: [], default: {}, connected: [] }],
    ['/provider/auth', {}],
    [
      '/path',
      { home: directory, state: directory, config: directory, worktree: directory, directory },
    ],
    ['/project', [project]],
    ['/project/current', project],
    [
      '/agent',
      [
        {
          name: 'build',
          description: 'Read-only replay',
          mode: 'primary',
          native: true,
          options: {},
          permission: [],
        },
      ],
    ],
    ['/command', []],
    ['/mcp', {}],
    ['/permission', []],
    ['/question', []],
    ['/lsp', []],
    ['/formatter', []],
    ['/vcs', {}],
    ['/vcs/status', []],
    ['/skill', []],
  ]);
  const server = http.createServer((request, response) => {
    const send = (value, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    if (request.method !== 'GET') {
      response.setHeader('allow', 'GET');
      request.resume();
      send({ error: 'Read-only replay server: mutations are forbidden' }, 405);
      return;
    }
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      const path = url.pathname;
      const scopes = [url.searchParams.get('directory'), request.headers['x-opencode-directory']];
      if (
        scopes.some((scope) => {
          if (!scope) return false;
          if (isAbsolute(scope) && relative(directory, scope) === '') return false;
          try {
            const decoded = decodeURIComponent(scope);
            return !isAbsolute(decoded) || relative(directory, decoded) !== '';
          } catch {
            return true;
          }
        })
      ) {
        send({ error: 'Unknown replay directory' }, 404);
        return;
      }
      if (path === '/global/event') {
        response.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        response.write(': replay connected\n\n');
        subscribers.add(response);
        response.on('close', () => subscribers.delete(response));
        return;
      }
      if (bootstrap.has(path)) return send(bootstrap.get(path));
      if (path === '/session/status')
        return send(state.status.type === 'idle' ? {} : { [sessionID]: state.status });
      if (path === '/session' || path === '/experimental/session') {
        const search = url.searchParams.get('search')?.toLowerCase();
        const startTime = Number(url.searchParams.get('start') ?? 0);
        const matches =
          (!search || state.session.title?.toLowerCase().includes(search)) &&
          (state.session.time?.updated ?? 0) >= startTime;
        return send(matches ? [state.session] : []);
      }
      const base = `/session/${sessionID}`;
      if (path === base) return send(state.session);
      if (path === `${base}/children`) return send([]);
      if (path === `${base}/todo`) return send(state.todos);
      if (path === `${base}/diff`) return send(state.diff);
      if (path === `${base}/message`) {
        const started = Date.now();
        const limit = url.searchParams.has('limit')
          ? Number(url.searchParams.get('limit'))
          : undefined;
        const before = url.searchParams.get('before');
        if (
          (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) ||
          (before !== null && (limit === undefined || !cursors.has(before)))
        ) {
          return send({ error: 'Invalid message limit or cursor' }, 400);
        }
        const boundary = before === null ? null : cursors.get(before);
        const messages = boundary
          ? state.messages.filter((message) => boundary.has(message.info.id))
          : state.messages;
        const page = limit === undefined ? messages : messages.slice(-limit);
        if (page.length < messages.length) {
          const token = randomUUID();
          cursors.set(
            token,
            new Set(
              messages.slice(0, messages.length - page.length).map((message) => message.info.id)
            )
          );
          response.setHeader('x-next-cursor', token);
          response.setHeader(
            'link',
            `<${base}/message?limit=${limit}&before=${token}>; rel="next"`
          );
        }
        if (onMessagePage && before !== null) {
          // Record server-side IDs before the bootstrap proxy streams the response.
          const messageIds = page.map(({ info }) => info.id);
          response.once('finish', () =>
            onMessagePage({
              started,
              finished: Date.now(),
              status: response.statusCode,
              before,
              limit,
              cursor: response.getHeader('x-next-cursor') ?? null,
              messageIds,
            })
          );
        }
        if (beforeMessagePage) {
          void beforeMessagePage(before).then(
            () => {
              if (!response.destroyed) send(page);
            },
            (cause) => response.destroy(cause)
          );
          return;
        }
        return send(page);
      }
      if (path.startsWith(`${base}/message/`)) {
        const id = decodeURIComponent(path.slice(`${base}/message/`.length));
        const message = state.messages.find((entry) => entry.info.id === id);
        if (message) return send(message);
      }
      send({ error: 'Unknown replay route' }, 404);
    } catch (cause) {
      send({ error: cause.message }, 400);
    }
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const heartbeat = setInterval(() => {
    for (const subscriber of subscribers) subscriber.write(': heartbeat\n\n');
  }, heartbeatMs);
  heartbeat.unref();

  function start() {
    if (closed || phase !== 'ready') throw new Error('Replay is closed or already started');
    if (!subscribers.size) throw new Error('Replay requires a connected global event subscriber');
    phase = 'running';
    epoch = performance.now();
    return (async () => {
      try {
        for (const [index, entry] of entries.entries()) {
          // Yield even when every deadline is overdue, so stop requests and deadlines can run.
          if (index % 64 === 0) await new Promise((resolve) => setImmediate(resolve));
          await waitAtCheckpoint(index);
          for (;;) {
            await waitAtCheckpoint(index);
            if (closed) break;
            const remaining = epoch + entry.scheduledMs - performance.now();
            if (remaining <= 0) break;
            await new Promise((resolve) => {
              cancelWait = resolve;
              timer = setTimeout(resolve, Math.min(Math.ceil(remaining), 2_147_483_647));
            });
            timer = undefined;
            cancelWait = undefined;
          }
          if (closed) return getResult();
          if (!subscribers.size) throw new Error('All event subscribers disconnected');
          apply(state, entry.event);
          const actualMs = performance.now() - epoch;
          const payload = `data: ${JSON.stringify({ directory, payload: entry.event })}\n\n`;
          const payloadBytes = Buffer.byteLength(payload);
          for (const subscriber of subscribers) {
            if (subscriber.writableLength + payloadBytes > MAX_SUBSCRIBER_BUFFER_BYTES) {
              throw new Error('Replay subscriber exceeded the 8 MiB output buffer limit');
            }
            subscriber.write(payload);
          }
          timings.push({
            index,
            type: entry.event.type,
            scheduledMs: entry.scheduledMs,
            actualMs,
            latenessMs: Math.max(0, actualMs - entry.scheduledMs),
            subscribers: subscribers.size,
          });
        }
        await waitAtCheckpoint(entries.length);
        if (closed) return getResult();
        phase = 'completed';
      } catch (cause) {
        phase = 'failed';
        error = cause.message;
      } finally {
        if (!closed) elapsedMs = activeElapsed();
      }
      return getResult();
    })();
  }

  function close() {
    if (closePromise) return closePromise;
    closed = true;
    clearInterval(heartbeat);
    if (['running', 'paused'].includes(phase)) elapsedMs = activeElapsed();
    if (pausedAt !== undefined) {
      const duration = performance.now() - pausedAt;
      pauses.at(-1).durationMs = duration;
      pausedMs += duration;
      epoch += duration;
      pausedAt = undefined;
    }
    if (['ready', 'running', 'paused'].includes(phase)) phase = 'cancelled';
    wake();
    closePromise = new Promise((resolve, reject) => {
      server.close((cause) => (cause ? reject(cause) : resolve()));
      for (const socket of sockets) socket.destroy();
      subscribers.clear();
    });
    return closePromise;
  }

  const port = server.address().port;
  return { url: `http://127.0.0.1:${port}`, port, start, pause, resume, close, getResult };
}
