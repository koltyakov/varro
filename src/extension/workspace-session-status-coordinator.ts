/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- Shared OpenCode responses remain opaque until each RestProxy validates and projects its endpoint-specific payload. */
import { stat } from 'node:fs/promises';
import { normalizeWorkspaceIdentity } from '../shared/workspace-path';
import { nextReadOrder } from './read-order';

type WorkspaceStatusCatalog = {
  loadedAt: number;
  /** The server's session list revision before the read, when it reports one. */
  revision?: number;
  /** Taken before the read, so cached rows never look newer than their request. */
  readOrder: number;
  sessions: unknown[];
};

const STATUS_CATALOG_MAX_AGE_MS = 5_000;
/** A long history takes megabytes to list, so a list that no event changed is kept longer. */
export const UNCHANGED_CATALOG_MAX_AGE_MS = 60_000;
/** An older status read may be stuck, so a new caller sends its own. */
const STATUS_JOIN_MAX_AGE_MS = 1_000;
/** Bounds how long a folder that this host cannot check itself stays skipped. */
const MISSING_DIRECTORY_RETRY_MS = 60_000;

export class WorkspaceSessionStatusCoordinator {
  private readonly statusRequests = new Map<
    string,
    { startedAt: number; promise: Promise<unknown> }
  >();
  private readonly catalogRequests = new Map<
    string,
    { startedAt: number; promise: Promise<WorkspaceStatusCatalog> }
  >();
  private readonly catalogs = new Map<string, WorkspaceStatusCatalog>();
  /** Session directories OpenCode reported as removed, by when to ask about them again. */
  private readonly missingDirectories = new Map<string, number>();

  requestStatus(
    workspaceIdentity: string,
    load: () => Promise<unknown>,
    signal?: AbortSignal
  ): Promise<unknown> {
    let request = this.statusRequests.get(workspaceIdentity);
    if (!request || Date.now() - request.startedAt >= STATUS_JOIN_MAX_AGE_MS) {
      const currentRequest = { startedAt: Date.now(), promise: Promise.resolve().then(load) };
      request = currentRequest;
      this.statusRequests.set(workspaceIdentity, currentRequest);
      const forget = () =>
        this.deleteCurrent(this.statusRequests, workspaceIdentity, currentRequest);
      void currentRequest.promise.then(forget, forget);
    }
    return raceAgainstAbort(request.promise, signal);
  }

  requestCatalog(
    workspaceIdentity: string,
    load: () => Promise<unknown>,
    options?: { force?: boolean; signal?: AbortSignal; revision?: number }
  ): Promise<WorkspaceStatusCatalog> {
    let request = this.catalogRequests.get(workspaceIdentity);
    // Joining a read older than a cached catalog may be would wait on one that is probably stuck.
    if (request && Date.now() - request.startedAt >= STATUS_CATALOG_MAX_AGE_MS) request = undefined;
    if (!request && !options?.force) {
      const cached = this.catalogs.get(workspaceIdentity);
      const maxAge =
        options?.revision !== undefined && options.revision === cached?.revision
          ? UNCHANGED_CATALOG_MAX_AGE_MS
          : STATUS_CATALOG_MAX_AGE_MS;
      if (cached && Date.now() - cached.loadedAt < maxAge) {
        return raceAgainstAbort(Promise.resolve(cached), options?.signal);
      }
    }

    if (!request) {
      const readOrder = nextReadOrder();
      const promise = Promise.resolve()
        .then(load)
        .then((value) => {
          if (!Array.isArray(value)) throw new Error('Malformed session list response');
          const catalog: WorkspaceStatusCatalog = {
            loadedAt: Date.now(),
            readOrder,
            sessions: value,
          };
          if (options?.revision !== undefined) catalog.revision = options.revision;
          // Invalidated reads may finish for existing callers, but must not restore the cache.
          if (this.catalogRequests.get(workspaceIdentity) === currentRequest) {
            this.catalogs.set(workspaceIdentity, catalog);
          }
          return catalog;
        });
      const currentRequest = { startedAt: Date.now(), promise };
      request = currentRequest;
      this.catalogRequests.set(workspaceIdentity, currentRequest);
      const forget = () =>
        this.deleteCurrent(this.catalogRequests, workspaceIdentity, currentRequest);
      void promise.then(forget, forget);
    }
    return raceAgainstAbort(request.promise, options?.signal);
  }

  clearCatalogsOutside(workspaceIdentities: ReadonlySet<string>) {
    for (const identity of this.catalogs.keys()) {
      if (!workspaceIdentities.has(identity)) this.catalogs.delete(identity);
    }
    for (const identity of this.catalogRequests.keys()) {
      if (!workspaceIdentities.has(identity)) this.catalogRequests.delete(identity);
    }
  }

  clearCatalogs() {
    this.catalogs.clear();
    this.catalogRequests.clear();
  }

  /** Stops every poll of every view from asking OpenCode about a removed session directory. */
  markDirectoryMissing(directory: string) {
    const now = Date.now();
    for (const [identity, retryAt] of this.missingDirectories) {
      if (now >= retryAt) this.missingDirectories.delete(identity);
    }
    this.missingDirectories.set(
      normalizeWorkspaceIdentity(directory) ?? directory,
      now + MISSING_DIRECTORY_RETRY_MS
    );
  }

  /**
   * A server Varro did not start may run on another disk, where a folder with the same path here
   * proves nothing, so only the retry time ends the skip for it.
   */
  async isDirectoryMissing(directory: string, sharesDisk: boolean): Promise<boolean> {
    const identity = normalizeWorkspaceIdentity(directory) ?? directory;
    const retryAt = this.missingDirectories.get(identity);
    if (retryAt === undefined) return false;
    if (Date.now() < retryAt) {
      // A worktree recreated at the same path must report its sessions right away.
      const exists =
        sharesDisk &&
        (await stat(directory).then(
          (entry) => entry.isDirectory(),
          () => false
        ));
      if (!exists) return true;
    }
    this.missingDirectories.delete(identity);
    return false;
  }

  private deleteCurrent<T>(requests: Map<string, T>, key: string, request: T) {
    if (requests.get(key) === request) requests.delete(key);
  }
}

export function raceAgainstAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error('API call aborted'));
    signal.addEventListener('abort', abort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      }
    );
  });
}
