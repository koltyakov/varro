/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- OpenCode automation responses and transport failures are untrusted and parsed here before use. */
import type { ServerStatus } from '../shared/protocol';
import { asRecord, isNumber, isString, type UnknownRecord } from '../shared/type-utils';
import { getRelativePathWithinWorkspace } from '../shared/workspace-path';
import type { OpenCodeApiVersion } from './opencode-connection';
import type { OpenCodeRequestOptions } from './open-code-transport';

/** Polls while the Schedules tab is visible; faster while a run is in progress. */
export const SCHEDULES_PANEL_INTERVAL_MS = 5_000;
export const SCHEDULES_RUNNING_INTERVAL_MS = 1_500;
/** Keeps the composer count fresh while only a chat view is visible. */
export const SCHEDULES_CHAT_INTERVAL_MS = 30_000;

const AUTOMATION_PATH = '/api/experimental/automation';
const MAX_LIST_BYTES = 4 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 64 * 1024;

export type ScheduleTrigger =
  | { type: 'at'; at: string }
  | { type: 'every'; every: string }
  | { type: 'cron'; cron: string }
  | { type: 'event'; server: string; event: string };

export type ScheduleAction =
  | { type: 'prompt'; prompt: string; session?: string; subagent?: string; model?: string }
  | { type: 'code'; code: string }
  | { type: 'shell'; command: string };

export type ScheduleStatus = 'active' | 'paused' | 'done';

/** The fields Varro shows from an OpenCode V2 `AutomationInfo`. */
export type ScheduleInfo = {
  id: string;
  name: string;
  directory: string;
  sessionID?: string;
  tz: string;
  trigger: ScheduleTrigger;
  action: ScheduleAction;
  status: ScheduleStatus;
  running: boolean;
  runCount: number;
  nextDueAt?: number;
  lastRunAt?: number;
  lastOutcome?: string;
  lastOutput?: string;
  expires?: number;
  created: number;
  updated: number;
};

export type SchedulesSnapshot = {
  /** `unknown` until the first answer; `unavailable` on V1, a stopped server, or a missing route. */
  availability: 'unknown' | 'available' | 'unavailable';
  /** Why schedules are unavailable. */
  reason?: string;
  /** True on V1, without the automation routes, or with automations turned off; not while stopped. */
  unsupported: boolean;
  schedules: readonly ScheduleInfo[];
  /** The last refresh failure. Earlier rows stay visible. */
  error?: string;
  /** Run now first shipped in OpenCode 2.4.5. */
  runNow: boolean;
  loading: boolean;
  updatedAt?: number;
};

export type ScheduleControl = 'pause' | 'resume' | 'run';

export interface SchedulesServer {
  readonly apiVersion: OpenCodeApiVersion;
  readonly status: ServerStatus;
  request(
    method: string,
    path: string,
    body?: unknown,
    options?: OpenCodeRequestOptions
  ): Promise<unknown>;
  on(event: 'status', listener: (status: ServerStatus) => void): unknown;
  off(event: 'status', listener: (status: ServerStatus) => void): unknown;
}

export type SchedulesServiceOptions = {
  /** Whether a chat view that shows the composer count is visible. */
  isChatVisible: () => boolean;
  setTimer?: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  now?: () => number;
};

const V1_REASON = 'Schedules need an OpenCode V2 server.';
const STOPPED_REASON = 'OpenCode is not running.';
const MISSING_ROUTE_REASON =
  'This OpenCode server does not provide automations. Update OpenCode to 2.3.1 or newer.';

export class SchedulesService {
  private snapshot: SchedulesSnapshot = {
    availability: 'unknown',
    unsupported: false,
    schedules: [],
    runNow: true,
    loading: false,
  };
  private readonly listeners = new Set<(snapshot: SchedulesSnapshot) => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inflight: Promise<void> | null = null;
  private readGeneration = 0;
  private connectionGeneration = 0;
  private previousStatus: ServerStatus;
  private routeMissing = false;
  private runNowMissing = false;
  private panelVisible = false;
  private disposed = false;
  private readonly setTimer: NonNullable<SchedulesServiceOptions['setTimer']>;
  private readonly clearTimer: NonNullable<SchedulesServiceOptions['clearTimer']>;
  private readonly now: () => number;

  constructor(
    private readonly server: SchedulesServer,
    private readonly options: SchedulesServiceOptions
  ) {
    this.setTimer = options.setTimer ?? ((callback, delay) => setTimeout(callback, delay));
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
    this.now = options.now ?? Date.now;
    this.previousStatus = server.status;
    server.on('status', this.handleServerStatus);
  }

