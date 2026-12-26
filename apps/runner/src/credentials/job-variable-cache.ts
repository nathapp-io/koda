// apps/runner/src/credentials/job-variable-cache.ts
import type { JobVariableError, JobVariableErrorReason, JobVariableGrant, JobVariableRequest } from '@nathapp/fleet-protocol';
import { SYNC_LIMITS } from '../sync/batch';
import { JOB_VARIABLE_LIMITS, jobVariableNameProblem } from './job-variable-names';

/** What one want is answered with. `variables` is secret: handed to the waiter, never logged or stored. */
export type JobVariablesAnswer =
  | { readonly ok: true; readonly variables: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly reason: string; readonly code?: JobVariableErrorReason };

/** The server accepts at most this many job variable requests per sync. */
export const MAX_JOB_VARIABLE_REQUESTS = SYNC_LIMITS.variableRequests;

const REASON_TEXT: Readonly<Record<JobVariableErrorReason, string>> = {
  store_unavailable: 'secret store unavailable',
  limit_exceeded: 'too many or too large',
  job_not_active: 'job not active',
  not_eligible: 'not eligible',
};

const failed = (text: string): JobVariablesAnswer => ({ ok: false, reason: `job variables: ${text}` });

/** An API refusal keeps its `code`; a reason this runner does not know is an invalid answer and has none. */
function refused(code: JobVariableErrorReason): JobVariablesAnswer {
  const text = REASON_TEXT[code];
  return text === undefined ? failed('invalid answer') : { ok: false, reason: `job variables: ${text}`, code };
}

interface Waiter {
  readonly answered: Promise<JobVariablesAnswer>;
  readonly settle: (answer: JobVariablesAnswer) => void;
  /** The callers that share this wait. */
  readonly holders: number;
  /** A sync has carried the request: only then may an answer settle it. */
  readonly carried: boolean;
}

interface Entry {
  readonly jobId: string;
  readonly leaseEpoch: number;
  readonly waiters: readonly Waiter[];
}

const keyOf = (jobId: string, leaseEpoch: number): string => JSON.stringify([jobId, leaseEpoch]);

