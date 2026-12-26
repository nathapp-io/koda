import type { JobRow } from '../journal/types';
import type { JobCheck, JobCheckOptions, JobVerdict } from './job-check';

/**
 * #406: a job-check call that ran out of time (`NAX_TIMEOUT`) says the host was busy, not that the machine cannot run
 * the job. Every other reason (`project untrusted`, `capability mismatch: ...`, an unparseable answer) is nax's verdict.
 */
export function isTransientJobCheckReason(reason: string): boolean {
  return /\bNAX_TIMEOUT\b/.test(reason);
}

export interface RetryTiming {
  /** Attempts after the first; 0 is the first alone. */
  readonly retries: number;
  /** The wait before the first retry; it doubles for each one after. */
  readonly backoffMs: number;
  readonly sleep: (ms: number) => Promise<void>;
}

export interface RetryingJobCheckDeps extends RetryTiming {
  readonly inner: JobCheck;
}

type Answer = { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly timedOut?: true };

const timedOut = (answer: Answer): boolean => !answer.ok && (answer.timedOut === true || isTransientJobCheckReason(answer.reason));

/** Asks again, with backoff, while the answer is only a timeout; a cancelled job is not asked again. */
export async function retryWhileTimedOut<T extends Answer>(ask: () => Promise<T>, timing: RetryTiming, options?: JobCheckOptions): Promise<T> {
  const { retries, backoffMs, sleep } = timing;
  let answer = await ask();
  for (let retry = 0; retry < retries; retry += 1) {
    if (!timedOut(answer) || options?.isCancelled?.() === true) return answer;
    await sleep(backoffMs * 2 ** retry);
    if (options?.isCancelled?.() === true) return answer;
    answer = await ask();
  }
  return answer;
}

/**
 * #406: asks the inner check again while it answers only with timeouts. The check runs inside the per-repo mutex
 * (D111), so the retries stay few and short. When every attempt times out, the last verdict is returned with its
 * reason as the inner check gave it.
 */
export class RetryingJobCheck implements JobCheck {
  constructor(private readonly deps: RetryingJobCheckDeps) {}

  check(job: JobRow, repoDir: string, options?: JobCheckOptions): Promise<JobVerdict> {
    return retryWhileTimedOut(() => this.deps.inner.check(job, repoDir, options), this.deps, options);
  }
}
