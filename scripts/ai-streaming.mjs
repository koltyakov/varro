import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket as Socket } from 'ws';

import {
  buildReplayTimeline,
  DEFAULT_MAX_GAP_MS,
  DEFAULT_SHORT_GAP_MS,
} from './ai-session-playback.mjs';
import { prepareStreamingRun } from './ai-streaming-selection.mjs';
import { createStreamingServer } from './ai-streaming-server.mjs';
import {
  createCdpRequestClient,
  dispatchCdpClick,
  isVscodeWorkbenchTarget,
  readWindowsProcess,
  reloadVscodeWindow,
  vscodeLaunchCommandMatches,
  writeVscodeLaunchMetadata,
} from './vscode-launch-process.mjs';

export { DEFAULT_MAX_GAP_MS };

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const json = (file, value) =>
  writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const schemas = {
  prepare: [
    'source',
    'directory',
    'source-session',
    'server-url',
    'controller-session',
    'seed',
    'count',
    'output',
  ],
  run: [
    'capture',
    'output',
    'short-gap-ms',
    'max-gap-ms',
    'setup-timeout-ms',
    'start-timeout-ms',
    'replay-timeout-ms',
    'checkpoints',
    'observer',
  ],
  inspect: ['capture', 'short-gap-ms', 'max-gap-ms'],
  start: ['control'],
  pause: ['control'],
  resume: ['control'],
  snapshot: ['control'],
  status: ['control'],
  stop: ['control'],
};

export function parseArgs(args) {
  const [command, ...rest] = args;
  if (!Object.hasOwn(schemas, command))
    throw new Error(`Expected ${Object.keys(schemas).join(', ')}`);
  const options = {};
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i].slice(2);
    if (
      !rest[i].startsWith('--') ||
      !schemas[command].includes(key) ||
      key in options ||
      !rest[i + 1] ||
      rest[i + 1].startsWith('--')
    ) {
      throw new Error(`Invalid or duplicate option: ${rest[i]}`);
    }
    options[key] = rest[i + 1];
  }
  const required =
    command === 'prepare'
      ? ['source', 'directory', 'seed']
      : command === 'run'
        ? ['capture', 'output']
        : command === 'inspect'
          ? ['capture']
          : ['control'];
  for (const key of required) if (!options[key]?.trim()) throw new Error(`--${key} is required`);
  for (const [key, value] of Object.entries(options)) {
    if (key === 'count' || key.endsWith('-ms')) {
      const number = Number(value);
      if (
        !/^\d+$/.test(value) ||
        !Number.isSafeInteger(number) ||
        number > 2_147_483_647 ||
        (number === 0 && !key.includes('gap'))
      )
        throw new Error(`Invalid --${key}`);
      options[key] = number;
    }
  }
  if (
    ['run', 'inspect'].includes(command) &&
    (options['short-gap-ms'] ?? DEFAULT_SHORT_GAP_MS) >
      (options['max-gap-ms'] ?? DEFAULT_MAX_GAP_MS)
  )
    throw new Error('short-gap-ms must not exceed max-gap-ms');
  if (options.checkpoints !== undefined) {
    if (!/^\d+(,\d+)*$/.test(options.checkpoints)) throw new Error('Invalid --checkpoints');
    options.checkpoints = options.checkpoints.split(',').map(Number);
    if (
      options.checkpoints.some(
        (count, index, values) =>
          !Number.isSafeInteger(count) || (index > 0 && count <= values[index - 1])
      )
    ) {
      throw new Error('--checkpoints must be increasing event counts');
    }
  }
  if (options.observer !== undefined && !['on', 'off'].includes(options.observer))
    throw new Error('--observer must be on or off');
  return { command, options };
}

export function inspectCapture(capture, timing = {}) {
  const timeline = buildReplayTimeline(capture.events, {
    shortGapMs: DEFAULT_SHORT_GAP_MS,
    maxGapMs: DEFAULT_MAX_GAP_MS,
    ...timing,
  });
  let scheduledMs = 0;
  const boundaries = [];
  const seen = new Set();
  const toolStates = new Map();
  const nativeTools = new Map();
  for (const [index, entry] of timeline.entries()) {
    scheduledMs += entry.delayMs;
    const { type, properties } = entry.event;
    const native =
      /^session\.next\.(text|reasoning|tool)\.(started|input\.started|called|success|failed)$/.exec(
        type
      );
    if (native) {
      const partType = native[1];
      const phase = native[2];
      const partID =
        properties.callID ?? properties.textID ?? properties.reasoningID ?? properties.id;
      if (partType === 'tool' && phase === 'input.started')
        nativeTools.set(partID, properties.name);
      const states = {
        'input.started': 'pending',
        called: 'running',
        success: 'completed',
        failed: 'error',
      };
      boundaries.push({
        afterEvents: index + 1,
        scheduledMs,
        type,
        messageID: properties.assistantMessageID,
        partID,
        partType,
        tool: partType === 'tool' ? nativeTools.get(partID) : undefined,
        state: partType === 'tool' ? states[phase] : undefined,
      });
      continue;
    }
    const part = properties?.part;
    const state = part?.state?.status;
    const firstPart = part && !seen.has(part.id);
    if (part) seen.add(part.id);
    const toolTransition = part?.type === 'tool' && toolStates.get(part.id) !== state;
    if (part?.type === 'tool') toolStates.set(part.id, state);
    if (
      firstPart ||
      toolTransition ||
      ['session.status', 'session.idle', 'session.diff'].includes(type)
    ) {
      boundaries.push({
        afterEvents: index + 1,
        scheduledMs,
        type,
        messageID: part?.messageID ?? properties?.messageID,
        partID: part?.id,
        partType: part?.type,
        tool: part?.tool,
        state: state ?? properties?.status?.type,
      });
    }
  }
  return {
    provenance: capture.scenario,
    model: capture.model,
    initialMessages: capture.initialMessages.length,
    events: timeline.length,
    durationMs: scheduledMs,
    boundaries,
  };
}

