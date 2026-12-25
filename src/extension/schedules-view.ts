import { randomBytes } from 'node:crypto';
import { getRelativePathWithinWorkspace } from '../shared/workspace-path';
import {
  canDelete,
  canRunNow,
  type ScheduleInfo,
  type SchedulesSnapshot,
} from './schedules-service';

export type ScheduleRowView = {
  id: string;
  name: string;
  location: string;
  directory: string;
  status: 'active' | 'paused' | 'done';
  statusLabel: string;
  running: boolean;
  trigger: string;
  /** The raw schedule when the label rewrites it, such as cron text. */
  triggerDetail?: string;
  timeZone: string;
  actionLabel: string;
  actionText: string;
  target?: string;
  creatorSessionID?: string;
  targetSessionID?: string;
  nextDueAt?: number;
  lastRunAt?: number;
  lastOutcome?: string;
  lastOutput?: string;
  runCount: number;
  expires?: number;
  canPause: boolean;
  canResume: boolean;
  canRunNow: boolean;
  /** Paused or completed, and not mid-run. Active schedules must be paused first. */
  canDelete: boolean;
  /** Inside the current project folder, when the tab has one. */
  inProject: boolean;
};

export type SchedulesViewState = {
  availability: SchedulesSnapshot['availability'];
  reason?: string;
  error?: string;
  loading: boolean;
  updatedAt?: number;
  /** The folder the Current project filter keeps; absent without an open folder. */
  project?: { name: string; path: string };
  rows: ScheduleRowView[];
};

export type ScheduleWorkspaceFolder = { name: string; path: string };

const STATUS_RANK = { active: 0, paused: 1, done: 2 } as const;

export function buildSchedulesViewState(
  snapshot: SchedulesSnapshot,
  folders: readonly ScheduleWorkspaceFolder[],
  locale?: string,
  projectPath?: string
): SchedulesViewState {
  const rows = snapshot.schedules
    .toSorted(
      (left, right) =>
        Number(right.running) - Number(left.running) ||
        STATUS_RANK[left.status] - STATUS_RANK[right.status] ||
        (left.status === 'active'
          ? (left.nextDueAt ?? Infinity) - (right.nextDueAt ?? Infinity)
          : 0) ||
        right.updated - left.updated
    )
    .map((schedule) => ({
      ...toRow(schedule, snapshot.runNow, folders, locale),
      inProject:
        !!projectPath && getRelativePathWithinWorkspace(schedule.directory, projectPath) !== null,
    }));
  return {
    availability: snapshot.availability,
    reason: snapshot.reason,
    error: snapshot.error,
    loading: snapshot.loading,
    updatedAt: snapshot.updatedAt,
    project: projectPath
      ? { name: describeLocation(projectPath, folders), path: projectPath }
      : undefined,
    rows,
  };
}

function toRow(
  schedule: ScheduleInfo,
  runNowSupported: boolean,
  folders: readonly ScheduleWorkspaceFolder[],
  locale?: string
): Omit<ScheduleRowView, 'inProject'> {
  const action = schedule.action;
  const trigger = describeTrigger(schedule, locale);
  return {
    id: schedule.id,
    name: schedule.name,
    location: describeLocation(schedule.directory, folders),
    directory: schedule.directory,
    status: schedule.status,
    statusLabel: describeStatus(schedule),
    running: schedule.running,
    trigger,
    triggerDetail:
      schedule.trigger.type === 'cron' && trigger !== schedule.trigger.cron
        ? schedule.trigger.cron
        : undefined,
    timeZone: schedule.tz,
    actionLabel:
      action.type === 'prompt' ? 'Prompt' : action.type === 'code' ? 'Code Mode' : 'Shell command',
    actionText:
      action.type === 'prompt'
        ? action.prompt
        : action.type === 'code'
          ? action.code
          : action.command,
    target:
      action.type !== 'prompt'
        ? undefined
        : action.session
          ? 'Sends to an existing session'
          : action.subagent
            ? `Starts the ${action.subagent} subagent${action.model ? ` with ${action.model}` : ''}`
            : undefined,
    creatorSessionID: schedule.sessionID,
    targetSessionID: action.type === 'prompt' ? action.session : undefined,
    nextDueAt: schedule.status === 'active' ? schedule.nextDueAt : undefined,
    lastRunAt: schedule.lastRunAt,
    lastOutcome: schedule.lastOutcome,
    lastOutput: schedule.lastOutput,
    runCount: schedule.runCount,
    expires: schedule.expires,
    canPause: schedule.status === 'active',
    canResume: schedule.status === 'paused',
    canRunNow: canRunNow(schedule, runNowSupported),
    canDelete: canDelete(schedule),
  };
}

