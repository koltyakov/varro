import type { ServerEvent, ServerStatus } from '../shared/protocol';
import { errorHub } from './error-hub';
import { logger } from './logger';
import type { OpenCodeServer } from './server';
import {
  ConnectionDeclinedError,
  OpenCodeDownError,
  START_CANCELLED_MESSAGE,
} from './server-crash';
import type { SessionStateManager } from './session-state-manager';
import type { SessionTrashManager } from './session-trash-manager';
import { getSessionIdsForEvent } from './sidebar-provider-utils';

export class SidebarProviderRuntime {
  private recycleBinMaintenanceInFlight = false;
  private lastRecycleBinCleanupAt = 0;
  private serverStartErrorMessage: string | null = null;

  constructor(
    private readonly server: Pick<OpenCodeServer, 'request' | 'start' | 'status' | 'isAttachOnly'>,
    private readonly sessionState: Pick<SessionStateManager, 'removeSessions'>,
    private readonly sessionTrash: Pick<
      SessionTrashManager,
      'cleanupExpired' | 'isHidden' | 'list'
    >,
    private readonly recycleBinCleanupIntervalMs: number,
    private readonly isChatVisible: () => boolean = () => false
  ) {}

  /** Pass `askAgain` only for an action the user just took, never for background requests. */
  async ensureServerStarted(options: { askAgain?: boolean } = {}) {
    if (this.server.status.state === 'running') {
      this.serverStartErrorMessage = null;
      return this.server.status.url;
    }

    if (this.server.status.state === 'starting') {
      return this.server.start(options);
    }

    try {
      const url = await this.server.start(options);
      this.serverStartErrorMessage = null;
      return url;
    } catch (err) {
      // The chat view already shows this state. Implicit starts must not repeat it as an error.
      if (err instanceof OpenCodeDownError) throw err;
      const rawMessage = err instanceof Error ? err.message : String(err);
      if (rawMessage === START_CANCELLED_MESSAGE) throw err;
      const message = `Failed to start OpenCode server: ${rawMessage}`;
      const missingCli = /OpenCode CLI not found/i.test(rawMessage);
      // The visible chat already provides host-specific setup or path recovery.
      if (missingCli && this.isChatVisible()) {
        logger.error(message);
        throw err;
      }
      if (this.serverStartErrorMessage !== message) {
        this.serverStartErrorMessage = message;
        if (missingCli) {
          errorHub.reportCliMissing(rawMessage);
        } else {
          errorHub.report({ code: 'server-start', message });
        }
      } else if (!(err instanceof ConnectionDeclinedError)) {
        // Every request in the background repeats a refusal, which was reported once.
        logger.error(message);
      }
      throw err;
    }
  }

  /** Returns whether any expired chat was deleted. */
  async cleanupExpiredRecycleBin(status: ServerStatus): Promise<boolean> {
    if (this.server.isAttachOnly) return false;
    if (this.recycleBinMaintenanceInFlight || status.state !== 'running') return false;
    const now = Date.now();
    if (now - this.lastRecycleBinCleanupAt < this.recycleBinCleanupIntervalMs) return false;
    this.recycleBinMaintenanceInFlight = true;
    this.lastRecycleBinCleanupAt = now;
    try {
      const removed = await this.sessionTrash.cleanupExpired(async (session) => {
        const path = session.directory
          ? `/session/${encodeURIComponent(session.id)}?directory=${encodeURIComponent(session.directory)}`
          : `/session/${encodeURIComponent(session.id)}`;
        const deleted = await this.server.request('DELETE', path);
        if (deleted === true) return;
        try {
          await this.server.request('GET', path);
        } catch (error) {
          if (error instanceof Error && /\b404\b/.test(error.message)) return;
          throw error;
        }
        throw new Error(`OpenCode did not confirm session deletion: ${session.id}`);
      });
      if (removed.length > 0) {
        this.sessionState.removeSessions(
          removed.flatMap((entry) => entry.sessions.map((session) => session.id))
        );
      }
      return removed.length > 0;
    } finally {
      this.recycleBinMaintenanceInFlight = false;
    }
  }

  shouldSuppressServerEvent(event: ServerEvent) {
    return getSessionIdsForEvent(event).some((sessionID) => this.sessionTrash.isHidden(sessionID));
  }
}