export async function bounded(promise, ms, label, signal) {
  // The operation may already have started when its caller notices cancellation.
  if (signal?.aborted) {
    void Promise.resolve(promise).catch(() => {});
    throw signal.reason;
  }
  let timer;
  let abort;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
        abort = () => reject(signal.reason);
        signal?.addEventListener('abort', abort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

async function listen(handler) {
  const server = http.createServer(handler);
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.requestTimeout = 5_000;
  server.headersTimeout = 5_000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    port: server.address().port,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        for (const socket of sockets) socket.destroy();
      }),
  };
}

function send(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
}

export async function createControl({ status, start, stop, pause, resume, snapshot }) {
  const token = randomBytes(32).toString('hex');
  const server = await listen(async (request, response) => {
    request.resume();
    if (request.headers.authorization !== `Bearer ${token}`)
      return send(response, 401, { error: 'Authentication required' });
    try {
      if (request.method === 'GET' && request.url === '/status')
        return send(response, 200, status());
      if (request.method === 'POST' && request.url === '/start') {
        start();
        return send(response, 202, status());
      }
      const action = { '/pause': pause, '/resume': resume, '/snapshot': snapshot }[request.url];
      if (request.method === 'POST' && action) {
        const evidence = await action();
        const result = status();
        if (evidence) result.evidence = evidence;
        return send(response, 200, result);
      }
      if (request.method === 'POST' && request.url === '/stop') {
        send(response, 202, { stopping: true });
        setImmediate(stop);
        return;
      }
      send(response, 404, { error: 'Unknown control operation' });
    } catch (error) {
      send(response, 409, { error: error.message });
    }
  });
  return { ...server, token };
}

export async function controlRequest(control, command) {
  const url = new URL(control.url);
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    !url.port ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    !/^[a-f0-9]{64}$/.test(control.token) ||
    !['start', 'status', 'stop', 'pause', 'resume', 'snapshot'].includes(command)
  )
    throw new Error('Invalid loopback control descriptor');
  const response = await fetch(new URL(`/${command}`, url), {
    method: command === 'status' ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${control.token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(command === 'snapshot' ? 15_000 : 5_000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? `Control HTTP ${response.status}`);
  return result;
}

// This adapter changes bootstrap only. It cannot reach a production server or forward mutations.
export async function createBootstrapProxy(replay) {
  const provider = {
    id: 'replay',
    name: 'Read-only replay',
    env: [],
    models: {
      replay: {
        id: 'replay',
        name: 'Read-only replay',
        providerID: 'replay',
        attachment: false,
        reasoning: false,
        tool_call: false,
        temperature: false,
        release_date: '2026-01-01',
        limit: { context: 200_000, output: 8_000 },
        cost: { input: 0, output: 0 },
      },
    },
  };
  return listen((request, response) => {
    if (request.method !== 'GET') {
      request.resume();
      return send(response, 405, { error: 'Replay is read-only' });
    }
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    if (pathname === '/varro/test-isolation')
      return send(response, 200, { kind: 'read-only-replay' });
    if (pathname === '/provider')
      return send(response, 200, {
        all: [provider],
        connected: ['replay'],
        default: { replay: 'replay' },
      });
    if (pathname === '/config/providers')
      return send(response, 200, { providers: [provider], default: { replay: 'replay' } });
    const upstream = http.request(
      {
        hostname: '127.0.0.1',
        port: replay.port,
        path: request.url,
        method: 'GET',
        headers: { 'x-opencode-directory': replay.getResult().directory },
      },
      (incoming) => {
        response.writeHead(incoming.statusCode, incoming.headers);
        incoming.pipe(response);
      }
    );
    upstream.on('error', (error) => {
      if (!response.headersSent) send(response, 502, { error: error.message });
      else response.destroy();
    });
    response.on('close', () => upstream.destroy());
    upstream.end();
  });
}

export function isSidebarContext(context) {
  return context?.surface === 'sidebar' && context?.viewId === 'sidebar';
}

export function readRouteEvidence() {
  const initial = globalThis.__initialWebviewState;
  const context = initial?.webviewContext ?? null;
  const stored = globalThis.__vscodeWebviewState?.getState() ?? {};
  const workspace = initial?.editorContext?.workspacePath;
  // This function is serialized into the webview, so keep path normalization local.
  // Match workspace-path.ts identities, not a session's (possibly nested) directory.
  const identity = (workspacePath) => {
    if (!workspacePath) return null;
    let value = workspacePath;
    const extended = value.match(/^(?:\\\\|\/\/)\?[\\/](.*)$/s);
    if (extended) {
      value = extended[1];
      if (/^UNC[\\/]/i.test(value)) value = `//${value.slice(4)}`;
      else if (!/^(?:[a-z]:[\\/]|Volume\{[^\\/]+\}[\\/])/i.test(value)) return null;
    } else if (/^(?:\\\\|\/\/)\.[\\/]/.test(value) || /^[\\/]+\?\?[\\/]/.test(value)) return null;
    let pathRoot = '';
    let lower = false;
    const drive = value.match(/^([a-z]):[\\/](.*)$/is);
    const volume = extended && value.match(/^(Volume\{[^\\/]+\})[\\/](.*)$/is);
    const unc = value.match(/^(?:\\\\|\/\/)([^\\/]+)[\\/]([^\\/]+)(?:[\\/](.*))?$/s);
    if (drive || volume) {
      const match = drive || volume;
      pathRoot = drive ? `${match[1].toLowerCase()}:/` : `//?/${match[1].toLowerCase()}/`;
      value = match[2];
      lower = true;
    } else if (unc) {
      if ([unc[1], unc[2]].some((part) => ['.', '..', '?'].includes(part))) return null;
      pathRoot = `//${unc[1].toLowerCase()}/${unc[2].toLowerCase()}`;
      value = unc[3] ?? '';
      lower = true;
    } else if (value.startsWith('//') || value.startsWith('\\\\')) return null;
    else if (value.startsWith('/')) {
      pathRoot = '/';
      value = value.slice(1);
    }
    const parts = [];
    for (const part of value.split(lower ? /[\\/]+/ : /\/+/)) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (parts.length > 0 && parts.at(-1) !== '..') parts.pop();
        else if (!pathRoot) parts.push(part);
      } else parts.push(lower ? part.toLowerCase() : part);
    }
    const suffix = parts.join('/');
    return pathRoot
      ? `${pathRoot}${suffix && !pathRoot.endsWith('/') ? '/' : ''}${suffix}`
      : suffix || '.';
  };
  const hasScopedRoutes = Object.keys(stored).some((key) =>
    key.startsWith('varro.lastOpenedView:')
  );
  // Sidebar routes are folder-scoped. Do not mistake a stale shared route for the
  // selected session, or pick another folder when several scoped routes exist.
  const route =
    context?.surface === 'sidebar' && hasScopedRoutes
      ? (stored[`varro.lastOpenedView:${identity(workspace)}`] ?? null)
      : (stored['varro.lastOpenedView'] ??
        JSON.parse(localStorage.getItem('varro.lastOpenedView') ?? 'null'));
  return {
    context,
    route,
    messageIDs: [...document.querySelectorAll('[data-msg-id]')].map((row) =>
      row.getAttribute('data-msg-id')
    ),
    composerCount: document.querySelectorAll('.chat-input-container [contenteditable="true"]')
      .length,
  };
}

