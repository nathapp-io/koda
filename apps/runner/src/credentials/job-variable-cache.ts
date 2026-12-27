// apps/runner/src/credentials/job-variable-cache.ts
import type { JobVariableError, JobVariableErrorReason, JobVariableGrant, JobVariableRequest, MaskedVariable } from '@nathapp/fleet-protocol';
import { SYNC_LIMITS } from '../sync/batch';
import { AnswerQueue } from './answer-queue';
import { JOB_VARIABLE_LIMITS, jobVariableNameProblem } from './job-variable-names';

/** What one want is answered with. `variables` is secret: handed to the waiter, never logged or stored. */
export type JobVariablesAnswer =
  | { readonly ok: true; readonly variables: Readonly<Record<string, string>>; readonly masked?: readonly MaskedVariable[] }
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

type Entry = JobVariableRequest;

/** A want for masked names waits apart: a request sent without `masked` must never answer it. */
const keyOf = ({ jobId, leaseEpoch, masked }: Entry): string => JSON.stringify([jobId, leaseEpoch, masked === true]);

const entryOf = (jobId: string, leaseEpoch: number, masked: boolean): Entry =>
  ({ jobId, leaseEpoch, ...(masked ? { masked: true as const } : {}) });

const MAX_MASK_HOSTS = 10;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

const isHostList = (hosts: unknown): hosts is readonly string[] =>
  Array.isArray(hosts) && hosts.length >= 1 && hosts.length <= MAX_MASK_HOSTS && hosts.every((host) => typeof host === 'string' && host !== '');

/** The masked names of a grant; null when one is malformed, taken already, or there are too many names. */
function maskedOf(masked: unknown, taken: ReadonlySet<string>): readonly MaskedVariable[] | null {
  if (masked === undefined) return [];
  if (!Array.isArray(masked) || taken.size + masked.length > JOB_VARIABLE_LIMITS.perJob) return null;
  const seen = new Map<string, MaskedVariable>();
  for (const entry of masked as readonly unknown[]) {
    if (!isRecord(entry)) return null;
    const { name, hosts } = entry;
    if (typeof name !== 'string' || !isHostList(hosts)) return null;
    if (jobVariableNameProblem(name) !== null || taken.has(name) || seen.has(name)) return null;
    seen.set(name, { name, hosts: [...hosts] });
  }
  return [...seen.values()];
}

/** All or nothing: one bad variable or masked name refuses the whole grant, and none of it is passed on. */
function answerOf(variables: unknown, masked: unknown): JobVariablesAnswer {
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
  const names = maskedOf(masked, new Set(seen.keys()));
  if (names === null) return invalid;
  return { ok: true, variables: Object.fromEntries(seen), ...(names.length === 0 ? {} : { masked: names }) };
}

/**
 * The job variable requests waiting on the sync loop. Nothing is cached: each want asks the server again, and the
 * answer lives only in the promise the waiter holds.
 */
export class JobVariableCache {
  private readonly queue = new AnswerQueue<Entry, JobVariablesAnswer>(keyOf);

  /** Called when a request is queued, so the sync loop can end an idle poll and ask at once. */
  onNeed(listener: () => void): () => void {
    return this.queue.onNeed(listener);
  }

  /** Queue a request. Wants made before the next sync share it; one made after it gets an answer of its own. */
  want(jobId: string, leaseEpoch: number, masked = false): Promise<JobVariablesAnswer> {
    return this.queue.want(entryOf(jobId, leaseEpoch, masked));
  }

  /** A caller stops waiting on `answered`; the request goes once nobody is left waiting for it. */
  withdraw(jobId: string, leaseEpoch: number, answered: Promise<JobVariablesAnswer>, masked = false): void {
    this.queue.withdraw(entryOf(jobId, leaseEpoch, masked), answered);
  }

  /**
   * The requests of the next sync, one per job: a grant names no lease epoch, so only the highest one asks, and of
   * two wants of that epoch the masked one goes first. What goes out is marked as carried; after a sync that failed it
   * simply goes out again.
   */
  requests(): JobVariableRequest[] {
    const highest = new Map<string, Entry>();
    for (const entry of this.queue.entries()) {
      const seen = highest.get(entry.jobId);
      const newer = !seen || entry.leaseEpoch > seen.leaseEpoch;
      if (newer || (entry.leaseEpoch === seen.leaseEpoch && entry.masked === true)) highest.set(entry.jobId, entry);
    }
    const chosen = [...highest.values()].slice(0, MAX_JOB_VARIABLE_REQUESTS);
    this.queue.carry(chosen);
    return chosen.map((entry) => ({ ...entry }));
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
    for (const request of requested) {
      const answer = this.answerFor(request, grants, errors, unknownJobIds, keysPresent);
      if (answer) this.queue.settle(request, answer);
    }
  }

  /** The job epoch ended: its waiters hear so and its request is forgotten. */
  drop(jobId: string, leaseEpoch: number): void {
    for (const masked of [false, true]) this.queue.drop(entryOf(jobId, leaseEpoch, masked), failed('job ended'));
  }

  private answerFor(
    { jobId, masked }: Entry,
    grants: readonly JobVariableGrant[],
    errors: readonly JobVariableError[],
    unknownJobIds: readonly string[],
    keysPresent: boolean,
  ): JobVariablesAnswer | null {
    if (unknownJobIds.includes(jobId)) return failed('job unknown');
    const error = errors.find((candidate) => candidate.jobId === jobId);
    if (error) return refused(error.reason);
    const grant = grants.find((candidate) => candidate.jobId === jobId);
    if (grant) return answerOf(grant.variables, masked === true ? grant.masked : undefined);
    return keysPresent ? null : { ok: true, variables: {} };
  }
}