function describeStatus(schedule: ScheduleInfo): string {
  if (schedule.running) return 'Running';
  if (schedule.status === 'paused' && schedule.lastOutcome === 'failed')
    return 'Paused after a failure';
  if (schedule.status === 'done' && schedule.lastOutcome === 'expired') return 'Expired';
  return schedule.status === 'active'
    ? 'Active'
    : schedule.status === 'paused'
      ? 'Paused'
      : 'Completed';
}

function describeLocation(directory: string, folders: readonly ScheduleWorkspaceFolder[]): string {
  for (const folder of folders) {
    const relative = getRelativePathWithinWorkspace(directory, folder.path);
    if (relative === null) continue;
    return relative === '.' ? folder.name : `${folder.name}/${relative}`;
  }
  return directory;
}

export function describeTrigger(schedule: ScheduleInfo, locale?: string): string {
  const trigger = schedule.trigger;
  switch (trigger.type) {
    case 'at':
      return `Once, ${describeInstant(trigger.at, schedule, locale)}`;
    case 'every':
      return `Every ${trigger.every.trim().replace(/^1 /, '')}`;
    case 'cron':
      return describeCron(trigger.cron, locale) ?? trigger.cron;
    case 'event':
      return `${trigger.event} from ${trigger.server}`;
  }
}

function describeInstant(at: string, schedule: ScheduleInfo, locale?: string): string {
  const timeZone = validTimeZone(schedule.tz);
  if (schedule.nextDueAt !== undefined) return formatDate(schedule.nextDueAt, timeZone, locale);
  // A wall-clock time without an offset is already in the schedule's zone, so show it as written.
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(at))
    return formatDate(Date.parse(`${at}Z`), 'UTC', locale);
  const instant = Date.parse(at);
  return Number.isNaN(instant) ? at : formatDate(instant, timeZone, locale);
}

function formatDate(at: number, timeZone: string | undefined, locale?: string): string {
  return new Date(at).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone });
}

function validTimeZone(timeZone: string): string | undefined {
  if (!timeZone) return undefined;
  try {
    // Formatting throws a RangeError for an unknown zone.
    new Intl.DateTimeFormat('en-US', { timeZone }).format(0);
    return timeZone;
  } catch {
    // An unknown zone falls back to the editor's zone instead of failing the whole list.
    return undefined;
  }
}

const CRON_FIELDS = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12 },
  { min: 0, max: 7 },
] as const;

/** Describes common cron shapes, such as "Weekdays at 9:00 AM". Others keep their cron text. */
export function describeCron(cron: string, locale?: string): string | undefined {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return undefined;
  const fields: Array<number[] | null> = [];
  for (const [index, part] of parts.entries()) {
    const field = parseCronField(part, CRON_FIELDS[index]!);
    if (field === undefined) return undefined;
    fields.push(field);
  }
  const [minutes, hours, days, months, rawWeekdays] = fields;
  if (days || months) return undefined;
  const weekdays = rawWeekdays
    ? [...new Set(rawWeekdays.map((day) => day % 7))].toSorted((a, b) => a - b)
    : null;

  if (minutes?.length === 1 && hours?.length === 1) {
    const time = new Intl.DateTimeFormat(locale, {
      hour: 'numeric',
      minute: '2-digit',
      timeZone: 'UTC',
    }).format(Date.UTC(2000, 0, 1, hours[0]!, minutes[0]!));
    if (!weekdays) return `Every day at ${time}`;
    if (weekdays.join() === '1,2,3,4,5') return `Weekdays at ${time}`;
    if (weekdays.join() === '0,6') return `Weekends at ${time}`;
    const day = new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' });
    // 2 January 2000 was a Sunday, cron's day 0.
    const names = weekdays.map((weekday) => day.format(Date.UTC(2000, 0, 2 + weekday)));
    return `Every ${new Intl.ListFormat(locale).format(names)} at ${time}`;
  }
  if (weekdays) return undefined;

  if (hours) {
    if (minutes?.length !== 1 || hours.length < 2) return undefined;
    const step = hours[1]! - hours[0]!;
    // Evenly spaced across the whole day; `0 9-17 * * *` keeps its cron text.
    if (
      hours.length * step !== 24 ||
      !hours.every((hour, index) => hour === hours[0]! + index * step)
    )
      return undefined;
    const minute = String(minutes[0]).padStart(2, '0');
    return step === 1 ? `Every hour at :${minute}` : `Every ${step} hours at :${minute}`;
  }

  if (!minutes) return 'Every minute';
  if (minutes.length === 1) return `Every hour at :${String(minutes[0]).padStart(2, '0')}`;
  const step = minutes[1]! - minutes[0]!;
  // Evenly spaced across the whole hour; `0,15,30 * * * *` skips :45 and keeps its cron text.
  if (minutes.length * step === 60 && minutes.every((minute, index) => minute === index * step))
    return `Every ${step} minutes`;
  return undefined;
}