export async function waitForSessionRoute(frame, sessionID, signal) {
  while (true) {
    signal.throwIfAborted();
    const evidence = await frame.evaluate(readRouteEvidence);
    signal.throwIfAborted();
    if (
      isSidebarContext(evidence.context) &&
      evidence.route?.type === 'session' &&
      evidence.route.sessionId === sessionID &&
      evidence.composerCount === 1
    )
      return evidence;
    await sleep(100, undefined, { signal });
  }
}

// Executed in the selected frame. No application state, DOM, scroll, or styles are changed.
export function installObserver() {
  if (globalThis.varroAiStreamingObserver) throw new Error('Observer already installed');
  const metrics = {
    frames: 0,
    maxGapMs: 0,
    gapsOver50Ms: 0,
    gaps: [],
    lifecycle: [],
    longtasks: [],
    duplicateSamples: [],
    maxMountedRows: 0,
    hiddenFrames: 0,
    droppedSamples: 0,
  };
  let previous;
  let raf;
  let active = false;
  let heartbeat;
  let heartbeats = 0;
  let messages = 0;
  let heartbeatsAtFrame = 0;
  let messagesAtFrame = 0;
  let lastBeatAt = 0;
  let maxBeatSpacing = 0;
  const record = (array, value) => {
    if (array.length < 2_000) array.push(value);
    else metrics.droppedSamples++;
  };
  // rAF rarely runs while hidden, so hiddenFrames alone cannot reveal a hidden interval.
  const onLifecycle = (event) => {
    record(metrics.lifecycle, {
      at: performance.now(),
      type: event.type,
      visibility: document.visibilityState,
      focused: document.hasFocus?.() ?? null,
    });
  };
  const onMessage = (event) => {
    if (event.data?.type === 'server/event') messages++;
  };
  const onBeat = () => {
    const at = performance.now();
    heartbeats++;
    maxBeatSpacing = Math.max(maxBeatSpacing, at - lastBeatAt);
    lastBeatAt = at;
  };
  const tick = (now) => {
    if (active) {
      metrics.frames++;
      if (document.hidden) metrics.hiddenFrames++;
      if (previous !== undefined) {
        const gap = now - previous;
        metrics.maxGapMs = Math.max(metrics.maxGapMs, gap);
        if (gap > 50) {
          metrics.gapsOver50Ms++;
          // Beat spacing bounds any main-thread block inside the gap; counts alone can hide a block
          // followed by catch-up. Spacing also grows when the browser throttles timers.
          record(metrics.gaps, {
            at: now,
            duration: gap,
            heartbeats: heartbeats - heartbeatsAtFrame,
            messages: messages - messagesAtFrame,
            maxHeartbeatSpacingMs: Math.max(maxBeatSpacing, performance.now() - lastBeatAt),
          });
        }
      }
      previous = now;
      heartbeatsAtFrame = heartbeats;
      messagesAtFrame = messages;
      lastBeatAt = performance.now();
      maxBeatSpacing = 0;
      const counts = new Map();
      const rows = document.querySelectorAll('[data-msg-id]');
      metrics.maxMountedRows = Math.max(metrics.maxMountedRows, rows.length);
      for (const row of rows) {
        const id = row.getAttribute('data-msg-id');
        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
      const duplicates = [...counts].filter(([, count]) => count > 1);
      if (duplicates.length) record(metrics.duplicateSamples, { at: now, duplicates });
    }
    raf = requestAnimationFrame(tick);
  };
  const supported =
    globalThis.PerformanceObserver?.supportedEntryTypes.includes('longtask') ?? false;
  const observer = supported
    ? new PerformanceObserver((list) => {
        if (active)
          for (const entry of list.getEntries())
            record(metrics.longtasks, { at: entry.startTime, duration: entry.duration });
      })
    : null;
  observer?.observe({ type: 'longtask' });
  raf = requestAnimationFrame(tick);
  globalThis.varroAiStreamingObserver = {
    start() {
      if (active) throw new Error('Observer already running');
      active = true;
      metrics.startedAt = performance.now();
      lastBeatAt = metrics.startedAt;
      // Baseline: a view already hidden here fires no event until it becomes visible.
      onLifecycle({ type: 'observer-start' });
      // Diagnostic overhead: one 50 ms timer and these listeners exist only between start and stop.
      document.addEventListener?.('visibilitychange', onLifecycle);
      globalThis.addEventListener?.('focus', onLifecycle);
      globalThis.addEventListener?.('blur', onLifecycle);
      globalThis.addEventListener?.('message', onMessage);
      heartbeat = globalThis.setInterval?.(onBeat, 50);
    },
    stop() {
      active = false;
      cancelAnimationFrame(raf);
      globalThis.clearInterval?.(heartbeat);
      document.removeEventListener?.('visibilitychange', onLifecycle);
      globalThis.removeEventListener?.('focus', onLifecycle);
      globalThis.removeEventListener?.('blur', onLifecycle);
      globalThis.removeEventListener?.('message', onMessage);
      for (const entry of observer?.takeRecords() ?? [])
        record(metrics.longtasks, { at: entry.startTime, duration: entry.duration });
      observer?.disconnect();
      delete globalThis.varroAiStreamingObserver;
      return {
        ...metrics,
        stoppedAt: performance.now(),
        longtasksSupported: supported,
        status: 'NEEDS_AI_REVIEW',
        scope: 'Mounted DOM rows only; virtualization and visual correctness require AI review',
      };
    },
  };
  return { installed: true, longtasksSupported: supported };
}

export function readReplaySnapshot() {
  const list = document.querySelector('.interactive-list');
  const bounds = (element) => {
    const rect = element.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  };
  return {
    context: globalThis.__initialWebviewState?.webviewContext,
    hidden: document.hidden,
    viewport: { width: innerWidth, height: innerHeight },
    transcript: list
      ? {
          ...bounds(list),
          scrollTop: list.scrollTop,
          scrollHeight: list.scrollHeight,
          clientHeight: list.clientHeight,
        }
      : null,
    rows: [...document.querySelectorAll('[data-msg-id]')].slice(0, 250).map((row) => ({
      messageID: row.getAttribute('data-msg-id'),
      ...bounds(row),
      text: row.textContent.slice(0, 2_000),
      images: [...row.querySelectorAll('.chat-image-img')].slice(0, 64).map((image) => ({
        sourcePrefix: image.getAttribute('src')?.slice(0, 32),
        sourceLength: image.getAttribute('src')?.length ?? 0,
        complete: image.complete,
        naturalWidth: image.naturalWidth,
        naturalHeight: image.naturalHeight,
        ...bounds(image),
      })),
    })),
  };
}

export async function connectFrameTarget(target, signal) {
  signal.throwIfAborted();
  const socket = new Socket(target.webSocketDebuggerUrl, { handshakeTimeout: 5_000 });
  const requests = createCdpRequestClient(socket, 5_000);
  const close = () => {
    requests.dispose();
    socket.terminate();
  };
  const abort = () => close();
  signal.addEventListener('abort', abort, { once: true });
  try {
    await bounded(
      new Promise((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
        socket.once('close', () => reject(new Error('Frame target closed during connection')));
      }),
      5_000,
      'Frame socket',
      signal
    );
    const contexts = [];
    const listener = (event) => {
      const message = JSON.parse(event.data);
      if (
        message.method === 'Runtime.executionContextCreated' &&
        message.params.context.auxData?.isDefault
      )
        contexts.push(message.params.context);
    };
    socket.addEventListener('message', listener);
    await requests.call('Runtime.enable');
    socket.removeEventListener('message', listener);
    const matches = [];
    for (const context of contexts) {
      const result = await requests.call('Runtime.evaluate', {
        contextId: context.id,
        expression: 'globalThis.__initialWebviewState?.webviewContext',
        returnByValue: true,
      });
      if (isSidebarContext(result.result?.value)) matches.push(context);
    }
    if (matches.length !== 1)
      throw new Error(`Expected one exact sidebar content context, found ${matches.length}`);
    const evaluate = async (fn, argument) => {
      const result = await requests.call('Runtime.evaluate', {
        contextId: matches[0].id,
        expression: `(${fn.toString()})(${JSON.stringify(argument) ?? ''})`,
        returnByValue: true,
      });
      if (result.exceptionDetails)
        throw new Error(
          result.exceptionDetails.exception?.description ?? result.exceptionDetails.text
        );
      return result.result.value;
    };
    signal.throwIfAborted();
    return {
      evaluate,
      call: requests.call,
      close,
      url: () => target.url,
      targetID: target.id,
      pendingCount: requests.pendingCount,
      clickSession: async (sessionID, beforeSessionClick) => {
        const deadline = Date.now() + 15_000;
        const actions = [];
        while (Date.now() < deadline) {
          const point = await evaluate((id) => {
            const controls = [...document.querySelectorAll('.session-item[data-session-id]')]
              .filter((row) => row.getAttribute('data-session-id') === id)
              .map((row) => row.querySelector('.session-item-main'));
            if (controls.length > 1) throw new Error('Ambiguous replay session buttons');
            for (const [action, control] of [
              ['session', controls[0]],
              ['back', document.querySelector('button[aria-label="Back to sessions"]')],
            ]) {
              if (!control) continue;
              const rect = control.getBoundingClientRect();
              const x = rect.x + rect.width / 2,
                y = rect.y + rect.height / 2;
              if (rect.width && rect.height && control.contains(document.elementFromPoint(x, y)))
                return { x, y, action };
            }
            return null;
          }, sessionID);
          if (!point) {
            await sleep(100);
            continue;
          }
          // A restored route may need a Back click first. Its outgoing rows and the
          // empty sessions picker are not frames of the selected conversation.
          if (point.action === 'session') await beforeSessionClick?.();
          await dispatchCdpClick(requests, { x: point.x, y: point.y });
          actions.push(point.action);
          if (point.action === 'session')
            return { actions, selector: '.session-item[data-session-id] .session-item-main' };
          await sleep(100);
        }
        throw new Error('Expected one visible, unobscured replay session button');
      },
    };
  } catch (error) {
    close();
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function findSidebar(port, signal) {
  while (true) {
    signal.throwIfAborted();
    const matches = [];
    let targets;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal });
      if (!response.ok) throw new Error(`CDP target list returned HTTP ${response.status}`);
      targets = await response.json();
      if (!Array.isArray(targets)) throw new Error('CDP target list is not an array');
    } catch {
      signal.throwIfAborted();
      await sleep(200, undefined, { signal });
      continue;
    }
    try {
      for (const target of targets.filter(
        (entry) => entry.type === 'iframe' && entry.url.includes('extensionId=koltyakov.varro')
      )) {
        signal.throwIfAborted();
        const frame = await connectFrameTarget(target, signal).catch(() => null);
        if (frame) matches.push(frame);
        signal.throwIfAborted();
      }
      if (matches.length > 1) throw new Error('Multiple exact Varro sidebar frames');
    } catch (error) {
      for (const frame of matches) frame.close();
      throw error;
    }
    if (matches.length === 1) return matches[0];
    await sleep(200, undefined, { signal });
  }
}