function newWaiter(): Waiter {
  let settle: (answer: JobVariablesAnswer) => void = () => undefined;
  const answered = new Promise<JobVariablesAnswer>((resolve) => { settle = resolve; });
  return { answered, settle, holders: 1, carried: false };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** All or nothing: one bad variable refuses the whole grant, and none of it is passed on. */
function answerOf(variables: unknown): JobVariablesAnswer {
  const invalid = failed('invalid answer');
  if (!Array.isArray(variables) || variables.length > JOB_VARIABLE_LIMITS.perJob) return invalid;
  const seen = new Map<string, string>();
  let bytes = 0;
  for (const variable of variables as readonly unknown[]) {
    if (!isRecord(variable)) return invalid;
    const { name, value } = variable;
    if (typeof name !== 'string' || typeof value !== 'string') return invalid;
    if (jobVariableNameProblem(name) !== null || seen.has(name) || value.includes('\u0000')) return invalid;
    bytes += Buffer.byteLength(value, 'utf8');
    if (bytes > JOB_VARIABLE_LIMITS.totalBytes) return invalid;
    seen.set(name, value);
  }
  return { ok: true, variables: Object.fromEntries(seen) };
}

/**
 * The job variable requests waiting on the sync loop. Nothing is cached: each want asks the server again, and the
 * answer lives only in the promise the waiter holds.
 */
export class JobVariableCache {
  private entries: ReadonlyMap<string, Entry> = new Map();
  private listeners: ReadonlyArray<() => void> = [];

  /** Called when a request is queued, so the sync loop can end an idle poll and ask at once. */
  onNeed(listener: () => void): () => void {
    this.listeners = [...this.listeners, listener];
    return () => { this.listeners = this.listeners.filter((other) => other !== listener); };
  }

  /** Queue a request. Wants made before the next sync share it; one made after it gets an answer of its own. */
  want(jobId: string, leaseEpoch: number): Promise<JobVariablesAnswer> {
    const entry = this.entries.get(keyOf(jobId, leaseEpoch)) ?? { jobId, leaseEpoch, waiters: [] };
    const queued = entry.waiters.find((waiter) => !waiter.carried);
    if (queued) {
      this.store(entry, entry.waiters.map((waiter) => (waiter === queued ? { ...waiter, holders: waiter.holders + 1 } : waiter)));
      return queued.answered;
    }
    const waiter = newWaiter();
    this.store(entry, [...entry.waiters, waiter]);
    for (const listener of this.listeners) listener();
    return waiter.answered;
  }

  /** A caller stops waiting on `answered`; the request goes once nobody is left waiting for it. */
  withdraw(jobId: string, leaseEpoch: number, answered: Promise<JobVariablesAnswer>): void {
    const entry = this.entries.get(keyOf(jobId, leaseEpoch));
    if (!entry) return;
    this.store(entry, entry.waiters
      .map((waiter) => (waiter.answered === answered ? { ...waiter, holders: waiter.holders - 1 } : waiter))
      .filter((waiter) => waiter.holders > 0));
  }

  /**
   * The requests of the next sync, one per job: a grant names no lease epoch, so only the highest one asks. What goes
   * out is marked as carried; after a sync that failed it simply goes out again.
   */
  requests(): JobVariableRequest[] {
    const highest = new Map<string, Entry>();
    for (const entry of this.entries.values()) {
      const seen = highest.get(entry.jobId);
      if (!seen || entry.leaseEpoch > seen.leaseEpoch) highest.set(entry.jobId, entry);
    }
    const chosen = [...highest.values()].slice(0, MAX_JOB_VARIABLE_REQUESTS);
    for (const entry of chosen) this.store(entry, entry.waiters.map((waiter) => ({ ...waiter, carried: true })));
    return chosen.map(({ jobId, leaseEpoch }) => ({ jobId, leaseEpoch }));
  }

  /**
   * The server's answer to the sync that carried `requested`. It settles only waiters that sync carried. `keysPresent`
   * false means an API that hands out no variables; true with no entry for a job leaves its request for the next sync.
   */
  apply(
    requested: readonly JobVariableRequest[],
    grants: readonly JobVariableGrant[],
    errors: readonly JobVariableError[],
    unknownJobIds: readonly string[],
    keysPresent: boolean,
  ): void {
    for (const { jobId, leaseEpoch } of requested) {
      const entry = this.entries.get(keyOf(jobId, leaseEpoch));
      if (!entry) continue;
      const answer = this.answerFor(jobId, grants, errors, unknownJobIds, keysPresent);
      if (!answer) continue;
      for (const waiter of entry.waiters) if (waiter.carried) waiter.settle(answer);
      this.store(entry, entry.waiters.filter((waiter) => !waiter.carried));
    }
  }

  /** The job epoch ended: its waiters hear so and its request is forgotten. */
  drop(jobId: string, leaseEpoch: number): void {
    const entry = this.entries.get(keyOf(jobId, leaseEpoch));
    if (!entry) return;
    for (const waiter of entry.waiters) waiter.settle(failed('job ended'));
    this.store(entry, []);
  }

  private answerFor(
    jobId: string,
    grants: readonly JobVariableGrant[],
    errors: readonly JobVariableError[],
    unknownJobIds: readonly string[],
    keysPresent: boolean,
  ): JobVariablesAnswer | null {
    if (unknownJobIds.includes(jobId)) return failed('job unknown');
    const error = errors.find((candidate) => candidate.jobId === jobId);
    if (error) return refused(error.reason);
    const grant = grants.find((candidate) => candidate.jobId === jobId);
    if (grant) return answerOf(grant.variables);
    return keysPresent ? null : { ok: true, variables: {} };
  }

  private store(entry: Entry, waiters: readonly Waiter[]): void {
    const next = new Map(this.entries);
    const key = keyOf(entry.jobId, entry.leaseEpoch);
    if (waiters.length === 0) next.delete(key);
    else next.set(key, { ...entry, waiters });
    this.entries = next;
  }
}