/** Expands one cron field. Returns null for `*`, and undefined for syntax this helper skips. */
function parseCronField(
  field: string,
  range: { min: number; max: number }
): number[] | null | undefined {
  if (field === '*') return null;
  const values = new Set<number>();
  for (const part of field.split(',')) {
    const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!match) return undefined;
    const start = match[1] === '*' ? range.min : Number(match[2]);
    const end = match[1] === '*' ? range.max : match[3] !== undefined ? Number(match[3]) : start;
    const step = match[4] !== undefined ? Number(match[4]) : 1;
    if (start < range.min || end > range.max || start > end || step < 1) return undefined;
    // `5/10` means from 5 to the end of the range.
    const last = match[4] !== undefined && match[3] === undefined ? range.max : end;
    for (let value = start; value <= last; value += step) values.add(value);
  }
  return [...values].toSorted((a, b) => a - b);
}

export function renderSchedulesHtml(cspSource: string): string {
  const nonce = randomBytes(16).toString('base64');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${escapeHtmlAttribute(cspSource)}; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
  <title>OpenCode Schedules</title>
  <style nonce="${nonce}">
    :root {
      color-scheme: light dark;
      --schedules-border: var(--vscode-contrastBorder, color-mix(in srgb, var(--vscode-foreground) 12%, transparent));
      --schedules-surface: color-mix(in srgb, var(--vscode-foreground) 3%, var(--vscode-editor-background));
      --schedules-inset: color-mix(in srgb, var(--vscode-foreground) 6%, var(--vscode-editor-background));
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      line-height: 1.5;
    }
    main {
      width: min(920px, 100%);
      margin: 0 auto;
      padding: 32px clamp(12px, 8%, 32px) 40px;
      container-type: inline-size;
    }
    header, .header-title, .header-controls { display: flex; align-items: center; gap: 8px 12px; }
    header { flex-wrap: wrap; justify-content: space-between; margin-bottom: 18px; }
    .header-controls { flex-wrap: wrap; gap: 8px; }
    h1 { margin: 0; font-size: 22px; font-weight: 600; }
    .summary { color: var(--vscode-descriptionForeground); white-space: nowrap; }
    @container (width < 48em) {
      .summary { display: none; }
    }
    .toggle { display: inline-flex; align-items: center; gap: 6px; color: var(--vscode-descriptionForeground); white-space: nowrap; }
    .toggle[hidden] { display: none; }
    main button.icon { display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; padding: 0; border-color: var(--vscode-contrastBorder, transparent); }
    button.icon svg { width: 16px; height: 16px; }
    @keyframes schedules-spin { to { transform: rotate(360deg); } }
    button.icon.spinning svg { animation: schedules-spin .8s linear infinite; }
    @keyframes schedules-pulse { 50% { opacity: .35; } }
    button.icon.pulsing svg { animation: schedules-pulse 1s ease-in-out infinite; }
    @media (prefers-reduced-motion: reduce) {
      button.icon.spinning svg, button.icon.pulsing svg { animation: none; opacity: .5; }
    }
    button {
      font: inherit;
      color: var(--vscode-button-secondaryForeground);
      background: var(--vscode-button-secondaryBackground);
      border: 1px solid var(--vscode-button-secondaryBorder, var(--vscode-contrastBorder, transparent));
      border-radius: 4px;
      padding: 3px 10px;
      cursor: pointer;
    }
    button:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }
    button:disabled { opacity: .55; cursor: default; }
    button.link { padding: 0; border: 0; background: none; color: var(--vscode-textLink-foreground); }
    button.link:hover { background: none; text-decoration: underline; }
    :focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
    .notice {
      padding: 12px 14px;
      margin-bottom: 14px;
      border: 1px solid var(--schedules-border);
      border-radius: 6px;
      background: var(--schedules-surface);
    }
    .notice.error {
      border-color: var(--vscode-inputValidation-errorBorder, var(--vscode-errorForeground));
      color: var(--vscode-errorForeground);
    }
    .empty { padding: 40px 0; text-align: center; color: var(--vscode-descriptionForeground); }
    ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
    .schedule { border: 1px solid var(--schedules-border); border-radius: 6px; background: var(--schedules-surface); }
    .schedule.done { opacity: .75; }
    .row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 12px; align-items: center; padding: 10px 12px; }
    .expand {
      display: grid;
      gap: 2px;
      min-width: 0;
      padding: 0;
      border: 0;
      color: inherit;
      background: none;
      text-align: left;
    }
    .expand:hover:not(:disabled) { background: none; }
    .title { display: flex; flex-wrap: wrap; align-items: center; gap: 3px 8px; min-width: 0; font-weight: 600; }
    .title span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .run-error { color: var(--vscode-errorForeground); font-size: 11px; }
    .meta { display: flex; flex-wrap: wrap; gap: 2px 10px; min-width: 0; overflow-wrap: anywhere; color: var(--vscode-descriptionForeground); font-size: 12px; }
    .meta .folder { font-weight: 500; }
    .badge {
      flex: none;
      padding: 0 7px;
      border-radius: 9px;
      border: 1px solid var(--schedules-border);
      font-size: 11px;
      font-weight: 500;
      line-height: 17px;
    }
    .badge.active { color: var(--vscode-testing-iconPassed, var(--vscode-foreground)); }
    .badge.running { color: var(--vscode-progressBar-background, var(--vscode-foreground)); }
    .badge.paused, .badge.done { color: var(--vscode-descriptionForeground); }
    .badge.failed { color: var(--vscode-errorForeground); }
    .actions { display: flex; gap: 6px; }
    .actions button.icon { width: 28px; height: 28px; }
    .actions button.pause { color: var(--vscode-charts-yellow, var(--vscode-editorWarning-foreground)); }
    .actions button.resume { color: var(--vscode-testing-iconPassed, var(--vscode-charts-green)); }
    .actions button.run { color: var(--vscode-charts-blue, var(--vscode-textLink-foreground)); }
    .actions button.danger { color: var(--vscode-errorForeground); }
    .details { display: grid; gap: 10px; padding: 0 12px 12px; border-top: 1px solid var(--schedules-border); padding-top: 10px; }
    dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 16px; margin: 0; }
    dt { color: var(--vscode-descriptionForeground); }
    dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
    h2 { margin: 0 0 4px; font-size: 12px; font-weight: 600; color: var(--vscode-descriptionForeground); }
    .text-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 4px; }
    .text-head h2 { margin: 0; }
    .text-head button.link { font-size: 12px; }
    pre {
      margin: 0;
      max-height: 320px;
      overflow: auto;
      padding: 8px 10px;
      border: 1px solid var(--schedules-border);
      border-radius: 4px;
      background: var(--schedules-inset);
      font-family: var(--vscode-editor-font-family);
      font-size: var(--vscode-editor-font-size);
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .row-error { color: var(--vscode-errorForeground); font-size: 12px; padding: 0 12px 10px; }
  </style>
</head>
<body>
  <main>
    <header>
      <div class="header-title">
        <h1>Schedules</h1>
        <span class="summary" id="summary"></span>
      </div>
      <div class="header-controls">
        <label class="toggle" id="project-toggle" hidden><input type="checkbox" id="current-project" /> Current project</label>
        <label class="toggle"><input type="checkbox" id="show-done" /> Show completed</label>
        <button type="button" class="icon" id="refresh" aria-label="Refresh" title="Refresh">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <!-- iconoir refresh-double -->
            <path d="M21.1679 8C19.6247 4.46819 16.1006 2 11.9999 2C6.81459 2 2.55104 5.94668 2.04932 11" />
            <path d="M17 8H21.4C21.7314 8 22 7.73137 22 7.4V3" />
            <path d="M2.88146 16C4.42458 19.5318 7.94874 22 12.0494 22C17.2347 22 21.4983 18.0533 22 13" />
            <path d="M7.04932 16H2.64932C2.31795 16 2.04932 16.2686 2.04932 16.6V21" />
          </svg>
        </button>
      </div>
    </header>
    <div id="notice" class="notice" hidden></div>
    <div id="content"><div class="empty">Loading schedules...</div></div>
  </main>
  <script nonce="${nonce}">
    (() => {
      const vscode = acquireVsCodeApi();
      const saved = vscode.getState() || {};
      const expanded = new Set(Array.isArray(saved.expanded) ? saved.expanded : []);
      const rowErrors = new Map();
      const pending = new Set();
      // Run now clicks by row id. An instant job would otherwise flash by unseen, so the row
      // reads Running for at least MIN_RUN_FEEDBACK_MS after a successful request.
      const runStartedAt = new Map();
      const MIN_RUN_FEEDBACK_MS = 1200;
      let showDone = saved.showDone === true;
      // Starts on: the count that opens this tab is scoped to the chat's folder.
      let currentProject = saved.currentProject !== false;
      let state = null;
      // The displayed order. Live updates keep it, so a paused row stays put instead of jumping
      // to the bottom; loading the tab, revisiting it, or pressing Refresh adopts the sorted order.
      let order = null;
      let reorderOnLoad = false;
      // The "row:field" whose Copy link briefly reads Copied.
      let copied = null;
      let copiedTimer;
      const content = document.getElementById('content');
      const notice = document.getElementById('notice');
      const summary = document.getElementById('summary');
      const showDoneInput = document.getElementById('show-done');
      const projectToggle = document.getElementById('project-toggle');
      const projectInput = document.getElementById('current-project');
      showDoneInput.checked = showDone;
      projectInput.checked = currentProject;

      const persist = () => vscode.setState({ expanded: [...expanded], showDone, currentProject });
      const el = (tag, className, text) => {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
      };
      const relative = (at) => {
        const format = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
        const minutes = (at - Date.now()) / 60000;
        if (Math.abs(minutes) < 1) return format.format(0, 'second');
        if (Math.abs(minutes) < 60) return format.format(Math.round(minutes), 'minute');
        const hours = minutes / 60;
        if (Math.abs(hours) < 24) return format.format(Math.round(hours), 'hour');
        return format.format(Math.round(hours / 24), 'day');
      };
      const absolute = (at, timeZone) => {
        try {
          return new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: timeZone || undefined });
        } catch {
          return new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
        }
      };
      const outcome = (value) => ({
        fired: 'Ran', late: 'Ran late', skipped: 'Skipped', disabled: 'Skipped (turned off)', failed: 'Failed', expired: 'Expired',
      })[value] || value;
      const send = (message) => vscode.postMessage(message);
      // Known rows keep their place; new rows take their sorted position.
      const arrange = (rows) => {
        if (!order) {
          order = rows.map((row) => row.id);
          return rows;
        }
        const byId = new Map(rows.map((row) => [row.id, row]));
        const next = order.filter((id) => byId.has(id));
        const known = new Set(next);
        rows.forEach((row, index) => {
          if (!known.has(row.id)) next.splice(Math.min(index, next.length), 0, row.id);
        });
        order = next;
        return next.map((id) => byId.get(id));
      };

      const control = (row, action) => {
        pending.add(row.id);
        rowErrors.delete(row.id);
        if (action === 'run') runStartedAt.set(row.id, Date.now());
        render();
        send(action === 'delete'
          ? { action: 'delete', id: row.id }
          : { action: 'control', id: row.id, control: action });
      };

      const sessionLink = (role, sessionId, directory) => {
        const button = el('button', 'link', 'Open session');
        button.dataset.focus = role;
        button.type = 'button';
        button.addEventListener('click', () => send({ action: 'openSession', sessionId, directory }));
        return button;
      };

      const renderDetails = (row) => {
        const details = el('div', 'details');
        details.id = 'details-' + row.id;
        const list = el('dl');
        const add = (label, value) => {
          if (value === undefined || value === null || value === '') return;
          list.append(el('dt', '', label));
          const dd = el('dd');
          if (typeof value === 'string') dd.textContent = value; else dd.append(value);
          list.append(dd);
        };
        add('Schedule', row.triggerDetail ? row.trigger + ' (' + row.triggerDetail + ')' : row.trigger);
        add('Time zone', row.timeZone);
        add('Folder', row.directory);
        add('Action', row.actionLabel);
        add('Target', row.target);
        if (row.targetSessionID) add('Target session', sessionLink('target', row.targetSessionID, row.directory));
        if (row.creatorSessionID) add('Created by', sessionLink('creator', row.creatorSessionID, row.directory));
        add('Runs', String(row.runCount));
        if (row.expires) add('Expires', absolute(row.expires, row.timeZone));
        details.append(list);
        details.append(textBlock(row, 'action', row.actionLabel, row.actionText));
        if (row.lastOutput) details.append(textBlock(row, 'output', 'Last output', row.lastOutput, 'last-output'));
        else {
          const output = el('div');
          output.append(
            el('h2', '', 'Last output'),
            el('div', 'meta', row.lastRunAt ? 'The last run produced no output.' : 'Not run yet.')
          );
          details.append(output);
        }
        return details;
      };

      // A focusable block, so Cmd/Ctrl+A can select just its text, with a Copy link.
      const textBlock = (row, field, label, text, className) => {
        const block = el('div');
        const head = el('div', 'text-head');
        const key = row.id + ':' + field;
        const copy = el('button', 'link', copied === key ? 'Copied' : 'Copy');
        copy.type = 'button';
        copy.dataset.focus = 'copy-' + field;
        copy.setAttribute('aria-label', 'Copy ' + label);
        copy.addEventListener('click', () => {
          send({ action: 'copy', text });
          copied = key;
          clearTimeout(copiedTimer);
          copiedTimer = setTimeout(() => {
            copied = null;
            render();
          }, 1500);
          render();
        });
        head.append(el('h2', '', label), copy);
        const pre = el('pre', className, text);
        pre.tabIndex = 0;
        pre.dataset.focus = 'text-' + field;
        pre.dataset.block = field;
        pre.setAttribute('aria-label', label);
        block.append(head, pre);
        return block;
      };
      const blockOf = (node) =>
        (node && (node.nodeType === 1 ? node : node.parentElement))?.closest('pre[data-block]') || null;
      // Text offset of a selection boundary inside a block.
      const offsetIn = (block, node, offset) => {
        const range = document.createRange();
        range.selectNodeContents(block);
        range.setEnd(node, offset);
        return range.toString().length;
      };
      // Rendering rebuilds the rows, so a selection inside a block is saved and restored.
      const saveBlockSelection = () => {
        const selection = document.getSelection();
        if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
        const block = blockOf(selection.anchorNode);
        if (!block || blockOf(selection.focusNode) !== block) return null;
        return {
          id: block.closest('.schedule')?.dataset.id,
          field: block.dataset.block,
          text: block.textContent,
          anchor: offsetIn(block, selection.anchorNode, selection.anchorOffset),
          focus: offsetIn(block, selection.focusNode, selection.focusOffset),
        };
      };
      const restoreBlockSelection = (list, saved) => {
        if (!saved) return;
        const item = [...list.children].find((node) => node.dataset.id === saved.id);
        const block = item && [...item.querySelectorAll('pre[data-block]')].find(
          (node) => node.dataset.block === saved.field
        );
        const text = block?.firstChild;
        if (!text || block.textContent !== saved.text) return;
        document.getSelection()?.setBaseAndExtent(text, saved.anchor, text, saved.focus);
      };

      // iconoir 7 regular icons: pause, play, flash, and trash.
      const ICONS = {
        pause: ['M6 18.4V5.6C6 5.26863 6.26863 5 6.6 5H9.4C9.73137 5 10 5.26863 10 5.6V18.4C10 18.7314 9.73137 19 9.4 19H6.6C6.26863 19 6 18.7314 6 18.4Z', 'M14 18.4V5.6C14 5.26863 14.2686 5 14.6 5H17.4C17.7314 5 18 5.26863 18 5.6V18.4C18 18.7314 17.7314 19 17.4 19H14.6C14.2686 19 14 18.7314 14 18.4Z'],
        resume: ['M6.90588 4.53682C6.50592 4.2998 6 4.58808 6 5.05299V18.947C6 19.4119 6.50592 19.7002 6.90588 19.4632L18.629 12.5162C19.0211 12.2838 19.0211 11.7162 18.629 11.4838L6.90588 4.53682Z'],
        run: ['M13 10V3L5 14H11V21L19 10H13Z'],
        delete: ['M20 9L18.005 20.3463C17.8369 21.3026 17.0062 22 16.0353 22H7.96474C6.99379 22 6.1631 21.3026 5.99496 20.3463L4 9', 'M21 6L15.375 6M3 6L8.625 6M8.625 6V4C8.625 2.89543 9.52043 2 10.625 2H13.375C14.4796 2 15.375 2.89543 15.375 4V6M8.625 6L15.375 6'],
      };
      const SVG_NS = 'http://www.w3.org/2000/svg';
      const actionButton = (row, action, label, busy) => {
        const button = el('button', 'icon ' + (action === 'delete' ? 'danger' : action));
        button.dataset.focus = action;
        button.type = 'button';
        button.disabled = busy;
        if (action === 'run' && runStartedAt.has(row.id)) {
          button.classList.add('pulsing');
          button.setAttribute('aria-busy', 'true');
        }
        button.title = label;
        button.setAttribute('aria-label', label + ': ' + row.name);
        const svg = document.createElementNS(SVG_NS, 'svg');
        for (const [name, value] of [['viewBox', '0 0 24 24'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.5'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'], ['aria-hidden', 'true']])
          svg.setAttribute(name, value);
        for (const d of ICONS[action]) {
          const path = document.createElementNS(SVG_NS, 'path');
          path.setAttribute('d', d);
          svg.append(path);
        }
        button.append(svg);
        button.addEventListener('click', () => control(row, action));
        return button;
      };

      const renderRow = (row) => {
        const item = el('li', 'schedule ' + row.status);
        item.dataset.id = row.id;
        const head = el('div', 'row');
        const expand = el('button', 'expand');
        expand.dataset.focus = 'expand';
        expand.type = 'button';
        expand.setAttribute('aria-expanded', String(expanded.has(row.id)));
        expand.setAttribute('aria-controls', 'details-' + row.id);
        const title = el('span', 'title');
        const running = row.running || runStartedAt.has(row.id);
        const statusClass = running ? 'running' : row.lastOutcome === 'failed' && row.status === 'paused' ? 'failed' : row.status;
        title.append(el('span', '', row.name), el('span', 'badge ' + statusClass, running ? 'Running' : row.statusLabel));
        const failed = row.lastOutcome === 'failed';
        if (failed && statusClass !== 'failed') title.append(el('span', 'run-error', 'Last run failed'));
        const meta = el('span', 'meta');
        meta.append(el('span', 'folder', row.location), el('span', '', row.trigger));
        if (row.nextDueAt) {
          const next = el('span', '', 'Next ' + relative(row.nextDueAt));
          next.title = absolute(row.nextDueAt, row.timeZone);
          meta.append(next);
        }
        if (row.lastRunAt) {
          const last = el('span', '', 'Last ' + relative(row.lastRunAt) + (row.lastOutcome && !failed ? ' · ' + outcome(row.lastOutcome) : ''));
          last.title = absolute(row.lastRunAt, row.timeZone);
          meta.append(last);
        }
        expand.append(title, meta);
        expand.addEventListener('click', () => {
          if (expanded.has(row.id)) expanded.delete(row.id); else expanded.add(row.id);
          persist();
          render();
        });
        const actions = el('div', 'actions');
        const busy = pending.has(row.id);
        if (row.canPause) actions.append(actionButton(row, 'pause', 'Pause', busy));
        if (row.canResume) actions.append(actionButton(row, 'resume', 'Resume', busy));
        if (row.canRunNow) actions.append(actionButton(row, 'run', 'Run now', busy));
        // The extension confirms with a native dialog; webviews cannot show confirm().
        if (row.canDelete) actions.append(actionButton(row, 'delete', 'Delete', busy));
        head.append(expand, actions);
        item.append(head);
        if (rowErrors.has(row.id)) item.append(el('div', 'row-error', rowErrors.get(row.id)));
        if (expanded.has(row.id)) item.append(renderDetails(row));
        return item;
      };

      function render() {
        if (!state) return;
        const message = state.availability === 'unavailable' ? state.reason : state.error;
        notice.hidden = !message;
        notice.className = 'notice' + (state.error && state.availability !== 'unavailable' ? ' error' : '');
        notice.textContent = message || '';
        projectToggle.hidden = !state.project;
        projectToggle.title = state.project ? state.project.path : '';
        if (state.availability === 'unavailable') {
          summary.textContent = '';
          content.replaceChildren();
          return;
        }
        const scoped = currentProject && state.project
          ? state.rows.filter((row) => row.inProject)
          : state.rows;
        const rows = scoped.filter((row) => showDone || row.status !== 'done');
        const done = scoped.filter((row) => row.status === 'done').length;
        const active = scoped.filter((row) => row.status === 'active').length;
        summary.textContent = state.availability === 'available'
          ? active + ' active · ' + (scoped.length - active - done) + ' paused' + (done ? ' · ' + done + ' completed' : '')
          : '';
        if (state.availability === 'unknown') {
          content.replaceChildren(el('div', 'empty', 'Loading schedules...'));
          return;
        }
        if (rows.length === 0) {
          content.replaceChildren(el('div', 'empty', scoped.length
            ? 'No active or paused schedules. Turn on Show completed to see finished ones.'
            : scoped !== state.rows && state.rows.length
              ? 'No schedules in ' + state.project.name + '. Turn off Current project to see other folders.'
              : 'No schedules yet. Ask the agent to run something on a timer, such as "every weekday at 9, summarize new issues".'));
          return;
        }
        const focused = document.activeElement;
        const focusedId = focused?.closest('.schedule')?.dataset.id;
        const selection = saveBlockSelection();
        const list = el('ul');
        list.setAttribute('aria-label', 'Schedules');
        list.append(...rows.map(renderRow));
        content.replaceChildren(list);
        if (focusedId !== undefined) {
          const item = [...list.children].find((node) => node.dataset.id === focusedId);
          const control = item && [...item.querySelectorAll('[data-focus]')].find(
            (node) => !node.disabled && node.dataset.focus === focused.dataset.focus
          );
          (control || item?.querySelector('.expand'))?.focus({ preventScroll: true });
        }
        restoreBlockSelection(list, selection);
      }

      // Cmd/Ctrl+A in a command or output block selects only that block. Stopping the event
      // keeps VS Code from running its own Select All on the whole page.
      document.addEventListener('keydown', (event) => {
        if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
        if (event.key !== 'a' && event.key !== 'A' && event.code !== 'KeyA') return;
        const current = document.getSelection();
        const block = blockOf(document.activeElement) || blockOf(current?.anchorNode);
        if (!block?.firstChild) return;
        // A selection already reaching past the block stays page-wide. VS Code's own Select All
        // focuses the last focused element first, which can be this block.
        if (
          current && !current.isCollapsed && current.rangeCount > 0 &&
          current.getRangeAt(0).intersectsNode(block) &&
          !(block.contains(current.anchorNode) && block.contains(current.focusNode))
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        document.getSelection()?.selectAllChildren(block);
      });

      projectInput.addEventListener('change', () => {
        currentProject = projectInput.checked;
        persist();
        render();
      });
      showDoneInput.addEventListener('change', () => {
        showDone = showDoneInput.checked;
        persist();
        render();
      });
      // Spin until the refreshed list arrives, and long enough that a quick refresh is visible.
      const refreshButton = document.getElementById('refresh');
      const MIN_SPIN_MS = 600;
      const MAX_SPIN_MS = 15000;
      let refreshStartedAt = 0;
      let spinTimer;
      const stopSpinning = (delay) => {
        clearTimeout(spinTimer);
        spinTimer = setTimeout(() => {
          refreshStartedAt = 0;
          refreshButton.classList.remove('spinning');
          refreshButton.removeAttribute('aria-busy');
        }, Math.max(0, delay));
      };
      refreshButton.addEventListener('click', () => {
        if (refreshStartedAt) return;
        refreshStartedAt = Date.now();
        refreshButton.classList.add('spinning');
        refreshButton.setAttribute('aria-busy', 'true');
        stopSpinning(MAX_SPIN_MS);
        reorderOnLoad = true;
        send({ action: 'refresh' });
      });
      window.addEventListener('message', (event) => {
        const message = event.data;
        if (!message || typeof message !== 'object') return;
        if (message.type === 'state') {
          if (message.reorder || (reorderOnLoad && !message.state.loading)) {
            order = null;
            reorderOnLoad = false;
          }
          state = { ...message.state, rows: arrange(message.state.rows) };
          if (refreshStartedAt && !state.loading)
            stopSpinning(MIN_SPIN_MS - (Date.now() - refreshStartedAt));
          render();
        } else if (message.type === 'focus-project') {
          // Opening from a chat's count shows that chat's folder again.
          currentProject = true;
          projectInput.checked = true;
          persist();
          render();
        } else if (message.type === 'control-result') {
          const id = message.id;
          const settle = () => {
            pending.delete(id);
            runStartedAt.delete(id);
            if (message.error) rowErrors.set(id, message.error); else rowErrors.delete(id);
            render();
          };
          const startedAt = runStartedAt.get(id);
          const wait = startedAt === undefined || message.error ? 0 : MIN_RUN_FEEDBACK_MS - (Date.now() - startedAt);
          if (wait > 0) setTimeout(settle, wait); else settle();
        }
      });
      // Relative times drift while the tab stays open.
      setInterval(render, 30000);
      send({ action: 'ready' });
    })();
  </script>
</body>
</html>`;
}

function escapeHtmlAttribute(value: string): string {
  return value.replace(/[&"<>]/g, (char) =>
    char === '&' ? '&amp;' : char === '"' ? '&quot;' : char === '<' ? '&lt;' : '&gt;'
  );
}