export async function ownedProcessExists(launch, verifyCommand = true) {
  if (!Number.isInteger(launch.pid) || launch.pid <= 0 || !launch.birthIdentity)
    throw new Error('Invalid owned process identity');
  if (process.platform === 'win32') {
    const observed = await readWindowsProcess(launch.pid);
    if (!observed) return false;
    if (`win32:${observed.birthIdentity}` !== launch.birthIdentity)
      throw new Error('Host identity changed; refusing to signal');
    if (
      verifyCommand &&
      !vscodeLaunchCommandMatches(observed.command?.replaceAll('"', '') ?? '', launch)
    )
      throw new Error('Host argv changed; refusing to signal');
    return true;
  }
  const execute = promisify(execFile);
  let birth;
  try {
    birth = await execute('ps', ['-p', String(launch.pid), '-o', 'lstart='], { timeout: 1_000 });
  } catch (error) {
    if (error.code === 1 && !error.stdout?.trim()) return false;
    throw error;
  }
  let command;
  try {
    command = await execute('ps', ['-p', String(launch.pid), '-o', 'stat=,command='], {
      timeout: 1_000,
    });
  } catch (error) {
    if (error.code === 1 && !error.stdout?.trim()) return false;
    throw error;
  }
  if (`${process.platform}:${birth.stdout.trim()}` !== launch.birthIdentity)
    throw new Error('Host identity changed; refusing to signal');
  const match = /^\s*(\S+)\s+(.*)$/.exec(command.stdout.trim());
  // A terminated process can remain a zombie briefly while its parent reaps it.
  if (!command.stdout.trim() || match?.[1].startsWith('Z')) return false;
  if (verifyCommand && (!match || !vscodeLaunchCommandMatches(match[2], launch)))
    throw new Error(`Host argv changed; refusing to signal: ${command.stdout.trim()}`);
  return true;
}

