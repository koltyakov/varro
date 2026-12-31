import type { PendingAttentionEntry } from './session-state-manager';

type NotificationKind =
  | PendingAttentionEntry['kind']
  | CompletedNotification['kind']
  | 'background-stuck';

export interface AttentionNotificationSettings {
  sound: Record<NotificationKind, boolean>;
  native: boolean;
}

export interface AttentionNotificationTransport {
  show(notification: AttentionNotification): Promise<void>;
  dismiss(): Promise<void>;
  playSound(): Promise<void>;
  dispose(): void;
}

export interface AttentionNotification {
  projectName: string;
  chatTitle: string;
  message: string;
  sessionID: string;
}

export interface AttentionNotificationHost {
  getPending(): ReadonlyMap<string, PendingAttentionEntry>;
  completionRevisionFor(sessionID: string): number | undefined;
  getSettings(): AttentionNotificationSettings;
  isFocused(): boolean;
  isInScope(sessionID: string): boolean;
  /** Check for an open destination only when a batch includes a moved chat. */
  loadWindowFilter?(
    sessionIDs: ReadonlySet<string>
  ): Promise<(sessionID: string) => boolean> | undefined;
  titleFor(sessionID: string): string | undefined;
  /** Resolves once a missing title was looked up, or returns undefined when no read is needed. */
  loadTitle(sessionID: string): Promise<void> | undefined;
  /** The same for whether the session is a subagent, whose completion revision is undefined. */
  loadParent(sessionID: string): Promise<void> | undefined;
  projectNameFor(sessionID: string): string | undefined;
  reportError(channel: 'sound' | 'native' | 'dismiss', error: Error): void;
}

interface CompletedNotification {
  sessionID: string;
  kind: 'completed' | 'plan-ready';
  revision: number;
}

/** Batches actionable requests and live root-turn completions from the extension host. */
export class AttentionNotifications {
  private readonly observed = new Set<string>();
  private readonly queued = new Set<string>();
  private readonly completions = new Map<string, CompletedNotification>();
  /** Sessions currently flagged with a possibly stuck background process. */
  private readonly stuckSessions = new Set<string>();
  private readonly stuckQueued = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private nextDeliveryAt = 0;
  private disposed = false;
  private focused: boolean;

  constructor(
    private readonly host: AttentionNotificationHost,
    private readonly transport: AttentionNotificationTransport
  ) {
    this.focused = host.isFocused();
  }

  complete(sessionID: string, kind: CompletedNotification['kind']): void {
    if (this.disposed) return;
    const settings = this.host.getSettings();
    if (!this.isEventEnabled(kind, settings) || !this.shouldNotify(sessionID)) return;
    const revision = this.host.completionRevisionFor(sessionID);
    if (revision === undefined) return;
    this.completions.set(sessionID, { sessionID, kind, revision });
    this.update();
  }

  /** Alerts once per episode when a background process the session waits for looks stuck. */
  backgroundStuck(sessionID: string, stuck: boolean): void {
    if (this.disposed) return;
    if (!stuck) {
      this.stuckSessions.delete(sessionID);
      if (this.stuckQueued.delete(sessionID)) this.update();
      return;
    }
    if (this.stuckSessions.has(sessionID)) return;
    this.stuckSessions.add(sessionID);
    if (
      !this.isEventEnabled('background-stuck', this.host.getSettings()) ||
      !this.shouldNotify(sessionID)
    )
      return;
    this.stuckQueued.add(sessionID);
    this.update();
  }

