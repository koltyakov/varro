// Multi-window recovery against a real OpenCode binary. See docs/server-ownership.md#unexpected-stops.
import { execFile, fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  access,
  chmod,
  constants,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import http from 'node:http';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const windows = process.platform === 'win32';
const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(`--${name}`);
  return index < 0 ? undefined : args.splice(index, 2)[1];
};
const packTo = option('pack');
const binary = option('binary') ?? process.env.VARRO_OPENCODE_TEST_BINARY;
const output = path.resolve(option('output') ?? 'artifacts/ai-test-data');
const seed = Number(option('seed') ?? Date.now() % 100000);
const requested = args;

/** Copies made by --pack carry the bundled window and need neither the repository nor esbuild. */
async function windowBundle(destination) {
  const packed = path.join(here, 'window.cjs');
  if (existsSync(packed)) return packed;
  const { build } = await import('esbuild');
  const outfile = path.join(destination, 'window.cjs');
  await build({
    entryPoints: [path.join(here, 'window.mjs')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    mainFields: ['module', 'main'],
    alias: { vscode: path.join(here, 'vscode-stub.mjs') },
    define: { __VARRO_VERSION__: '"0.0.0-recovery"' },
    logLevel: 'error',
  });
  return outfile;
}

if (packTo) {
  await mkdir(packTo, { recursive: true });
  await windowBundle(packTo);
  for (const file of ['run.mjs', 'fault.mjs'])
    await copyFile(path.join(here, file), path.join(packTo, file));
  process.stdout.write(`${packTo}\n`);
  process.exit(0);
}
if (!binary)
  throw new Error(
    'Pass --binary or set VARRO_OPENCODE_TEST_BINARY to a native OpenCode V2 executable'
  );

await mkdir(output, { recursive: true });
const suite = await realpath(await mkdtemp(path.join(output, 'server-recovery-')));
const bundle = await windowBundle(suite);

class Window {
  statuses = [];
  notifications = [];
  requests = [];
  logs = [];
  unhandled = [];
  pending = new Map();
  nextId = 0;
  exited = false;

  constructor(world, name, folder) {
    this.world = world;
    this.name = name;
    this.child = fork(bundle, [], {
      cwd: folder,
      env: world.env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    this.child.stderr.on('data', (data) => this.logs.push(`[stderr] ${data}`));
    this.child.once('exit', () => {
      this.exited = true;
      for (const { reject } of this.pending.values()) reject(new Error(`${name} exited`));
    });
    this.ready = new Promise((resolve, fail) => {
      setTimeout(() => fail(new Error(`${name} did not become ready`)), 30_000).unref();
      this.child.once('error', fail);
      this.child.once('exit', () => fail(new Error(`${name} exited`)));
      this.child.on('message', (message) => {
        if (message.type === 'ready') resolve();
        else if (message.type === 'status') {
          this.statuses.push({ at: message.at, ...message.status });
          world.record(
            name,
            message.status.state,
            message.status.message,
            message.status.detail?.kind
          );
        } else if (message.type === 'notification') {
          this.notifications.push(message);
          world.record(name, `notification:${message.level}`, message.message);
        } else if (message.type === 'request') this.requests.push(message);
        else if (message.type === 'log') this.logs.push(message.line);
        else if (message.type === 'unhandled') this.unhandled.push(message.message);
        else if (message.type === 'result') {
          const waiter = this.pending.get(message.id);
          this.pending.delete(message.id);
          if (message.error) waiter?.reject(new Error(message.error));
          else waiter?.resolve(message.result);
        }
      });
    });
  }

  async call(operation, value, timeoutMs = 120_000) {
    await this.ready;
    const id = ++this.nextId;
    let timer;
    const result = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      timer = setTimeout(
        () => reject(new Error(`${this.name} did not answer ${operation} in ${timeoutMs}ms`)),
        timeoutMs
      );
    });
    this.child.send({ id, operation, value });
    try {
      return await result;
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }

  get status() {
    return this.statuses.at(-1) ?? { state: 'stopped' };
  }

  async kill() {
    this.world.record(this.name, 'host-killed');
    this.child.kill('SIGKILL');
    while (!this.exited) await sleep(20);
  }
}

/** One isolated machine state: home, database, registrations, and a private copy of the binary. */
class World {
  windows = [];
  timeline = [];
  started = Date.now();

  static async create(name, options = {}) {
    const world = new World();
    world.name = name;
    world.root = path.join(suite, name);
    const directory = (value) => path.join(world.root, value);
    for (const value of [
      'home',
      'data',
      'state',
      'cache',
      'config',
      'tmp',
      'bin',
      'workspace',
      'local',
    ])
      await mkdir(directory(value), { recursive: true, mode: 0o700 });
    if (options.chats) await world.provideChats();
    world.workspace = await world.project('workspace');
    world.binary = directory(`bin/oc-recovery${windows ? '.exe' : ''}`);
    // Never hard-link it. macOS can report any of a file's links as the executable of every
    // process that runs it, including a production server on this machine.
    await copyFile(await realpath(binary), world.binary, constants.COPYFILE_FICLONE);
    if (!windows) await chmod(world.binary, 0o755);
    const fault = path.join(here, 'fault.mjs');
    world.command = directory(`bin/opencode2${windows ? '.cmd' : ''}`);
    await writeFile(
      world.command,
      windows
        ? `@echo off\r\n"${process.execPath}" "${fault}" %*\r\nif errorlevel 1 exit /b %errorlevel%\r\n"${world.binary}" %*\r\n`
        : `#!/bin/sh\n"${process.execPath}" "${fault}" "$@" || exit $?\nexec "${world.binary}" "$@"\n`
    );
    if (!windows) await chmod(world.command, 0o755);
    // A native executable takes a different launch path from a script. It records no launches.
    if (options.executable) world.command = world.binary;
    const environment = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) =>
          !/^(?:OPENCODE|VARRO|XDG)_|_API_KEY$|_TOKEN$|^(?:AWS|AZURE|GOOGLE|ANTHROPIC)_/i.test(key)
      )
    );
    world.env = {
      ...environment,
      HOME: directory('home'),
      USERPROFILE: directory('home'),
      LOCALAPPDATA: directory('local'),
      APPDATA: directory('local'),
      PSModuleAnalysisCachePath: directory('local/ps-cache'),
      TMPDIR: directory('tmp'),
      TMP: directory('tmp'),
      TEMP: directory('tmp'),
      XDG_DATA_HOME: directory('data'),
      XDG_CONFIG_HOME: directory('config'),
      XDG_STATE_HOME: directory('state'),
      XDG_CACHE_HOME: directory('cache'),
      OPENCODE_DB: directory('data/test.db'),
      OPENCODE_TEST_HOME: directory('home'),
      VARRO_TEST_STATE_ROOT: directory('varro'),
      VARRO_RECOVERY_ROOT: world.root,
      VARRO_RECOVERY_COMMAND: world.command,
      VARRO_RECOVERY_SETTINGS: JSON.stringify(options.settings ?? {}),
    };
    if (options.port) world.env.VARRO_RECOVERY_PORT = String(options.port);
    return world;
  }

  /** Creates an empty Git project inside this world. */
  async project(name) {
    const folder = path.join(this.root, name);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await execute('git', ['init', '--quiet'], { cwd: folder });
    await writeFile(
      path.join(folder, 'opencode.json'),
      JSON.stringify(this.model ? {} : { enabled_providers: [] })
    );
    return folder;
  }

  /** Serves a local model that writes one line at a time, so a chat stays busy without a network. */
  async provideChats() {
    const answer = async (request, response) => {
      let body = '';
      for await (const data of request) body += data;
      const { messages = [], tools = [] } = JSON.parse(body || '{}');
      const prompt = JSON.stringify(messages.findLast(({ role }) => role === 'user') ?? '');
      // Title requests offer no tools. A continuation after a restart has no line count.
      const lines = tools.length ? Number(/lines:(\d+)/.exec(prompt)?.[1] ?? 1) : 1;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (delta, finish_reason = null) =>
        response.write(
          `data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
        );
      for (let line = 1; line <= lines && !response.destroyed; line += 1) {
        send({ content: `Line ${line}\n` });
        await sleep(200);
      }
      send({}, 'stop');
      response.end('data: [DONE]\n\n');
    };
    this.model = http.createServer((request, response) => {
      answer(request, response).catch((error) => response.destroy(error));
    });
    await new Promise((resolve) => this.model.listen(0, '127.0.0.1', resolve));
    const config = path.join(this.root, 'config/opencode');
    await mkdir(config, { recursive: true });
    await writeFile(
      path.join(config, 'opencode.json'),
      JSON.stringify({
        providers: {
          fixture: {
            package: '@opencode/ai/providers/openai-compatible',
            settings: {
              baseURL: `http://127.0.0.1:${this.model.address().port}/v1`,
              apiKey: 'fixture-only',
            },
            models: { fixture: { name: 'Fixture', limit: { context: 200000, output: 4000 } } },
          },
        },
      })
    );
  }

  record(window, state, message, kind) {
    const entry = { at: Date.now() - this.started, window, state };
    if (message) entry.message = message;
    if (kind) entry.kind = kind;
    this.timeline.push(entry);
  }

  open(count = 1, folder = this.workspace) {
    const opened = Array.from({ length: count }, () => {
      const window = new Window(this, `w${this.windows.length + 1}`, folder);
      this.windows.push(window);
      return window;
    });
    return opened;
  }

  get live() {
    return this.windows.filter((window) => !window.exited);
  }

  /**
   * Starts windows the way visible chat views do: one start, then continuous requests. An idle
   * window sends no requests, so only its own recovery can reconnect it.
   */
  async show(list, { idle = false } = {}) {
    await Promise.all(
      list.map(async (window) => {
        await window.ready;
        void window.call('start').catch(() => {});
        if (!idle) await window.call('poll', true);
      })
    );
  }

  async fault(value) {
    await writeFile(path.join(this.root, 'fault.json'), JSON.stringify(value));
  }

  async launches() {
    const text = await readFile(path.join(this.root, 'launches.jsonl'), 'utf8').catch(() => '');
    return text.trim()
      ? text
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : [];
  }

  get leasePath() {
    return path.join(this.root, 'varro/servers/varro-opencode-server-4096.json');
  }

  async lease() {
    return JSON.parse(await readFile(this.leasePath, 'utf8'));
  }

  /**
   * Processes whose own executable or script lies in this world's random directory. A path in
   * some other process's arguments, such as a viewer of these files, never qualifies.
   */
  async processes() {
    const inside = (value) => value?.startsWith(`${this.root}${path.sep}`) ?? false;
    if (windows) {
      const script =
        "Get-CimInstance Win32_Process | Select-Object ProcessId,ExecutablePath,CommandLine,@{n='Birth';e={$_.CreationDate.Ticks}} | ConvertTo-Json -Compress";
      const { stdout } = await execute(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { maxBuffer: 64 * 1024 * 1024 }
      );
      return [JSON.parse(stdout.trim() || '[]')]
        .flat()
        .filter(
          ({ ExecutablePath, CommandLine }) =>
            inside(ExecutablePath) ||
            (/\\cmd\.exe$/i.test(ExecutablePath ?? '') &&
              CommandLine?.includes(`/c ""${this.command}" `))
        )
        .map(({ ProcessId, ExecutablePath, CommandLine, Birth }) => ({
          pid: ProcessId,
          wrapper: /\\cmd\.exe$/i.test(ExecutablePath ?? ''),
          birth: String(Birth),
          command: CommandLine ?? '',
        }));
    }
    const { stdout } = await execute('ps', ['-axo', 'pid=,lstart=,command='], {
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C' },
    });
    return stdout
      .split('\n')
      .map((line) => /^\s*(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/.exec(line))
      .filter((match) => inside(match?.[3].replace(/^\/bin\/sh /, '')))
      .map((match) => ({ pid: Number(match[1]), birth: match[2], command: match[3] }));
  }

  async servers() {
    return (await this.processes()).filter(
      // Windows quotes each argument, and its cmd.exe wrapper names the script instead.
      ({ command, wrapper }) =>
        !wrapper &&
        command.includes(path.basename(this.binary)) &&
        /\s"?serve"?(?:\s|$)/.test(command)
    );
  }

  /** Signals only processes that still match after the caller selected them. */
  async signal(selected, signal) {
    const current = new Map((await this.processes()).map((entry) => [entry.pid, entry]));
    for (const { pid, birth, command } of selected) {
      const entry = current.get(pid);
      if (entry?.command !== command || entry.birth !== birth) continue;
      try {
        process.kill(pid, signal);
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
  }

  async killServer(signal = 'SIGKILL') {
    const servers = await this.servers();
    this.record('server', `signal:${signal}`, servers.map(({ pid }) => pid).join(','));
    await this.signal(servers, signal);
    return servers;
  }

  async until(description, timeoutMs, check) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
      try {
        last = await check();
        if (last) return last;
      } catch (error) {
        last = error;
      }
      await sleep(150);
    }
    throw new Error(
      `Timed out after ${timeoutMs}ms waiting for ${description}; last: ${last instanceof Error ? last.message : JSON.stringify(last)}; windows: ${JSON.stringify(this.live.map(({ name, status }) => [name, status.state, status.message, status.eventStream]))}`
    );
  }

  /** Every open window is connected, with a live stream, to the same single server. */
  async converged(timeoutMs = 60_000, since = 0) {
    await this.until('every window to be running with a live stream', timeoutMs, () =>
      this.live.every(
        ({ status, requests }) =>
          status.state === 'running' &&
          status.eventStream === 'healthy' &&
          (!since || !requests.length || requests.findLast((request) => request.ok)?.at > since)
      )
    );
    const infos = await Promise.all(this.live.map((window) => window.call('info')));
    if (new Set(infos.map(({ url }) => url)).size !== 1)
      throw new Error(`Windows use different servers: ${JSON.stringify(infos)}`);
    const servers = await this.servers();
    if (servers.length !== 1)
      throw new Error(`Expected one server, found ${JSON.stringify(servers)}`);
    // A window that still shows an earlier connection reports the process it was admitted to.
    const stale = infos.filter(({ pid }) => pid !== null && pid !== servers[0].pid);
    if (stale.length) throw new Error(`Windows report an earlier server: ${JSON.stringify(infos)}`);
    const owners = infos.filter(({ ownership }) => ownership === 'current-host');
    if (owners.length > 1)
      throw new Error(`Several windows own the server: ${JSON.stringify(infos)}`);
    return { url: infos[0].url, pid: servers[0].pid, owners: owners.length };
  }

  async ownerAndFollower() {
    const infos = await Promise.all(
      this.live.map(async (window) => ({ window, info: await window.call('info') }))
    );
    const owner = infos.find(({ info }) => info.ownership === 'current-host')?.window;
    return { owner, follower: infos.find(({ window }) => window !== owner).window };
  }

  errorsSince(at = 0) {
    return this.timeline.filter(
      (entry) =>
        entry.at >= at &&
        (entry.state === 'error' || /^notification:(?:error|warning|input)$/.test(entry.state))
    );
  }

  elapsed() {
    return Date.now() - this.started;
  }

  async close() {
    for (const window of this.live) window.child.kill('SIGKILL');
    while (this.live.length) await sleep(20);
    this.model?.closeAllConnections();
    this.model?.close();
    const deadline = Date.now() + 15_000;
    let remaining = await this.processes();
    while (remaining.length && Date.now() < deadline) {
      await this.signal(remaining, 'SIGKILL');
      await sleep(300);
      remaining = await this.processes();
    }
    await writeFile(
      path.join(this.root, 'evidence.json'),
      JSON.stringify(
        {
          timeline: this.timeline,
          launches: await this.launches(),
          unhandled: this.windows.flatMap(({ name, unhandled }) =>
            unhandled.map((message) => [name, message])
          ),
          failedRequests: this.windows.map(({ name, requests }) => [
            name,
            requests.filter(({ ok }) => !ok).map(({ at, message }) => [at - this.started, message]),
          ]),
          logs: Object.fromEntries(this.windows.map(({ name, logs }) => [name, logs])),
        },
        null,
        2
      )
    );
    if (remaining.length)
      throw new Error(`Fixture processes survived cleanup: ${JSON.stringify(remaining)}`);
    for (const directory of ['bin', 'data', 'cache', 'home', 'tmp'])
      await rm(path.join(this.root, directory), {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 200,
      }).catch(() => {});
  }
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

/** Runs a fault and reports how long every window needed to recover and what its user saw. */
async function heals(world, fault, { timeoutMs = 60_000, allowErrors = false } = {}) {
  const at = world.elapsed();
  const since = Date.now();
  await fault();
  // A window can still show its old running state just after the fault.
  await sleep(1500);
  const result = await world.converged(timeoutMs, since + 1500);
  const errors = world.errorsSince(at);
  if (!allowErrors)
    expect(
      errors.length === 0,
      `The user saw errors during automatic recovery: ${JSON.stringify(errors)}`
    );
  return { ...result, healedMs: world.elapsed() - at };
}

async function started(name, count, options) {
  const world = await World.create(name, options);
  const run = async () => {
    await world.show(world.open(count), options);
    return world.converged();
  };
  return { world, run };
}

function occupy(port) {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.destroy());
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function freePort() {
  const server = await occupy(0);
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** The same folder through this machine's own network share. It needs no setup or elevation. */
async function networkPath(folder) {
  const [, drive, rest] = /^([a-z]):(\\.*)$/i.exec(await realpath(folder)) ?? [];
  const share = `\\\\localhost\\${drive}$${rest}`;
  await access(share).catch((error) => {
    throw new SkippedError(`This machine does not serve ${share}: ${error.code}`);
  });
  return share;
}

class SkippedError extends Error {}

/** A reply that is still being written, so the next step interrupts real work if it is wrong. */
const writing = (world, window, chat) =>
  world.until('the reply to start', 30_000, async () => {
    const reply = await window.call('reply', chat);
    return reply.busy && /Line 5\n/.test(reply.text) && reply;
  });

const finished = async (world, window, chat, lines) => {
  const reply = await world.until('the reply to finish', 60_000, async () => {
    const value = await window.call('reply', chat);
    return !value.busy && value;
  });
  expect(
    !reply.error && reply.text.trim().endsWith(`Line ${lines}`),
    `The reply was interrupted: ${JSON.stringify(reply)}`
  );
};

/** One window in a network folder and one in a local folder, on the same server. */
const networkProject = (options) => async (name) => {
  const world = await World.create(name, { chats: true, ...options });
  return {
    world,
    body: async () => {
      const shared = await networkPath(await world.project('network'));
      const [remote] = world.open(1, shared);
      await world.show([remote]);
      await world.converged();
      const [local] = world.open(1);
      await world.show([local]);
      const before = await world.converged();
      const chat = await remote.call('chat', 'lines:20');
      expect(chat.directory === shared, `The chat moved to ${chat.directory}`);
      await finished(world, remote, chat, 20);
      const listed = async (window) =>
        (await window.call('sessions')).some(({ id }) => id === chat.id);
      expect(!(await listed(local)), 'The local project lists a chat of the network project');
      await remote.kill();
      const [reopened] = world.open(1, shared);
      await world.show([reopened]);
      const after = await world.converged();
      expect(await listed(reopened), 'The reopened network project lost its chat');
      const restarted = await heals(world, () => local.call('restart'));
      expect(restarted.pid !== after.pid, 'The server was not restarted');
      expect(await listed(reopened), 'The network project lost its chat after a restart');
      const errors = world.errorsSince();
      expect(errors.length === 0, `Errors: ${JSON.stringify(errors)}`);
      return { shared, survivedWindow: after.pid === before.pid };
    },
  };
};

const simple = (count, body, options) => async (name) => {
  const { world, run } = await started(name, count, options);
  return { world, body: async () => body(world, await run()) };
};

const scenarios = {
  'cold-start-race': async (name) => {
    const world = await World.create(name);
    return {
      world,
      body: async () => {
        await world.show(world.open(6));
        const result = await world.converged();
        expect(
          (await world.launches()).length === 1,
          'Racing windows launched more than one server'
        );
        expect(world.errorsSince().length === 0, `Errors: ${JSON.stringify(world.errorsSince())}`);
        return result;
      },
    };
  },
  'server-killed': simple(4, async (world, before) => {
    const result = await heals(world, () => world.killServer());
    expect(result.pid !== before.pid, 'The server was not replaced');
    expect((await world.launches()).length === 2, 'Recovery launched more than one replacement');
    return result;
  }),
  'server-terminated-gracefully': simple(3, async (world) =>
    heals(world, () => world.killServer('SIGTERM'))
  ),
  'server-killed-repeatedly': simple(3, async (world) => {
    const healed = [];
    for (let round = 0; round < 3; round += 1)
      healed.push((await heals(world, () => world.killServer())).healedMs);
    return { healed };
  }),
  'server-killed-after-stable-window': simple(3, async (world) => {
    for (let round = 0; round < 2; round += 1) await heals(world, () => world.killServer());
    await sleep(32_000);
    const healed = [];
    for (let round = 0; round < 2; round += 1)
      healed.push((await heals(world, () => world.killServer())).healedMs);
    return { healed };
  }),
  'owner-window-killed': simple(4, async (world, before) => {
    const { owner } = await world.ownerAndFollower();
    const result = await heals(world, () => owner.kill());
    expect(result.pid === before.pid, 'A closed window must not take the shared server with it');
    const after = await heals(world, () => world.killServer());
    return { afterServerKill: after.healedMs };
  }),
  'owner-window-and-server-killed-together': simple(4, async (world) => {
    const { owner } = await world.ownerAndFollower();
    return heals(world, () => Promise.all([owner.kill(), world.killServer()]));
  }),
  'owner-window-closed-then-server-killed': simple(3, async (world) => {
    await world.windows[0].call('exit').catch(() => {});
    await world.converged();
    return heals(world, () => world.killServer());
  }),
  'all-windows-killed-then-reopened': simple(3, async (world, before) => {
    await Promise.all(world.live.map((window) => window.kill()));
    await world.show(world.open(3));
    const result = await world.converged();
    expect(result.pid === before.pid, 'Reopened windows must reuse the surviving server');
    return result;
  }),
  'reboot-leaves-stale-records': simple(3, async (world) => {
    await Promise.all(world.live.map((window) => window.kill()));
    await world.killServer();
    await world.show(world.open(3));
    const result = await world.converged();
    expect(world.errorsSince().length === 0, `Errors: ${JSON.stringify(world.errorsSince())}`);
    return result;
  }),
  'window-killed-while-launching': async (name) => {
    const world = await World.create(name);
    return {
      world,
      body: async () => {
        await world.fault({ mode: 'slow', ms: 6000, count: 1 });
        const [first] = world.open(1);
        await world.show([first]);
        await world.until(
          'the first launch',
          15_000,
          async () => (await world.launches()).length === 1
        );
        await world.show(world.open(3));
        await sleep(1500);
        await first.kill();
        const result = await world.converged(90_000);
        // The dead window's launch is an orphan that only now reaches the real binary.
        await sleep(9000);
        const settled = await world.converged(30_000);
        expect(world.errorsSince().length === 0, `Errors: ${JSON.stringify(world.errorsSince())}`);
        return { ...result, settledPid: settled.pid, launches: (await world.launches()).length };
      },
    };
  },
  'window-killed-while-relaunching': simple(4, async (world) => {
    await world.fault({ mode: 'slow', ms: 6000, count: 1 });
    const at = world.elapsed();
    await world.killServer();
    const launch = await world.until('the replacement launch', 20_000, async () => {
      const launches = await world.launches();
      return launches.length === 2 && launches;
    });
    const starting = world.live.filter(
      ({ status }) => status.state === 'starting' && !status.waitingForWindow
    );
    const launcher = await world.until('the launching window', 5000, async () =>
      world.live.find(({ logs }) =>
        logs
          .findLast((line) => /Starting OpenCode server|stopped unexpectedly/.test(line))
          ?.includes('Starting OpenCode server')
      )
    );
    await launcher.kill();
    await world.converged(90_000);
    const healedMs = world.elapsed() - at;
    await sleep(9000);
    await world.converged(30_000);
    const errors = world.errorsSince(at);
    expect(errors.length === 0, `Errors: ${JSON.stringify(errors)}`);
    return { launches: launch.length, starting: starting.length, healedMs };
  }),
  'slow-start': async (name) => {
    const world = await World.create(name);
    return {
      world,
      body: async () => {
        await world.fault({ mode: 'slow', ms: 20_000, count: 1 });
        await world.show(world.open(4));
        const result = await world.converged(60_000);
        expect((await world.launches()).length === 1, 'A slow start was launched again');
        expect(world.errorsSince().length === 0, `Errors: ${JSON.stringify(world.errorsSince())}`);
        expect(
          world.timeline.length &&
            world.windows.some(({ statuses }) =>
              statuses.some((status) => status.waitingForWindow)
            ),
          'Waiting windows did not say why they wait'
        );
        return { ...result, readyMs: world.elapsed() };
      },
    };
  },
  'very-slow-start': async (name) => {
    const world = await World.create(name);
    return {
      world,
      body: async () => {
        // Beyond the 30-second health budget of one launch, once.
        await world.fault({ mode: 'slow', ms: 40_000, count: 1 });
        await world.show(world.open(3));
        const result = await world.converged(120_000);
        expect(world.errorsSince().length === 0, `Errors: ${JSON.stringify(world.errorsSince())}`);
        return { ...result, readyMs: world.elapsed(), launches: (await world.launches()).length };
      },
    };
  },
  'startup-crashes-then-recovers': async (name) => {
    const world = await World.create(name);
    return {
      world,
      body: async () => {
        await world.fault({ mode: 'crash', count: 2 });
        await world.show(world.open(4));
        const result = await world.converged(60_000);
        expect((await world.launches()).length === 3, 'Unexpected number of launches');
        expect(world.errorsSince().length === 0, `Errors: ${JSON.stringify(world.errorsSince())}`);
        return { ...result, readyMs: world.elapsed() };
      },
    };
  },
  'replacement-crashes-then-recovers': simple(4, async (world) => {
    await world.fault({ mode: 'crash', count: 2 });
    return heals(world, () => world.killServer());
  }),
  'persistent-crash-explains-opencode': simple(4, async (world) => {
    await world.fault({
      mode: 'crash',
      count: -1,
      stderr: 'fatal: database disk image is malformed\n',
      code: 70,
    });
    const at = world.elapsed();
    await world.killServer();
    await world.until('every window to explain the failure', 60_000, () =>
      world.live.every(({ status }) => status.state === 'error')
    );
    const reportedMs = world.elapsed() - at;
    const explained = world.live.map(({ status }) => status);
    for (const { message, detail } of explained) {
      expect(/database disk image is malformed/.test(message), `No reason: ${message}`);
      expect(
        detail?.retrying && detail.kind.startsWith('server-'),
        `Not attributed: ${JSON.stringify(detail)}`
      );
    }
    const launched = (await world.launches()).length;
    // One original launch and one shared set of restarts, however many windows are open.
    expect(launched <= 5, `The windows launched a failing OpenCode ${launched} times`);
    const flickers = world.timeline.length;
    await sleep(15_000);
    expect((await world.launches()).length === launched, 'Requests renewed the crash loop');
    expect(world.timeline.length === flickers, 'The explanation did not stay on screen');
    // The fault is repaired outside Varro. Nobody presses Restart.
    await world.fault(null);
    const repaired = world.elapsed();
    const result = await world.converged(120_000);
    const states = new Set(world.timeline.slice(flickers).map(({ state }) => state));
    states.delete('error');
    expect([...states].join() === 'running', `Healing was visible as ${[...states].join()}`);
    return {
      ...result,
      reportedMs,
      launched,
      healedAfterRepairMs: world.elapsed() - repaired,
      messages: [...new Set(explained.map(({ message }) => message))],
    };
  }),
  'persistent-crash-user-restart': simple(4, async (world) => {
    await world.fault({ mode: 'crash', count: -1 });
    await world.killServer();
    await world.until('every window to explain the failure', 60_000, () =>
      world.live.every(({ status }) => status.state === 'error')
    );
    await world.fault(null);
    const at = world.elapsed();
    await world.live[0].call('restart');
    const result = await world.converged(30_000);
    return { ...result, healedMs: world.elapsed() - at };
  }),
  'broken-from-the-start': async (name) => {
    const world = await World.create(name);
    return {
      world,
      body: async () => {
        await world.fault({ mode: 'crash', count: -1, stderr: 'fatal: config is broken\n' });
        await world.show(world.open(5));
        await world.until('every window to explain the failure', 60_000, () =>
          world.live.every(({ status }) => status.state === 'error')
        );
        const launched = (await world.launches()).length;
        expect(launched <= 4, `Launched ${launched} times`);
        for (const { status } of world.live)
          expect(/config is broken/.test(status.message), status.message);
        await world.fault(null);
        return { launched, ...(await world.converged(120_000)) };
      },
    };
  },
  'idle-windows-recover': simple(
    4,
    async (world) => {
      const healed = [];
      for (let round = 0; round < 2; round += 1)
        healed.push((await heals(world, () => world.killServer())).healedMs);
      return { healed };
    },
    { idle: true }
  ),
  'restart-from-a-window-that-did-not-launch': simple(
    4,
    async (world, before) => {
      const { follower } = await world.ownerAndFollower();
      const first = await heals(world, () => follower.call('restart'));
      expect(first.pid !== before.pid, 'The server was not restarted');
      const second = await heals(world, () => world.killServer());
      return { restartedMs: first.healedMs, killedMs: second.healedMs };
    },
    { idle: true }
  ),
  'new-window-while-server-hangs': simple(2, async (world, before) => {
    const servers = await world.killServer('SIGSTOP');
    const [late] = world.open(1);
    await world.show([late]);
    await world.until(
      'the new window to explain the hang',
      60_000,
      () => late.status.state === 'error'
    );
    const { message, detail } = late.status;
    expect(detail?.kind === 'server-unresponsive', `${message} ${JSON.stringify(detail)}`);
    await world.signal(servers, 'SIGCONT');
    const result = await world.converged(60_000);
    expect(result.pid === before.pid, 'A hung server was replaced without the user');
    return { ...result, message };
  }),
  'hung-server-resumes': simple(3, async (world, before) => {
    const servers = await world.killServer('SIGSTOP');
    await sleep(20_000);
    await world.signal(servers, 'SIGCONT');
    const result = await world.converged(90_000, Date.now());
    expect(result.pid === before.pid, 'A busy server was replaced');
    expect(world.errorsSince().length === 0, `Errors: ${JSON.stringify(world.errorsSince())}`);
    return result;
  }),
  'user-restarts-from-two-windows-at-once': simple(4, async (world, before) => {
    let outcomes = [];
    const result = await heals(world, async () => {
      outcomes = await Promise.allSettled(
        world.live.slice(0, 2).map((window) => window.call('restart'))
      );
    });
    expect(result.pid !== before.pid, 'The server was not restarted');
    expect(
      outcomes.every(({ status }) => status === 'fulfilled'),
      `A restart failed: ${outcomes.map(({ reason }) => reason?.message)}`
    );
    return result;
  }),
  'user-restart-is-followed': simple(4, async (world, before) => {
    const result = await heals(world, () => world.windows[0].call('restart'));
    expect(result.pid !== before.pid, 'The server was not restarted');
    return result;
  }),
  'automatic-restart-off': simple(
    3,
    async (world) => {
      await world.killServer();
      await world.until('every window to report the stop', 30_000, () =>
        world.live.every(({ status }) => status.state === 'error')
      );
      for (const { status } of world.live)
        expect(
          /OpenCode server stopped unexpectedly.*Automatic restart is turned off/.test(
            status.message
          ),
          status.message
        );
      await sleep(8000);
      expect((await world.servers()).length === 0, 'A server was relaunched despite the setting');
      await world.live[1].call('restart');
      return world.converged(60_000);
    },
    { settings: { 'server.autoRestart': false } }
  ),
  'fixed-port-taken-during-outage': async (name) => {
    const port = await freePort();
    const { world, run } = await started(name, 2, { port });
    return {
      world,
      body: async () => {
        await run();
        await world.killServer();
        const blocker = await world.until('the port to be free', 5000, () => occupy(port));
        let messages;
        try {
          await world.until('an explanation', 60_000, () =>
            world.live.every(({ status }) => status.state === 'error')
          );
          messages = [...new Set(world.live.map(({ status }) => status.message))];
          for (const message of messages)
            expect(/Port \d+ is already in use/.test(message), message);
        } finally {
          await new Promise((resolve) => blocker.close(resolve));
        }
        const freed = world.elapsed();
        const result = await world.converged(120_000);
        return { ...result, messages, healedMs: world.elapsed() - freed };
      },
    };
  },
  'damaged-records': simple(2, async (world) => {
    await Promise.all(world.live.map((window) => window.kill()));
    await world.killServer();
    // A host can die between creating its claim and writing it.
    await writeFile(`${world.leasePath}.claim`, '', { mode: 0o600 });
    const at = world.elapsed();
    await world.show(world.open(3));
    const result = await world.converged(90_000);
    const errors = world.errorsSince(at);
    expect(errors.length === 0, `Errors: ${JSON.stringify(errors)}`);
    return { ...result, readyMs: world.elapsed() - at };
  }),
  'chat-outlives-its-window': simple(
    2,
    async (world, before) => {
      const { owner, follower } = await world.ownerAndFollower();
      const chat = await owner.call('chat', 'lines:40');
      await writing(world, follower, chat);
      const result = await heals(world, () => owner.kill());
      expect(result.pid === before.pid, 'Closing the window that launched the server ended it');
      await finished(world, follower, chat, 40);
      return result;
    },
    { chats: true, executable: true }
  ),
  'restart-respects-a-chat-in-another-window': simple(
    2,
    async (world, before) => {
      const [first, second] = world.live;
      const chat = await first.call('chat', 'lines:60');
      await writing(world, second, chat);
      const refused = await second.call('restart').then(
        () => null,
        (error) => error.message
      );
      expect(/session/i.test(refused ?? ''), `The restart was not refused: ${refused}`);
      expect((await world.converged()).pid === before.pid, 'A refused restart stopped the server');
      expect((await first.call('reply', chat)).busy, 'A refused restart ended the chat');
      const result = await heals(world, () => second.call('restart', { force: true }));
      expect(result.pid !== before.pid, 'The forced restart did not replace the server');
      const reply = await first.call('reply', chat);
      expect(!/Line 60/.test(reply.text), 'The reply finished, so nothing was interrupted');
      return { ...result, refused };
    },
    { chats: true, executable: true }
  ),
  'two-projects-share-a-server': async (name) => {
    const world = await World.create(name, { chats: true, executable: true });
    return {
      world,
      body: async () => {
        const windowsByProject = [];
        for (const project of ['first project', 'second-project-é']) {
          const [window] = world.open(1, await world.project(project));
          await world.show([window]);
          windowsByProject.push(window);
        }
        const before = await world.converged();
        const chats = await Promise.all(
          windowsByProject.map((window) => window.call('chat', 'lines:10'))
        );
        expect(chats[0].directory !== chats[1].directory, 'Both chats use one project');
        const separate = async (step) => {
          for (const [index, window] of windowsByProject.entries()) {
            const ids = (await window.call('sessions')).map(({ id }) => id);
            expect(
              ids.join() === chats[index].id,
              `${step}: project ${index + 1} lists ${JSON.stringify(ids)}`
            );
          }
        };
        await Promise.all(
          windowsByProject.map((window, index) => finished(world, window, chats[index], 10))
        );
        await separate('before the restart');
        const result = await heals(world, () => world.killServer());
        expect(result.pid !== before.pid, 'The server was not replaced');
        await separate('after the restart');
        return result;
      },
    };
  },
  'network-project-executable': networkProject({ executable: true }),
  'network-project-script': networkProject(),
  chaos: simple(4, async (world) => {
    let state = seed;
    const random = (limit) => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state % limit;
    };
    const actions = [];
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      const action = [
        'kill-server',
        'kill-window',
        'open-window',
        'close-window',
        'restart',
        'crash-start',
        'slow-start',
      ][random(7)];
      const window = world.live[random(Math.max(1, world.live.length))];
      actions.push([world.elapsed(), action]);
      if (action === 'kill-server') await world.killServer();
      else if (action === 'kill-window' && world.live.length > 2) await window.kill();
      else if (action === 'close-window' && world.live.length > 2)
        await window.call('exit').catch(() => {});
      else if (action === 'open-window' && world.live.length < 7) await world.show(world.open(1));
      else if (action === 'restart') void window.call('restart').catch(() => {});
      else if (action === 'crash-start') await world.fault({ mode: 'crash', count: 1 });
      else if (action === 'slow-start') await world.fault({ mode: 'slow', ms: 4000, count: 1 });
      await sleep(500 + random(9000));
    }
    await world.fault(null);
    const at = world.elapsed();
    const result = await world.converged(120_000, Date.now());
    const errors = world.errorsSince();
    // Faults can follow each other faster than the restart budget recovers. Giving up is then
    // correct, as long as the explanation names OpenCode and the windows healed afterwards.
    const misleading = errors.filter(({ kind }) => !kind?.startsWith('server-'));
    expect(misleading.length === 0, `Seed ${seed}: ${JSON.stringify(misleading)}`);
    return {
      seed,
      actions: actions.length,
      settledMs: world.elapsed() - at,
      explained: errors.length,
      ...result,
    };
  }),
};
// Windows has neither stop signals nor a graceful external termination.
const unsupported = windows
  ? ['hung-server-resumes', 'new-window-while-server-hangs', 'server-terminated-gracefully']
  : ['network-project-executable', 'network-project-script'];