export function loopbackPortOpen(port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const finish = (value, error) => {
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    socket.setTimeout(500, () => finish(null, new Error('Loopback probe timed out')));
    socket.once('connect', () => finish(true));
    socket.once('error', (error) => finish(false, error.code === 'ECONNREFUSED' ? null : error));
  });
}

export async function cleanupOwnedHost(launch, { graceMs = 3_000, exitMs = 5_000 } = {}) {
  const signal = (name) => {
    try {
      process.kill(launch.pid, name);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  };
  const alreadyExited = !(await ownedProcessExists(launch));
  let escalated = false;
  if (!alreadyExited && process.platform === 'win32') {
    // Terminate only the verified profile's tree. Children can exit during taskkill;
    // accept that race only after independently verifying host and endpoint shutdown.
    try {
      await promisify(execFile)('taskkill.exe', ['/PID', String(launch.pid), '/T', '/F'], {
        timeout: 10_000,
      });
    } catch (error) {
      if (await ownedProcessExists(launch, false)) throw error;
    }
    escalated = true;
  } else if (!alreadyExited) {
    signal('SIGTERM');
    const deadline = Date.now() + graceMs;
    while (await ownedProcessExists(launch, false)) {
      if (Date.now() >= deadline) {
        // Exiting hosts can lose argv before disappearing. Poll birth identity only, but
        // require the full command identity again immediately before any escalation.
        if (await ownedProcessExists(launch)) {
          signal('SIGKILL');
          escalated = true;
        }
        break;
      }
      await sleep(100);
    }
  }
  const deadline = Date.now() + exitMs;
  while (true) {
    const hostExited = !(await ownedProcessExists(launch, false));
    const debugEndpointStopped = !(await loopbackPortOpen(launch.remoteDebuggingPort));
    if (hostExited && debugEndpointStopped)
      return { alreadyExited, escalated, hostExited, debugEndpointStopped };
    if (Date.now() >= deadline)
      throw new Error(
        `Cleanup incomplete: hostExited=${hostExited}, debugEndpointStopped=${debugEndpointStopped}`
      );
    await sleep(100);
  }
}

export async function stopLauncher(child, exit) {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    try {
      await bounded(exit, 3_000, 'Launcher SIGTERM');
    } catch {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }
  await bounded(exit, 3_000, 'Launcher exit');
  return { exited: true, code: child.exitCode, signal: child.signalCode };
}

// Launcher failures can precede its final stdout. Recover only the uniquely owned workspace host.
async function recoverLaunch(workspace, output) {
  if (process.platform === 'win32') {
    const intentPath = path.join(output, 'launch-intent.json');
    const intent = await readJson(intentPath).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!intent) return null;
    if (intent.workspace !== workspace) throw new Error('Launch intent workspace changed');
    const { stdout } = await promisify(execFile)(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "$ErrorActionPreference = 'Stop'; @(Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine) | ConvertTo-Json -Compress",
      ],
      { timeout: 60_000 }
    );
    const matches = JSON.parse(stdout).filter((entry) =>
      vscodeLaunchCommandMatches(entry.CommandLine?.replaceAll('"', '') ?? '', intent)
    );
    if (matches.length !== 1)
      throw new Error(`Host cleanup unverified: ${matches.length} matches for ${intentPath}`);
    return writeVscodeLaunchMetadata(path.join(output, 'recovered-launch.json'), {
      ...intent,
      pid: matches[0].ProcessId,
    });
  }
  const deadline = Date.now() + 3_000;
  let matches;
  // macOS open hands launch to LaunchServices. Killing the launcher can precede Code's argv
  // becoming visible, so an immediate empty ps snapshot is not sufficient for recovery.
  while (true) {
    const { stdout } = await promisify(execFile)('ps', ['axww', '-o', 'pid=,command='], {
      timeout: 1_000,
    });
    matches = stdout
      .split('\n')
      .map((line) => /^\s*(\d+)\s+(.+)$/.exec(line))
      .filter(
        (match) =>
          match?.[2].endsWith(` ${workspace}`) &&
          match[2].includes(` --extensionDevelopmentPath=${root} `) &&
          match[2].includes(' --no-sandbox ')
      );
    if (matches.length) break;
    if (Date.now() >= deadline) {
      const intentPath = path.join(output, 'launch-intent.json');
      const intent = await readJson(intentPath).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (intent)
        throw new Error(`Host cleanup unverified after launch handoff; inspect ${intentPath}`);
      return null;
    }
    await sleep(100);
  }
  if (matches.length !== 1) throw new Error('Ambiguous owned VS Code process; refusing cleanup');
  const [, pid, command] = matches[0];
  const argument = (name) => new RegExp(`--${name}=([^ ]+)`).exec(command)?.[1];
  const userDataDir = argument('user-data-dir');
  if (!userDataDir) throw new Error('Cannot recover owned profile identity');
  return writeVscodeLaunchMetadata(path.join(output, 'recovered-launch.json'), {
    pid: Number(pid),
    executable: command.split(' --no-sandbox ')[0],
    workspace,
    userDataDir,
    extensionsDir: argument('extensions-dir'),
    profileRoot: path.dirname(userDataDir),
    remoteDebuggingPort: Number(argument('remote-debugging-port')),
  });
}