  update(): void {
    if (this.disposed) return;
    const focused = this.host.isFocused();
    if (focused && !this.focused) {
      void this.deliverChannel('dismiss', this.transport.dismiss());
    }
    this.focused = focused;
    const pending = this.host.getPending();
    const settings = this.host.getSettings();
    for (const id of this.observed) {
      if (!pending.has(id)) this.observed.delete(id);
    }
    for (const id of this.queued) {
      const request = pending.get(id);
      if (
        !request ||
        !this.isEventEnabled(request.kind, settings) ||
        !this.host.isInScope(request.sessionID) ||
        this.host.isFocused()
      ) {
        this.queued.delete(id);
      }
    }
    for (const [id, completion] of this.completions) {
      if (
        !this.isCurrentCompletion(completion) ||
        !this.isEventEnabled(completion.kind, settings)
      ) {
        this.completions.delete(id);
      }
    }
    for (const id of this.stuckQueued) {
      if (!this.isCurrentStuck(id, settings)) this.stuckQueued.delete(id);
    }

    for (const [id, request] of pending) {
      if (this.observed.has(id)) continue;
      this.observed.add(id);
      if (
        this.isEventEnabled(request.kind, settings) &&
        this.host.isInScope(request.sessionID) &&
        !this.host.isFocused()
      ) {
        this.queued.add(id);
      }
    }

    const hasQueuedNotifications =
      this.queued.size > 0 || this.completions.size > 0 || this.stuckQueued.size > 0;
    if (!hasQueuedNotifications && this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (hasQueuedNotifications && this.timer === undefined) {
      // A fixed batching window avoids starvation during a continuous stream of asks.
      this.timer = setTimeout(
        () => {
          void this.loadSessionsAndDeliver();
        },
        Math.max(300, this.nextDeliveryAt - Date.now())
      );
    }
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.queued.clear();
    this.completions.clear();
    this.observed.clear();
    this.stuckSessions.clear();
    this.stuckQueued.clear();
    this.transport.dispose();
  }

  private queuedSessions() {
    const pending = this.host.getPending();
    return new Set([
      ...[...this.queued].flatMap((id) => pending.get(id)?.sessionID ?? []),
      ...this.completions.keys(),
      ...this.stuckQueued,
    ]);
  }

  private async loadSessionsAndDeliver(): Promise<void> {
    // The fired timer keeps this batch reserved, so events that arrive meanwhile join it.
    const timer = this.timer;
    const loaded = new Set<string>();
    while (!this.host.isFocused()) {
      const reads = this.missingDetails(loaded);
      if (!reads.length) break;
      await Promise.all(reads);
      if (this.timer !== timer) return;
    }
    const lookup = this.host.loadWindowFilter?.(this.queuedSessions());
    const include = lookup && (await lookup);
    if (this.timer === timer) this.deliver(include);
  }

  /** Starts each read once per batch, so a failed one cannot hold up delivery again. */
  private missingDetails(loaded: Set<string>): Promise<void>[] {
    const read = (key: string, load: () => Promise<void> | undefined) => {
      if (loaded.has(key)) return [];
      loaded.add(key);
      return load() ?? [];
    };
    // Requests from subagents are announced too, so only completions depend on the parent.
    const parents = [...this.completions.keys()].flatMap((id) =>
      read(`parent:${id}`, () => this.host.loadParent(id))
    );
    // Only system notifications display a title. Sounds alone need no title lookup.
    if (!this.host.getSettings().native) return parents;
    const titles = [...this.queuedSessions()].flatMap((id) =>
      read(`title:${id}`, () => this.host.loadTitle(id))
    );
    return [...parents, ...titles];
  }

  private deliver(include?: (sessionID: string) => boolean): void {
    this.timer = undefined;
    if (this.disposed) return;
    // Focus belongs to this VS Code window, not every window owned by the editor process.
    if (this.host.isFocused()) {
      this.queued.clear();
      this.completions.clear();
      this.stuckQueued.clear();
      return;
    }
    const pending = this.host.getPending();
    const settings = this.host.getSettings();
    const requests = [...this.queued].flatMap((id) => {
      const request = pending.get(id);
      return request &&
        this.isEventEnabled(request.kind, settings) &&
        this.host.isInScope(request.sessionID) &&
        !this.host.isFocused()
        ? [request]
        : [];
    });
    this.queued.clear();
    const completions = [...this.completions.values()].filter(
      (completion) =>
        this.isCurrentCompletion(completion) && this.isEventEnabled(completion.kind, settings)
    );
    this.completions.clear();
    const stuck = [...this.stuckQueued]
      .filter((sessionID) => this.isCurrentStuck(sessionID, settings))
      .map((sessionID) => ({ sessionID, kind: 'background-stuck' as const }));
    this.stuckQueued.clear();
    const events = [...requests, ...completions, ...stuck].filter(
      (event) => !include || include(event.sessionID)
    );
    const first = events[0];
    if (!first) return;
    this.nextDeliveryAt = Date.now() + 5_000;

    const sessionTitle = this.host
      .titleFor(first.sessionID)
      ?.replaceAll(/\p{Cc}/gu, ' ')
      .trim()
      .slice(0, 180);
    const labels = {
      permission: 'Permission approval needed',
      question: 'Your answer is needed',
      completed: 'Response ready',
      'plan-ready': 'Plan ready for review',
      'background-stuck': 'Background process may be stuck',
    };
    const descriptions = [
      ...new Set(
        events
          .filter((event) => event.sessionID === first.sessionID)
          .map((event) => labels[event.kind])
      ),
    ];
    const otherChats = new Set(
      events.filter((event) => event.sessionID !== first.sessionID).map((event) => event.sessionID)
    ).size;
    const message = `${descriptions.join('; ')}${otherChats ? `; Updates in ${otherChats} other ${otherChats === 1 ? 'chat' : 'chats'}` : ''}`;

    if (settings.native) {
      const projectName = this.host
        .projectNameFor(first.sessionID)
        ?.replaceAll(/\p{Cc}/gu, ' ')
        .trim()
        .slice(0, 180);
      void this.deliverChannel(
        'native',
        this.transport.show({
          projectName: `Project: ${projectName || 'Varro'}`,
          chatTitle: sessionTitle || 'Untitled chat',
          message,
          sessionID: first.sessionID,
        })
      );
    }
    if (events.some((event) => settings.sound[event.kind])) {
      void this.deliverChannel('sound', this.transport.playSound());
    }
  }

  private shouldNotify(sessionID: string): boolean {
    return this.host.isInScope(sessionID) && !this.host.isFocused();
  }

  private isEventEnabled(kind: NotificationKind, settings: AttentionNotificationSettings): boolean {
    return settings.native || settings.sound[kind];
  }

  private isCurrentStuck(sessionID: string, settings: AttentionNotificationSettings): boolean {
    return (
      this.stuckSessions.has(sessionID) &&
      this.isEventEnabled('background-stuck', settings) &&
      this.shouldNotify(sessionID)
    );
  }

  private isCurrentCompletion(completion: CompletedNotification): boolean {
    return (
      this.host.completionRevisionFor(completion.sessionID) === completion.revision &&
      this.shouldNotify(completion.sessionID)
    );
  }

  private async deliverChannel(
    channel: 'native' | 'sound' | 'dismiss',
    operation: Promise<void>
  ): Promise<void> {
    try {
      await operation;
    } catch (error: unknown) {
      if (!this.disposed) {
        this.host.reportError(channel, error instanceof Error ? error : new Error(String(error)));
      }
    }
  }
}
