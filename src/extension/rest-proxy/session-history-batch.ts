import { asRecord, isString } from '../../shared/type-utils';
import { OpenCodeResponseTooLargeError } from '../opencode-response-error';
import type { OpenCodeRequestOptions } from '../open-code-transport';
import type { OpenCodeServer } from '../server';
import { raceAgainstAbort } from '../workspace-session-status-coordinator';

const PAGE_BYTES = 4 * 1024 * 1024;

/** Includes project metadata and any fallback from local directory discovery. */
export class HistoryBudget {
  readonly deadline = AbortSignal.timeout(5_000);
  bytes = 16 * 1024 * 1024;
  pages = 0;
}

/** Cursors are opaque, include their original filters and never leave the host. */
export type HistoryStream = {
  directory?: string;
  exactDirectory?: boolean;
  projectID?: string;
  cursor?: string;
  done?: boolean;
  pageSize?: number;
  recent?: string[];
};

export class SessionHistoryBatch {
  readonly signal: AbortSignal;

  constructor(
    private readonly server: Pick<OpenCodeServer, 'request'>,
    private readonly caller: AbortSignal,
    private readonly maxPages: 4 | 10,
    readonly budget: HistoryBudget
  ) {
    this.signal = AbortSignal.any([caller, budget.deadline]);
  }

  /** Returning undefined pauses at the last fully processed page, including on timeout. */
  async read(
    stream: HistoryStream,
    filter?: OpenCodeRequestOptions['sessionDirectoryFilter']
  ): Promise<unknown[] | undefined> {
    this.caller.throwIfAborted();
    if (
      stream.done ||
      this.budget.pages >= this.maxPages ||
      this.budget.deadline.aborted ||
      this.budget.bytes <= 0
    )
      return;
    const size = stream.pageSize ?? 250;
    const query = new URLSearchParams({ roots: 'true', archived: 'true', limit: String(size) });
    if (stream.cursor) query.set('cursor', stream.cursor);
    const endpoint = stream.directory ? '/session' : '/experimental/session';
    const maxResponseBytes = Math.min(this.budget.bytes, PAGE_BYTES);
    this.budget.pages++;
    let response: unknown;
    try {
      response = await raceAgainstAbort(
        this.server.request('GET', `${endpoint}?${query}`, undefined, {
          signal: this.signal,
          directory: stream.directory,
          exactDirectory: stream.exactDirectory,
          unscoped: !stream.directory,
          sessionProjectID: stream.projectID,
          sessionDirectoriesOnly: !filter,
          sessionDirectoryFilter: filter,
          captureNextCursor: true,
          maxResponseBytes,
          responseBudget: this.budget,
        }),
        this.signal
      );
    } catch (error) {
      this.caller.throwIfAborted();
      if (this.budget.deadline.aborted) return;
      if (error instanceof OpenCodeResponseTooLargeError) {
        // A fresh budget can fit this page. Otherwise retry the same cursor with fewer rows.
        if (maxResponseBytes < PAGE_BYTES) return;
        if (size > 1) {
          stream.pageSize = Math.floor(size / 2);
          return this.read(stream, filter);
        }
      }
      throw error;
    }
    this.caller.throwIfAborted();
    const page = asRecord(response);
    const rows = Array.isArray(response) ? response : page?.data;
    if (!Array.isArray(rows) || rows.length > size)
      throw new Error('Malformed scope session inventory');
    const next = page?.nextCursor;
    if (next === undefined || next === null) {
      stream.done = true;
    } else {
      if (!isString(next) || !next || stream.recent?.includes(next))
        throw new Error('Invalid scope inventory cursor');
      stream.cursor = next;
      stream.recent = [...(stream.recent ?? []).slice(-19), next];
    }
    return rows;
  }
}