export async function runCapture(options, { onMessagePage, coldOpen } = {}) {
  const output = path.resolve(options.output);
  await mkdir(path.dirname(output), { recursive: true });
  await mkdir(output, { mode: 0o700 });
  const controller = new AbortController();
  const stop = () => controller.abort(new Error('Run stopped'));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const metadata = {
    status: 'NEEDS_AI_REVIEW',
    phase: 'setup',
    output,
    capture: path.resolve(options.capture),
    startedAt: new Date().toISOString(),
    controlActions: [],
  };
  let replay, proxy, control, child, browser, frame, launch, workspace;
  let launchOutput = '';
  let launchExit;
  let sidebarSearch;
  let routeSearch;
  let log;
  const cleanupErrors = [];
  let snapshotOperation;
  let snapshotCount = 0;
  const screenshot = async (file) => {
    const workbenches = browser
      .contexts()
      .flatMap((context) => context.pages())
      .filter((page) => page.url().includes('/workbench/workbench.html'));
    if (workbenches.length !== 1) throw new Error('Expected one owned workbench screenshot target');
    // Playwright clips to the CSS viewport, which crops the sidebar when VS Code is zoomed.
    const [page] = workbenches;
    const session = await bounded(page.context().newCDPSession(page), 5_000, 'Attach screenshot');
    try {
      const { data } = await bounded(
        session.send('Page.captureScreenshot', { format: 'png', fromSurface: true }),
        5_000,
        'Capture workbench'
      );
      await writeFile(file, Buffer.from(data, 'base64'), { mode: 0o600 });
    } finally {
      await bounded(session.detach(), 5_000, 'Detach screenshot');
    }
  };
  const recordControl = (action) => {
    metadata.controlActions.push({
      action,
      at: new Date().toISOString(),
      afterEvents: replay.getResult().scheduler.appliedEvents,
    });
  };
  try {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'vstream-'));
    metadata.workspace = workspace;
    const captureBytes = await readFile(metadata.capture);
    const capture = JSON.parse(captureBytes.toString('utf8'));
    metadata.captureSha256 = createHash('sha256').update(captureBytes).digest('hex');
    metadata.sourceSessionId = capture.sourceSessionId ?? capture.session?.id;
    metadata.sourceModel = capture.model ?? null;
    metadata.provenance = capture.scenario;
    metadata.timing = {
      shortGapMs: options['short-gap-ms'] ?? DEFAULT_SHORT_GAP_MS,
      maxGapMs: options['max-gap-ms'] ?? DEFAULT_MAX_GAP_MS,
    };
    const timeline = buildReplayTimeline(capture.events, metadata.timing);
    const duration = timeline.reduce((total, entry) => total + entry.delayMs, 0);
    const replayTimeout = options['replay-timeout-ms'] ?? 600_000;
    if (duration + 2_000 > replayTimeout)
      throw new Error(`Replay needs at least ${duration + 2_000}ms; increase --replay-timeout-ms`);
    replay = await createStreamingServer({
      capture,
      timeline,
      directory: workspace,
      checkpoints: options.checkpoints,
      onMessagePage,
      beforeMessagePage: coldOpen?.beforeMessagePage,
    });
    metadata.checkpoints = options.checkpoints ?? [];
    metadata.timingMode = metadata.checkpoints.length ? 'checkpointed' : 'continuous';
    proxy = await createBootstrapProxy(replay);
    metadata.sessionID = replay.getResult().sessionID;
    metadata.replayUrl = proxy.url;
    await mkdir(path.join(workspace, '.vscode'));
    const fakeCommand = path.join(
      workspace,
      process.platform === 'win32' ? 'fake-opencode.cmd' : 'fake-opencode'
    );
    await writeFile(
      fakeCommand,
      process.platform === 'win32'
        ? `@echo off\r\n"${process.execPath}" "${path.join(root, 'scripts/vscode-sandbox/fake-opencode.mjs')}" %*\r\n`
        : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(path.join(root, 'scripts/vscode-sandbox/fake-opencode.mjs'))} "$@"\n`,
      { mode: 0o700 }
    );
    // The launcher writes the executable path to the profile's user settings; Varro ignores it here.
    await json(path.join(workspace, '.vscode/settings.json'), {
      'varro.server.port': proxy.port,
      'varro.server.autoUpdate': false,
      'varro.server.autoStart': false,
      'security.workspace.trust.enabled': false,
      'telemetry.telemetryLevel': 'off',
      'update.mode': 'none',
      'workbench.startupEditor': 'none',
    });
    let begin;
    const started = new Promise((resolve) => {
      begin = resolve;
    });
    control = await createControl({
      status: () => {
        const result = replay.getResult();
        return { ...metadata, playbackState: result.state, progress: result.scheduler };
      },
      start: () => {
        if (metadata.phase !== 'armed') throw new Error(`Run is ${metadata.phase}, not armed`);
        metadata.phase = 'starting';
        recordControl('start');
        begin();
      },
      pause: () => {
        replay.pause();
        metadata.timingMode = 'checkpointed';
        recordControl('pause');
      },
      resume: () => {
        replay.resume();
        recordControl('resume');
      },
      snapshot: () => {
        if (!frame || !['armed', 'running'].includes(metadata.phase))
          throw new Error(`Cannot inspect editor in ${metadata.phase}`);
        if (snapshotOperation) throw new Error('Snapshot already in progress');
        snapshotOperation = (async () => {
          recordControl('snapshot');
          const prefix = path.join(output, `snapshot-${++snapshotCount}`);
          const evidence = {
            at: new Date().toISOString(),
            playbackState: replay.getResult().state,
            progress: replay.getResult().scheduler,
            route: await frame.evaluate(readRouteEvidence),
            dom: await frame.evaluate(readReplaySnapshot),
            screenshot: `${prefix}.png`,
          };
          await screenshot(evidence.screenshot);
          await json(`${prefix}.json`, evidence);
          return { json: `${prefix}.json`, screenshot: evidence.screenshot };
        })();
        return snapshotOperation.finally(() => {
          snapshotOperation = undefined;
        });
      },
      stop,
    });
    const controlPath = path.join(output, 'control.json');
    await json(controlPath, { version: 1, url: control.url, token: control.token, output });
    process.stdout.write(`${JSON.stringify({ control: controlPath, ...metadata })}\n`);
    log = createWriteStream(path.join(output, 'launcher.log'), { flags: 'wx', mode: 0o600 });
    log.on('error', (error) => controller.abort(error));
    controller.signal.throwIfAborted();
    child = spawn(process.execPath, [path.join(root, 'scripts/launch-ai-vscode.mjs')], {
      cwd: root,
      env: {
        ...process.env,
        VARRO_AI_WORKSPACE: workspace,
        VARRO_AI_SERVER_COMMAND: fakeCommand,
        VARRO_AI_REPLAY_URL: proxy.url,
        VARRO_AI_LAUNCH_INTENT: path.join(output, 'launch-intent.json'),
        VARRO_SANDBOX_FAKE_MODE: 'startup-exit',
        VARRO_SANDBOX_FAKE_VERSION: '1.18.30',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (data) => {
      launchOutput = (launchOutput + data).slice(-64_000);
    });
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    launchExit = new Promise((resolve) => {
      child.once('error', (error) => resolve({ error }));
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    const setupTimeout = options['setup-timeout-ms'] ?? 90_000;
    const setupSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(setupTimeout)]);
    const launched = await bounded(launchExit, setupTimeout, 'Launcher', setupSignal);
    if (launched.error) throw launched.error;
    if (launched.code !== 0)
      throw new Error(`Launcher exited: ${launched.code ?? launched.signal}`);
    const launchPath = /^Launch metadata: (.+)$/m.exec(launchOutput)?.[1];
    if (!launchPath) throw new Error('Launcher did not report metadata');
    metadata.launchMetadataPath = launchPath;
    launch = await readJson(launchPath);
    if (launch.workspace !== workspace) throw new Error('Launcher workspace mismatch');
    metadata.remoteDebuggingUrl = `http://127.0.0.1:${launch.remoteDebuggingPort}`;
    await json(path.join(output, 'launch.json'), launch);
    if (!(await ownedProcessExists(launch))) throw new Error('Launched host already exited');
    setupSignal.throwIfAborted();
    const targets = await fetch(`${metadata.remoteDebuggingUrl}/json/list`, {
      signal: AbortSignal.any([setupSignal, AbortSignal.timeout(5_000)]),
    }).then((response) => response.json());
    if (targets.filter(isVscodeWorkbenchTarget).length !== 1)
      throw new Error('Expected exactly one owned Extension Development Host');
    const { chromium } = await import('@playwright/test');
    setupSignal.throwIfAborted();
    // Use Playwright's native connection deadline, not a detached Promise.race. If stop arrives
    // during connection, acquire the result before checking cancellation so finally owns it.
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${launch.remoteDebuggingPort}`, {
      timeout: 5_000,
    });
    setupSignal.throwIfAborted();
    sidebarSearch = findSidebar(launch.remoteDebuggingPort, setupSignal).then((found) => {
      if (setupSignal.aborted) {
        found.close();
        setupSignal.throwIfAborted();
      }
      frame = found;
      return found;
    });
    frame = await bounded(sidebarSearch, setupTimeout, 'Sidebar', setupSignal);
    metadata.nativeNavigation = await bounded(
      frame.clickSession(metadata.sessionID, coldOpen && (() => coldOpen.observe(frame))),
      setupTimeout,
      'Open replay session',
      setupSignal
    );
    routeSearch = waitForSessionRoute(frame, metadata.sessionID, setupSignal);
    metadata.routeBefore = await bounded(
      routeSearch,
      15_000,
      'Selected session route',
      setupSignal
    );
    if (coldOpen) {
      // AI-05 must start observing before navigation and before the restored view receives
      // its history. The regular streaming observer starts too late for either boundary.
      await coldOpen.collect(frame, 'open', screenshot, setupSignal);
      const previousTarget = frame.targetID;
      frame.close();
      frame = null;
      await reloadVscodeWindow(launch.remoteDebuggingPort, 30_000, previousTarget);
      frame = await findSidebar(launch.remoteDebuggingPort, setupSignal);
      await coldOpen.observe(frame);
      routeSearch = waitForSessionRoute(frame, metadata.sessionID, setupSignal);
      metadata.routeAfterReload = await bounded(
        routeSearch,
        15_000,
        'Restored session',
        setupSignal
      );
      await coldOpen.collect(frame, 'reload', screenshot, setupSignal);
      begin();
    }
    metadata.observer =
      options.observer === 'off'
        ? { installed: false }
        : await bounded(frame.evaluate(installObserver), 5_000, 'Install observer', setupSignal);
    metadata.frame = {
      url: frame.url(),
      targetID: frame.targetID,
      surface: 'sidebar',
      viewId: 'sidebar',
    };
    metadata.phase = 'armed';
    await json(path.join(output, 'run.json'), metadata);
    process.stdout.write(`${JSON.stringify({ control: controlPath, ...metadata })}\n`);
    await bounded(
      started,
      options['start-timeout-ms'] ?? 300_000,
      'AI watcher start',
      controller.signal
    );
    const routeSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]);
    routeSearch = waitForSessionRoute(frame, metadata.sessionID, routeSignal);
    metadata.routeAtStart = await bounded(routeSearch, 5_000, 'Replay route at start', routeSignal);
    if (metadata.observer.installed)
      await bounded(
        frame.evaluate(() => globalThis.varroAiStreamingObserver.start()),
        5_000,
        'Start observer',
        controller.signal
      );
    metadata.phase = 'running';
    const result = await bounded(replay.start(), replayTimeout, 'Replay', controller.signal);
    await sleep(1_000, undefined, { signal: controller.signal });
    const finalRouteSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]);
    routeSearch = waitForSessionRoute(frame, metadata.sessionID, finalRouteSignal);
    metadata.routeAfter = await bounded(
      routeSearch,
      5_000,
      'Replay route after delivery',
      finalRouteSignal
    );
    await screenshot(path.join(output, 'completed.png'));
    await json(path.join(output, 'server-result.json'), result);
    if (result.state !== 'completed' || !result.canonicalMatch)
      throw new Error('Replay did not complete with canonical transcript equality');
    metadata.phase = 'completed';
  } catch (error) {
    metadata.phase = controller.signal.aborted ? 'stopped' : 'failed';
    metadata.error = error.message;
    if (frame) {
      try {
        await json(
          path.join(output, 'failure-dom.json'),
          await frame.evaluate(() => ({
            text: document.body.innerText,
            route: globalThis.__initialWebviewState?.activeSessionId,
            sessions: [...document.querySelectorAll('[data-session-id]')].map((element) => ({
              id: element.getAttribute('data-session-id'),
              className: element.className,
            })),
          }))
        );
        if (browser) await screenshot(path.join(output, 'failure.png'));
      } catch (captureError) {
        metadata.failureCaptureError = captureError.message;
      }
    }
  } finally {
    controller.abort(new Error('Run cleanup'));
    const clean = async (label, operation, nativeDeadline = false) => {
      try {
        if (nativeDeadline) await operation();
        else await bounded(operation(), 10_000, label);
      } catch (error) {
        cleanupErrors.push(`${label}: ${error.message}`);
      }
    };
    if (child && launchExit)
      await clean('Launcher exit', async () => {
        metadata.launcherCleanup = await stopLauncher(child, launchExit);
      });
    if (snapshotOperation)
      await clean('Pending snapshot', () => bounded(snapshotOperation, 16_000, 'Snapshot'), true);
    if (frame)
      await clean('Observer evidence', async () => {
        const metrics = await frame.evaluate(
          () => globalThis.varroAiStreamingObserver?.stop() ?? null
        );
        if (metrics) await json(path.join(output, 'observer.json'), metrics);
      });
    if (frame) {
      frame.close();
      metadata.pendingFrameRequests = frame.pendingCount();
    }
    if (replay)
      await clean('Replay close', async () => {
        await replay.close();
        await json(path.join(output, 'server-result.json'), replay.getResult());
      });
    if (proxy) await clean('Proxy close', proxy.close);
    if (control) await clean('Control close', control.close);
    if (browser)
      await clean('CDP disconnect', async () => {
        await browser.close();
        metadata.cdpDisconnected = !browser.isConnected();
      });
    if (workspace && child)
      await clean(
        'Owned host cleanup',
        async () => {
          launch ??= await recoverLaunch(workspace, output);
          if (!launch) return;
          metadata.hostCleanup = await cleanupOwnedHost(launch);
        },
        true
      );
    // Closing the owned host/transport rejects outstanding evaluate calls. Join the polling
    // loops as well, rather than allowing them to outlive the CLI after a deadline.
    await clean('Pending browser operations', async () => {
      await Promise.allSettled([sidebarSearch, routeSearch]);
      metadata.browserOperationsSettled = true;
    });
    if (log && !log.destroyed)
      await clean('Launcher log', () => new Promise((resolve) => log.end(resolve)));
    metadata.cleanupErrors = cleanupErrors;
    metadata.finishedAt = new Date().toISOString();
    metadata.retainedWorkspace = workspace;
    await json(path.join(output, 'run.json'), metadata);
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
  process.stdout.write(`${JSON.stringify(metadata)}\n`);
  if (metadata.phase !== 'completed' || cleanupErrors.length)
    throw new Error(metadata.error ?? cleanupErrors.join('; '));
  return metadata;
}

export async function main(args = process.argv.slice(2)) {
  const { command, options } = parseArgs(args);
  if (command === 'run') return runCapture(options);
  if (command === 'inspect') {
    const result = inspectCapture(await readJson(options.capture), {
      shortGapMs: options['short-gap-ms'] ?? DEFAULT_SHORT_GAP_MS,
      maxGapMs: options['max-gap-ms'] ?? DEFAULT_MAX_GAP_MS,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result;
  }
  if (command === 'prepare') {
    const suffix = options.seed.replaceAll(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
    const manifest = await prepareStreamingRun({
      sourceDatabase: options.source,
      directory: options.directory,
      controllerSessionId: options['controller-session'],
      sourceSessionId: options['source-session'],
      serverUrl: options['server-url'],
      seed: options.seed,
      count: options.count ?? 3,
      outputDirectory:
        options.output ??
        path.join(
          root,
          'artifacts/ai-streaming',
          `${new Date().toISOString().replaceAll(':', '-')}-${suffix}`
        ),
    });
    process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
    return manifest;
  }
  const result = await controlRequest(await readJson(options.control), command);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
