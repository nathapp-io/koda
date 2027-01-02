import type { JobLeftovers } from '@nathapp/fleet-protocol';
import { errorMessage } from '../errors';
import type { MarkedProcess } from '../executor/job-processes';
import type { Journal } from '../journal/journal';
import type { Logger } from '../logger';
import { assertSegment } from '../paths/safe-segment';
import { systemSleep, type Sleep } from '../time';
import { LEFTOVER_STOP_GRACE_MS, LEFTOVER_STOP_KILL_WAIT_MS, LEFTOVER_STOP_POLL_MS } from './tuning';

export { LEFTOVER_STOP_GRACE_MS, LEFTOVER_STOP_POLL_MS } from './tuning';

/** The server's `SYNC_LIMITS.leftovers`: one report carries at most this many finished jobs. */
export const LEFTOVER_JOBS_MAX = 100;
/** The server's `parseSyncRequest`: an entry names at most this many program names. */
const LEFTOVER_PROGRAMS_MAX = 5;
/** The server's `parseSyncRequest`: a job id of more than this many characters is refused. */
const LEFTOVER_JOB_ID_MAX = 64;

/** How the stop pass of US-006 signals a process; the runner's default is `process.kill`. */
export type SignalProcess = (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void;

export interface LeftoverWatchDeps {
  /** The marked processes of this runner's user on this workspace root (`listMarkedProcesses`). */
  readonly list: () => Promise<readonly MarkedProcess[]>;
  /** The journal's rows of a job, to tell a finished job from one that is still running. */
  readonly journal: Pick<Journal, 'jobsById'>;
  /** Jobs whose marker this runner inherited from its own environment: nothing of theirs counts. */
  readonly inheritedJobIds: ReadonlySet<string>;
  readonly log: Logger;
  /** Used by the stop pass (US-006). */
  readonly signal?: SignalProcess;
  /** Used by the stop pass (US-006); a pause ends at once when `close()` aborts it. */
  readonly sleep?: Sleep;
  /** Used by the stop pass (US-006). */
  readonly nowMs?: () => number;
}

interface PendingReport {
  readonly seq: number;
  readonly entries: JobLeftovers[];
}

interface Found {
  processes: number;
  readonly programs: Set<string>;
}

const byText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/**
 * operator-leftovers US-004: finds what finished jobs of this runner left running on the host and holds the newest
 * report for the sync request. A look lists the marked processes and then reads the journal; a job is finished when
 * the journal has no row of it without a `doneAt`, and a job whose rows were pruned is finished too.
 *
 * Two looks never run at once: a call during a running one makes exactly one more look follow it. `next()` yields the
 * newest report until a request that carried it is answered with 2xx, 400 or 413; `settle(status)` applies that
 * answer, never dropping a report newer than the one the request carried. A rejected listing reports nothing, keeps
 * the stored report, and logs one warning until a listing works again.
 *
 * Stops share the same worker: valid ids are deduplicated while queued, each pass re-checks ownership after every
 * listing, and TERM escalates to KILL within a seven-second polling window. Every pass is followed by a fresh look.
 */
export class LeftoverWatch {
  private pending: PendingReport | undefined;
  private sentSeq: number | null = null;
  private seq = 0;
  private running: Promise<void> | null = null;
  private again = false;
  /** Removed before starting a pass: the active id may be queued once more while that pass runs. */
  private readonly stops = new Set<string>();
  private closed = false;
  private listingFailed = false;
  /** Aborted by `close()`, so a pause of the stop pass (US-006) ends at once. */
  private readonly pauses = new AbortController();

  constructor(private readonly deps: LeftoverWatchDeps) {}

  /** Starts a look, or marks one more look to follow the running one. Starts nothing after `close()`. */
  look(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.again = true;
    return this.startWork();
  }

  /** Queues one background stop per valid id; duplicates arriving during a pass wait once after it. */
  stop(jobIds: readonly string[]): void {
    if (this.closed) return;
    for (const jobId of jobIds) {
      try {
        this.stops.add(assertSegment('job id', jobId));
      } catch {
        // Invalid server data is dropped before it can trigger even a listing.
      }
    }
    if (this.stops.size > 0) void this.startWork();
  }

  private startWork(): Promise<void> {
    this.running ??= this.runWork();
    return this.running;
  }

  /** The report the next sync request carries: the newest look's entries, undefined when there is no new report. */
  next(): JobLeftovers[] | undefined {
    const pending = this.pending;
    if (pending === undefined) {
      this.sentSeq = null;
      return undefined;
    }
    this.sentSeq = pending.seq;
    return pending.entries.map((entry) => ({ jobId: entry.jobId, processes: entry.processes, programs: [...entry.programs] }));
  }

  /**
   * Applies the answer to the request `next()` built: 2xx, 400 and 413 deliver (or refuse) the report the request
   * carried, and no answer or any other status leaves everything pending. A report newer than the one carried stays.
   */
  settle(status: number | null): void {
    const sent = this.sentSeq;
    this.sentSeq = null;
    if (sent === null || status === null) return;
    if (!((status >= 200 && status < 300) || status === 400 || status === 413)) return;
    if (this.pending !== undefined && this.pending.seq === sent) this.pending = undefined;
  }

  /**
   * Starts nothing new and resolves when a running look or stop has ended. From the call on nothing is signalled and
   * the journal is not read: a look that waits for its listing ends at that step and a pause ends at once.
   */
  async close(): Promise<void> {
    this.closed = true;
    this.again = false;
    this.stops.clear();
    this.pauses.abort();
    const running = this.running;
    if (running !== null) await running.catch(() => undefined);
  }

  /**
   * Resolves when the work this watch accepted so far has ended: no look or stop pass is running. Used before a
   * restart, so a stop the same answer of the API accepted is not dropped by the shutdown that closes the watch.
   */
  async idle(): Promise<void> {
    while (this.running !== null) await this.running;
  }

  /** Looks and stops share one worker so an older in-flight look cannot overwrite a stop's new report. */
  private async runWork(): Promise<void> {
    try {
      while (!this.closed && (this.again || this.stops.size > 0)) {
        const jobId = this.stops.values().next().value;
        if (jobId !== undefined) {
          this.stops.delete(jobId);
          await this.stopOnce(jobId);
          if (this.closed) break;
        }
        // Every pass is followed immediately by a look, also satisfying a queued periodic look.
        this.again = false;
        await this.lookOnce();
      }
    } catch (error) {
      // Review B7: the daemon starts and stopping work with `void`, so nothing of this worker may escape as an
      // unhandled rejection. A look and a pass each handle their own failures; this is the last guard.
      if (!this.closed) this.deps.log.warn('leftover watch: work failed', { reason: errorMessage(error) });
    } finally {
      this.running = null;
    }
  }

  private isFinished(jobId: string): boolean {
    return !this.closed && this.deps.journal.jobsById(jobId).every((row) => row.doneAt !== null);
  }

  private async stopOnce(jobId: string): Promise<void> {
    // Not the wall clock: a clock that is set during the pass would skip the SIGKILL or put it off.
    const { nowMs = () => performance.now(), sleep = systemSleep, signal = (pid, name) => { process.kill(pid, name); } } = this.deps;
    const termSent = new Set<number>();
    const killSent = new Set<number>();
    const found = new Set<number>();
    const programs = new Set<string>();
    let started: number | undefined;
    let killStarted: number | undefined;
    let empty = 0;
    try {
      while (!this.closed) {
        // Ownership is checked only AFTER this await. A retry can have been assigned during the listing.
        let listed: readonly MarkedProcess[];
        try {
          listed = await this.deps.list();
        } catch (error) {
          if (!this.closed) {
            // This pass owns the outage warning; its immediate re-look must not warn a second time.
            this.listingFailed = true;
            this.deps.log.warn('leftover watch: stop process listing failed', { jobId, reason: errorMessage(error) });
          }
          return;
        }
        if (this.closed) return;
        this.listingFailed = false;
        if (!this.isFinished(jobId)) {
          this.deps.log.warn('leftover watch: stop job is not finished', { jobId });
          return;
        }
        const marked = listed.filter((entry) => entry.jobIds.includes(jobId));
        empty = marked.length === 0 ? empty + 1 : 0;
        if (empty === 2) return;
        started ??= nowMs();
        const elapsed = nowMs() - started;
        // Counted from the first SIGKILL round, so a host that slept through the grace still sends one.
        if (killStarted !== undefined && nowMs() - killStarted >= LEFTOVER_STOP_KILL_WAIT_MS) {
          this.deps.log.warn('leftover watch: stop processes still running', { jobId });
          return;
        }
        const name = elapsed >= LEFTOVER_STOP_GRACE_MS ? 'SIGKILL' : 'SIGTERM';
        if (name === 'SIGKILL') killStarted ??= nowMs();
        const sent = name === 'SIGTERM' ? termSent : killSent;
        for (const entry of marked) {
          if (this.closed) return;
          if (sent.has(entry.pid)) continue;
          if (entry.jobIds.some((id) => this.deps.inheritedJobIds.has(id))) continue;
          // Re-check each target's full ownership immediately before its individual (positive-pid) signal.
          // Nothing is awaited here: assignment persists its row before it spawns the retry with the same marker.
          if (!entry.jobIds.every((id) => this.isFinished(id))) continue;
          if (this.closed) return;
          sent.add(entry.pid);
          found.add(entry.pid);
          if (entry.program !== '') programs.add(entry.program);
          try {
            signal(entry.pid, name);
          } catch {
            // Gone already or not ours to signal; the next listing, not this error, decides.
          }
        }
        if (this.closed) return;
        await sleep(LEFTOVER_STOP_POLL_MS, this.pauses.signal);
      }
    } catch (error) {
      if (!this.closed) this.deps.log.warn('leftover watch: stop check failed', { jobId, reason: errorMessage(error) });
    } finally {
      this.deps.log.info('leftover watch: stop pass', { jobId, processes: found.size, programs: [...programs].sort(byText) });
    }
  }

  private async lookOnce(): Promise<void> {
    if (this.closed) return;
    let listed: readonly MarkedProcess[];
    try {
      listed = await this.deps.list();
    } catch (error) {
      if (this.closed) return;
      this.warnListingFailed(error);
      return;
    }
    // A closed watch reads no journal and reports nothing: the caller may close the journal right after close().
    if (this.closed) return;
    this.listingFailed = false;
    let entries: JobLeftovers[];
    try {
      entries = this.report(listed);
    } catch (error) {
      // Review B7: building the report reads the journal, and a journal read can fail. The report that was there
      // stays pending, one warning is logged, and the next look starts over — the failure never leaves the watch.
      if (!this.closed) this.deps.log.warn('leftover watch: report failed', { reason: errorMessage(error) });
      return;
    }
    this.seq += 1;
    this.pending = { seq: this.seq, entries };
  }

  /** One warm line per outage of the listing, logged again only after a listing worked. */
  private warnListingFailed(error: unknown): void {
    if (this.listingFailed) return;
    this.listingFailed = true;
    this.deps.log.warn('leftover watch: process listing failed', { reason: errorMessage(error) });
  }

  /**
   * Builds the report of one listing: one entry per finished job with a process that counts, in the order of the job
   * ids as text, the first `LEFTOVER_JOBS_MAX` kept. What the API would refuse is left out.
   */
  private report(listed: readonly MarkedProcess[]): JobLeftovers[] {
    const finished = new Map<string, boolean>();
    const isFinished = (jobId: string): boolean => {
      let known = finished.get(jobId);
      if (known === undefined) {
        known = this.deps.journal.jobsById(jobId).every((row) => row.doneAt !== null);
        finished.set(jobId, known);
      }
      return known;
    };

    const found = new Map<string, Found>();
    for (const process of listed) {
      const jobIds = [...new Set(process.jobIds)];
      if (jobIds.length === 0) continue;
      // A process with the marker of an inherited job does not count, whatever else it carries.
      if (jobIds.some((jobId) => this.deps.inheritedJobIds.has(jobId))) continue;
      // It counts only when every job in its jobIds is finished, and then for each of them.
      if (!jobIds.every(isFinished)) continue;
      for (const jobId of jobIds) {
        if (jobId.length === 0 || jobId.length > LEFTOVER_JOB_ID_MAX) continue;
        let entry = found.get(jobId);
        if (entry === undefined) {
          entry = { processes: 0, programs: new Set<string>() };
          found.set(jobId, entry);
        }
        entry.processes += 1;
        if (process.program !== '') entry.programs.add(process.program);
      }
    }

    return [...found.entries()]
      .sort(([left], [right]) => byText(left, right))
      .slice(0, LEFTOVER_JOBS_MAX)
      .map(([jobId, entry]) => ({
        jobId,
        processes: entry.processes,
        programs: [...entry.programs].sort(byText).slice(0, LEFTOVER_PROGRAMS_MAX),
      }));
  }
}