  get state(): SchedulesSnapshot {
    return this.snapshot;
  }

  /** Bind a pending confirmation to the server that supplied its row. */
  get connectionId(): number {
    return this.connectionGeneration;
  }

  onDidChange(listener: (snapshot: SchedulesSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Shows whether the Schedules tab is visible, which selects the faster cadence. */
  setPanelVisible(visible: boolean): void {
    if (this.panelVisible === visible) return;
    this.panelVisible = visible;
    if (visible) void this.refresh();
    else this.schedule();
  }

  /** Starts polling after a chat view becomes ready, unless polling is already planned. */
  wake(): void {
    if (this.disposed || this.timer !== undefined || this.inflight) return;
    if (this.snapshot.availability === 'unknown') void this.refresh();
    else this.schedule();
  }

  /** Reads the automation list now. Concurrent callers share one request. */
  refresh(): Promise<void> {
    if (this.inflight) return this.inflight;
    this.cancelTimer();
    if (this.disposed) return Promise.resolve();
    const unavailable = this.unavailableReason();
    if (unavailable) {
      this.update({
        availability: 'unavailable',
        reason: unavailable,
        // A stopped server keeps what was known about its support.
        unsupported: unavailable === STOPPED_REASON ? this.snapshot.unsupported : true,
        schedules: [],
        error: undefined,
        loading: false,
      });
      return Promise.resolve();
    }
    const generation = this.readGeneration;
    this.update({ loading: true });
    // Start asynchronously so the cleanup below always sees this request assigned.
    const request: Promise<void> = Promise.resolve()
      .then(() => this.load(generation))
      .finally(() => {
        // A server status change replaces the request; only the current one may reschedule.
        if (this.inflight !== request) return;
        this.inflight = null;
        this.schedule();
      });
    this.inflight = request;
    return request;
  }

  private async load(generation: number): Promise<void> {
    try {
      const response = await this.server.request('GET', AUTOMATION_PATH, undefined, {
        unscoped: true,
        maxResponseBytes: MAX_LIST_BYTES,
      });
      if (generation !== this.readGeneration || this.disposed) return;
      const schedules = parseSchedules(asRecord(response)?.data);
      if (!schedules) throw new Error('OpenCode returned an invalid automation list');
      this.update({
        availability: 'available',
        reason: undefined,
        unsupported: false,
        schedules,
        error: undefined,
        runNow: !this.runNowMissing,
        loading: false,
        updatedAt: this.now(),
      });
    } catch (error: unknown) {
      if (generation !== this.readGeneration || this.disposed) return;
      if (isHttpStatus(error, 404)) {
        // The experimental route first shipped in OpenCode 2.3.1.
        this.routeMissing = true;
        this.update({
          availability: 'unavailable',
          reason: MISSING_ROUTE_REASON,
          unsupported: true,
          schedules: [],
          error: undefined,
          loading: false,
        });
      } else if (isHttpStatus(error, 403)) {
        // `automations: false` in config turns the routes off for that location.
        this.update({
          availability: 'unavailable',
          reason: stripStatus(errorMessage(error)) || 'Automations are turned off.',
          unsupported: true,
          schedules: [],
          error: undefined,
          loading: false,
        });
      } else {
        this.update({ error: errorMessage(error), loading: false });
      }
    }
  }

  /** Pauses, resumes, or runs one automation, then refreshes the list. */
  async control(id: string, control: ScheduleControl): Promise<void> {
    if (this.unavailableReason()) throw new Error(this.unavailableReason());
    const schedule = this.snapshot.schedules.find((item) => item.id === id);
    if (!schedule) throw new Error('This schedule no longer exists.');
    if (control === 'run') {
      if (!canRunNow(schedule, this.snapshot.runNow))
        throw new Error('Only active timer schedules that are not running can run now.');
    } else if (control === 'pause' ? schedule.status !== 'active' : schedule.status !== 'paused') {
      throw new Error(`This schedule is ${schedule.status} and cannot be ${control}d.`);
    }
    const connection = this.connectionGeneration;
    try {
      const response = await this.server.request(
        'POST',
        `${AUTOMATION_PATH}/${encodeURIComponent(id)}/${control}`,
        {},
        { unscoped: true, maxResponseBytes: MAX_LIST_BYTES }
      );
      if (connection !== this.connectionGeneration) return;
      const updated = parseSchedules([asRecord(response)?.data])?.[0];
      if (updated?.id === id) {
        this.update({
          schedules: this.snapshot.schedules.map((item) => (item.id === id ? updated : item)),
        });
      }
    } catch (error: unknown) {
      if (connection !== this.connectionGeneration) return;
      if (isHttpStatus(error, 404)) {
        if (/automation not found/i.test(errorMessage(error)))
          throw new Error('This schedule no longer exists.', { cause: error });
        if (control === 'run') {
          // The run route first shipped in OpenCode 2.4.5. Hide the control until a restart.
          this.runNowMissing = true;
          this.update({ runNow: false });
          throw new Error('Run now needs OpenCode 2.4.5 or newer.', { cause: error });
        }
      }
      throw new Error(stripStatus(errorMessage(error)), { cause: error });
    } finally {
      this.refreshAfterMutation(connection);
    }
  }

  /** Deletes one automation, removes its row at once, then refreshes the list. */
  async delete(id: string): Promise<void> {
    if (this.unavailableReason()) throw new Error(this.unavailableReason());
    const schedule = this.snapshot.schedules.find((item) => item.id === id);
    if (!schedule) throw new Error('This schedule no longer exists.');
    if (!canDelete(schedule)) throw new Error(DELETE_ACTIVE_REASON);
    const connection = this.connectionGeneration;
    try {
      await this.server.request(
        'DELETE',
        `${AUTOMATION_PATH}/${encodeURIComponent(id)}`,
        undefined,
        {
          unscoped: true,
          maxResponseBytes: MAX_LIST_BYTES,
        }
      );
    } catch (error: unknown) {
      if (connection !== this.connectionGeneration) return;
      // Already deleted elsewhere is the requested end state.
      if (!(isHttpStatus(error, 404) && /automation not found/i.test(errorMessage(error))))
        throw new Error(stripStatus(errorMessage(error)), { cause: error });
    } finally {
      this.refreshAfterMutation(connection);
    }
    if (connection === this.connectionGeneration)
      this.update({ schedules: this.snapshot.schedules.filter((item) => item.id !== id) });
  }

  private refreshAfterMutation(connection: number): void {
    if (connection !== this.connectionGeneration || this.disposed) return;
    // Supersede older reads, but keep other actions on this connection valid.
    this.readGeneration += 1;
    this.inflight = null;
    void this.refresh();
  }

  /** Counts unfinished schedules in the given folders, or null when the count must stay hidden. */
  summaryFor(folders: readonly string[]): { count: number; running: number } | null {
    if (this.snapshot.availability !== 'available' || folders.length === 0) return null;
    const scoped = this.snapshot.schedules.filter(
      (schedule) =>
        schedule.status !== 'done' &&
        folders.some(
          (folder) => getRelativePathWithinWorkspace(schedule.directory, folder) !== null
        )
    );
    if (scoped.length === 0) return null;
    return { count: scoped.length, running: scoped.filter((item) => item.running).length };
  }

  dispose(): void {
    this.disposed = true;
    this.connectionGeneration += 1;
    this.readGeneration += 1;
    this.cancelTimer();
    this.listeners.clear();
    this.server.off('status', this.handleServerStatus);
  }

  private readonly handleServerStatus = (status: ServerStatus) => {
    if (this.disposed) return;
    const previous = this.previousStatus;
    this.previousStatus = status;
    // SSE health changes also emit running status. They do not replace the REST server.
    if (
      previous.state === 'running' &&
      status.state === 'running' &&
      previous.url === status.url &&
      previous.apiVersion === status.apiVersion &&
      previous.eventStream !== status.eventStream
    )
      return;
    this.connectionGeneration += 1;
    this.readGeneration += 1;
    this.inflight = null;
    if (status.state === 'running') {
      // A restart or upgrade can add the routes; probe again.
      this.routeMissing = false;
      this.runNowMissing = false;
      this.update({ runNow: true });
      void this.refresh();
      return;
    }
    this.cancelTimer();
    this.update({
      availability: 'unavailable',
      reason: STOPPED_REASON,
      schedules: [],
      error: undefined,
      loading: false,
    });
  };

  private unavailableReason(): string | undefined {
    if (this.disposed || this.server.status.state !== 'running') return STOPPED_REASON;
    if (this.server.apiVersion !== 2) return V1_REASON;
    if (this.routeMissing) return MISSING_ROUTE_REASON;
    return undefined;
  }

  private interval(): number {
    if (this.panelVisible) {
      return this.snapshot.schedules.some((item) => item.running)
        ? SCHEDULES_RUNNING_INTERVAL_MS
        : SCHEDULES_PANEL_INTERVAL_MS;
    }
    // Hidden views skip the request; the slow timer lets a revealed view catch up.
    return SCHEDULES_CHAT_INTERVAL_MS;
  }

  private schedule(): void {
    this.cancelTimer();
    if (this.disposed || this.inflight || this.unavailableReason()) return;
    this.timer = this.setTimer(() => {
      this.timer = undefined;
      if (this.panelVisible || this.options.isChatVisible()) void this.refresh();
      else this.schedule();
    }, this.interval());
  }

  private cancelTimer(): void {
    if (this.timer === undefined) return;
    this.clearTimer(this.timer);
    this.timer = undefined;
  }

  private update(patch: Partial<SchedulesSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener(this.snapshot);
  }
}

export const DELETE_ACTIVE_REASON = 'Pause this schedule before deleting it.';

/** Only a schedule that cannot fire again on its own, and is not mid-run, can be deleted. */
export function canDelete(schedule: ScheduleInfo): boolean {
  return schedule.status !== 'active' && !schedule.running;
}

export function canRunNow(schedule: ScheduleInfo, runNowSupported: boolean): boolean {
  return (
    runNowSupported &&
    schedule.status === 'active' &&
    schedule.trigger.type !== 'event' &&
    !schedule.running
  );
}

/** Parses the list response; returns null when it is not a list. Malformed rows are skipped. */
export function parseSchedules(value: unknown): ScheduleInfo[] | null {
  if (!Array.isArray(value)) return null;
  return value.flatMap((item: unknown) => {
    const schedule = parseSchedule(asRecord(item));
    return schedule ? [schedule] : [];
  });
}

function parseSchedule(record: UnknownRecord | null): ScheduleInfo | null {
  if (!record || !isString(record.id) || !isString(record.directory)) return null;
  const status = record.status;
  if (status !== 'active' && status !== 'paused' && status !== 'done') return null;
  const trigger = parseTrigger(asRecord(record.trigger));
  const action = parseAction(asRecord(record.action));
  const time = asRecord(record.time);
  if (!trigger || !action || !isFiniteNumber(time?.created) || !isFiniteNumber(time.updated))
    return null;
  const output = isString(record.lastOutput) ? record.lastOutput : undefined;
  return {
    id: record.id,
    name: isString(record.name) && record.name.trim() ? record.name : record.id,
    directory: record.directory,
    sessionID: isString(record.sessionID) ? record.sessionID : undefined,
    tz: isString(record.tz) ? record.tz : '',
    trigger,
    action,
    status,
    running: record.running === true,
    runCount: isFiniteNumber(record.runCount) ? record.runCount : 0,
    nextDueAt: isFiniteNumber(record.nextDueAt) ? record.nextDueAt : undefined,
    lastRunAt: isFiniteNumber(record.lastRunAt) ? record.lastRunAt : undefined,
    lastOutcome: isString(record.lastOutcome) ? record.lastOutcome : undefined,
    lastOutput:
      output !== undefined && output.length > MAX_OUTPUT_CHARS
        ? `${output.slice(0, MAX_OUTPUT_CHARS)}\n…`
        : output,
    expires: isFiniteNumber(record.expires) ? record.expires : undefined,
    created: time.created,
    updated: time.updated,
  };
}

function parseTrigger(record: UnknownRecord | null): ScheduleTrigger | null {
  switch (record?.type) {
    case 'at':
      return isString(record.at) ? { type: 'at', at: record.at } : null;
    case 'every':
      return isString(record.every) ? { type: 'every', every: record.every } : null;
    case 'cron':
      return isString(record.cron) ? { type: 'cron', cron: record.cron } : null;
    case 'event':
      return isString(record.server) && isString(record.event)
        ? { type: 'event', server: record.server, event: record.event }
        : null;
    default:
      return null;
  }
}

function parseAction(record: UnknownRecord | null): ScheduleAction | null {
  switch (record?.type) {
    case 'prompt': {
      if (!isString(record.prompt)) return null;
      const to = asRecord(record.to);
      return {
        type: 'prompt',
        prompt: record.prompt,
        session: isString(to?.session) ? to.session : undefined,
        subagent: isString(to?.subagent) ? to.subagent : undefined,
        model: isString(to?.model) ? to.model : undefined,
      };
    }
    case 'code':
      return isString(record.code) ? { type: 'code', code: record.code } : null;
    case 'shell':
      return isString(record.command) ? { type: 'shell', command: record.command } : null;
    default:
      return null;
  }
}

function isFiniteNumber(value: unknown): value is number {
  return isNumber(value) && Number.isFinite(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stripStatus(message: string): string {
  return message.replace(/^\d{3}\s+/, '');
}

function isHttpStatus(error: unknown, status: number): boolean {
  return error instanceof Error && new RegExp(`^${status}\\b`).test(error.message);
}
