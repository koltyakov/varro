import * as vscode from 'vscode';
import type { ServerEvent } from '../shared/protocol';
import { asRecord, isNumber } from '../shared/type-utils';
import { logger } from './logger';
import type { OpenCodeServer } from './server';
import { formatTokenCount, readTodayUsage } from './usage-report-service';
import type { TodayUsage } from './usage-report-service';

const REFRESH_INTERVAL_MS = 30_000;
/** Timers can stall while the computer sleeps, so never wait for midnight in one step. */
const MAX_DAY_CHECK_MS = 5 * 60_000;
/** Whole units keep the item short. The tooltip has the exact total. */
const STATUS_BAR_FORMAT = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumFractionDigits: 0,
});

/** Opt-in total of the tokens used today, read from the local OpenCode database. */
export class DailyUsageStatusBar {
  private readonly item = vscode.window.createStatusBarItem(
    'varro.daily-usage',
    vscode.StatusBarAlignment.Right,
    // Just below the OpenCode version item, which places this to its right.
    999
  );
  private active = false;
  private disposed = false;
  private day = startOfDay(Date.now());
  /** Undefined before the first read, null when there is no local usage database. */
  private usage: TodayUsage | null | undefined;
  private updatedAt: number | undefined;
  private error: string | undefined;
  private reading: AbortController | undefined;
  private refreshPending = false;
  private lastReadAt = -Infinity;
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private dayTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly server: Pick<OpenCodeServer, 'isAttachOnly' | 'status'>,
    private readonly readUsage: typeof readTodayUsage = readTodayUsage
  ) {
    this.item.name = 'Tokens Used Today';
    this.item.command = 'varro.chat.openStats';
  }

  /** Re-check the setting, connection and date. Cheap enough for every status update. */
  update() {
    if (this.disposed) return;
    // Until the server runs, an external connection cannot be told apart from a local one.
    const active =
      vscode.workspace
        .getConfiguration('varro')
        .get<boolean>('usageReports.showTodayInStatusBar', false) === true &&
      this.server.status.state === 'running' &&
      !this.server.isAttachOnly;
    if (!active) {
      if (this.active) this.deactivate();
      return;
    }
    if (this.active) {
      this.checkDay();
      return;
    }
    this.active = true;
    this.checkDay();
    this.armDayTimer();
    this.render();
    this.requestRefresh();
  }

  handleServerEvent(event: ServerEvent) {
    if (this.active && finishesResponse(event)) this.requestRefresh();
  }

  dispose() {
    this.disposed = true;
    this.deactivate();
    this.item.dispose();
  }

  private deactivate() {
    this.active = false;
    this.reading?.abort();
    this.reading = undefined;
    this.refreshPending = false;
    this.error = undefined;
    clearTimeout(this.refreshTimer);
    clearTimeout(this.dayTimer);
    this.refreshTimer = undefined;
    this.dayTimer = undefined;
    this.item.hide();
  }

  private armDayTimer() {
    const now = new Date();
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
    this.dayTimer = setTimeout(
      () => {
        this.checkDay();
        this.armDayTimer();
      },
      Math.min(midnight - now.getTime(), MAX_DAY_CHECK_MS)
    );
  }

  private checkDay() {
    const day = startOfDay(Date.now());
    if (day === this.day) return;
    this.day = day;
    if (this.usage) this.usage = { total: 0, providers: [] };
    this.updatedAt = undefined;
    this.render();
    this.requestRefresh();
  }

  private requestRefresh() {
    if (!this.active || this.refreshTimer) return;
    if (this.reading) {
      this.refreshPending = true;
      return;
    }
    const wait = Math.min(this.lastReadAt + REFRESH_INTERVAL_MS - Date.now(), REFRESH_INTERVAL_MS);
    if (wait <= 0) {
      void this.refresh();
      return;
    }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refresh();
    }, wait);
  }

  private async refresh() {
    const controller = new AbortController();
    const day = this.day;
    this.reading = controller;
    this.refreshPending = false;
    this.lastReadAt = Date.now();
    try {
      const usage = await this.readUsage(this.lastReadAt, controller.signal);
      if (controller.signal.aborted) return;
      this.checkDay();
      // A read that crossed midnight counted the previous day. checkDay() queued another one.
      if (day === this.day) {
        this.usage = usage;
        this.updatedAt = Date.now();
        this.error = undefined;
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      if (message !== this.error) logger.warn(`Could not refresh today's token usage: ${message}`);
      this.error = message;
    }
    this.reading = undefined;
    this.render();
    if (this.refreshPending) this.requestRefresh();
  }

  private render() {
    if (!this.active || (!this.usage && !this.error)) {
      this.item.hide();
      return;
    }
    const lines: string[] = [];
    if (this.usage) {
      this.item.text = STATUS_BAR_FORMAT.format(this.usage.total);
      lines.push(`Tokens used today: ${this.usage.total.toLocaleString()}`);
      for (const provider of this.usage.providers)
        lines.push(`${provider.name}: ${formatTokenCount(provider.total)}`);
    } else {
      this.item.text = '$(warning) Tokens';
    }
    lines.push('');
    if (this.updatedAt !== undefined) {
      const time = new Date(this.updatedAt).toLocaleTimeString([], {
        hour: 'numeric',
        minute: '2-digit',
      });
      lines.push(`Updated at ${time}`);
    }
    if (this.error) lines.push(`Could not refresh: ${this.error}`);
    lines.push('Click to open the usage report');
    this.item.tooltip = lines.join('\n').trim();
    this.item.show();
  }
}

function startOfDay(now: number): number {
  return new Date(now).setHours(0, 0, 0, 0);
}

/** Steps and compactions record usage as they finish, before a long turn goes idle. */
function finishesResponse(event: ServerEvent): boolean {
  switch (event.type) {
    case 'session.idle':
    case 'session.compacted':
    case 'session.next.step.ended':
    case 'session.next.compaction.ended':
      return true;
    case 'session.status':
      return event.properties?.status?.type === 'idle';
    case 'message.updated': {
      const info = asRecord(event.properties?.info);
      return info?.role === 'assistant' && isNumber(asRecord(info.time)?.completed);
    }
    default:
      return false;
  }
}
