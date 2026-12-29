import { SESSION_SUMMARY_LIMIT_COOLDOWN_MS } from '../shared/protocol';
import type { SessionDiffSummary } from '../shared/protocol';

/** Only confirmed size failures survive revision changes. Keep a compact result
 * when the whole summary is on hold, or just a deadline for an individual read. */
export class SessionSummaryCooldowns {
  private readonly entries = new Map<string, { until: number; summary?: SessionDiffSummary }>();

  get(key: string) {
    const entry = this.entries.get(key);
    if (!entry || entry.until > Date.now()) return entry;
    this.entries.delete(key);
    return undefined;
  }

  remember(key: string, summary?: SessionDiffSummary) {
    this.entries.delete(key);
    this.entries.set(key, { until: Date.now() + SESSION_SUMMARY_LIMIT_COOLDOWN_MS, summary });
    if (this.entries.size > 200) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
  }
}