const names = requested.length
  ? requested
  : Object.keys(scenarios).filter((name) => !unsupported.includes(name));
const results = [];
const version = (await execute(binary, ['--version'])).stdout.trim();
process.stdout.write(
  `${os.type()} ${os.release()} ${os.arch()} node ${process.version} ${version}\n${suite}\n`
);
for (const name of names) {
  if (!scenarios[name]) throw new Error(`Unknown scenario: ${name}`);
  const began = Date.now();
  let world;
  let outcome;
  try {
    const scenario = await scenarios[name](name);
    world = scenario.world;
    const detail = await scenario.body();
    const unhandled = world.windows.flatMap(({ unhandled: values }) => values);
    expect(unhandled.length === 0, `Unhandled rejections: ${unhandled.join('\n')}`);
    outcome = { name, ok: true, detail };
  } catch (error) {
    outcome =
      error instanceof SkippedError
        ? { name, ok: true, skipped: error.message }
        : { name, ok: false, error: error.message };
  }
  try {
    await world?.close();
  } catch (error) {
    outcome = { ...outcome, ok: false, cleanup: error.message };
  }
  outcome.seconds = Math.round((Date.now() - began) / 1000);
  results.push(outcome);
  process.stdout.write(
    `${outcome.skipped ? 'SKIP' : outcome.ok ? 'PASS' : 'FAIL'} ${JSON.stringify(outcome)}\n`
  );
  await writeFile(
    path.join(suite, 'results.json'),
    JSON.stringify({ platform: process.platform, arch: os.arch(), version, seed, results }, null, 2)
  );
}
process.exitCode = results.every(({ ok }) => ok) ? 0 : 1;
