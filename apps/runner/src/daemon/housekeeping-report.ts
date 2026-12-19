import type { RemovedWorktree, RunnerDiskUsage, RunnerHousekeepingReport } from '@nathapp/fleet-protocol';

/** The server's `SYNC_LIMITS.removedWorktrees`: one sync request carries at most this many pending removals. */
export const HOUSEKEEPING_MAX_REMOVALS = 256;

interface SentReport {
  readonly removals: readonly RemovedWorktree[];
  readonly diskUsage: RunnerDiskUsage | undefined;
}

/**
 * US-008: the one pending `housekeeping` report the daemon sends inside its sync requests. It holds the thread
 * worktree removals recorded since the last delivered report and the latest disk measurement; `next()` yields the
 * part one request carries and `settle(status)` applies that request's answer.
 *
 * A delivered removal is dropped when its request answers 2xx, and a refused one when it answers 400 or 413 (an API
 * that refuses the report would refuse it again). No answer or a 5xx leaves everything pending for the next sync.
 * Only the entries the sent request carried are settled, so a removal or measurement recorded while the request was
 * in flight stays pending.
 */
export class HousekeepingReport {
  private readonly removals: RemovedWorktree[] = [];
  private diskUsage: RunnerDiskUsage | undefined;
  private diskDelivered = false;
  private sent: SentReport | null = null;

  /** Records one removal for the next report. */
  record(removal: RemovedWorktree): void {
    this.removals.push(removal);
  }

  /** Records the removals one prune pass produced. */
  recordAll(removals: readonly RemovedWorktree[]): void {
    this.removals.push(...removals);
  }

  /** Records the daemon's latest disk measurement; it is sent until one delivery includes it. */
  setDiskUsage(usage: RunnerDiskUsage): void {
    this.diskUsage = usage;
    this.diskDelivered = false;
  }

  /**
   * The part to attach to the next sync request: at most 256 pending removals from the front, plus the latest
   * measurement when it was not delivered yet. Undefined when there is nothing to report.
   */
  next(): RunnerHousekeepingReport | undefined {
    const removals = this.removals.slice(0, HOUSEKEEPING_MAX_REMOVALS);
    const diskUsage = this.diskDelivered ? undefined : this.diskUsage;
    if (removals.length === 0 && diskUsage === undefined) {
      this.sent = null;
      return undefined;
    }
    this.sent = { removals, diskUsage };
    return { removedWorktrees: [...removals], ...(diskUsage === undefined ? {} : { diskUsage }) };
  }

  /**
   * Applies the answer to the request `next()` built. 2xx drops the delivered removals and marks the sent
   * measurement delivered; 400 and 413 drop the refused removals and measurement; no answer (null/undefined) or any other status
   * keeps the whole report pending.
   */
  settle(status: number | null | undefined): void {
    const sent = this.sent;
    this.sent = null;
    if (sent === null) return;
    if (status === null || status === undefined) return;
    if (status >= 200 && status < 300) {
      this.dropSent(sent.removals);
      if (sent.diskUsage !== undefined && this.diskUsage === sent.diskUsage) this.diskDelivered = true;
      return;
    }
    if (status === 400 || status === 413) {
      this.dropSent(sent.removals);
      // #702 R-L2: a refused measurement is dropped like the removals, or every later sync would carry it again.
      if (sent.diskUsage !== undefined && this.diskUsage === sent.diskUsage) this.diskDelivered = true;
    }
  }

  /** Drops the sent removals (a prefix of the pending list), leaving anything recorded meanwhile pending. */
  private dropSent(sent: readonly RemovedWorktree[]): void {
    this.removals.splice(0, Math.min(sent.length, this.removals.length));
  }
}
