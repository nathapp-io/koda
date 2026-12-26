import { jobProfileName } from '../executor/job-profile';
import type { JobRow } from '../journal/types';
import { parseNaxJson, type NaxCli } from '../nax/nax-cli';
import type { JobCheckOptions } from './job-check';
import { retryWhileTimedOut, type RetryTiming } from './job-check-retry';
import { parseDenyRead } from './nax-json';

export const RULES_NOT_APPLIED = 'sandbox rules not applied';

/** What the resolved config of a job must hold before nax starts. */
export interface RequiredRules {
  /** Paths the sandbox denies to read, each of them. */
  readonly denyRead: readonly string[];
  /** The sandbox is on. */
  readonly sandbox: boolean;
}

export type RulesVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly timedOut?: true };

/** Asked once the job's profile is written: what does nax make of the whole chain in this clone? */
export interface JobRulesCheck {
  check(job: JobRow, repoDir: string, required: RequiredRules, options?: JobCheckOptions): Promise<RulesVerdict>;
}

const sandboxIsOn = (value: unknown): boolean => {
  const report = value as { config?: { execution?: { sandbox?: { enabled?: unknown } } } };
  return report.config?.execution?.sandbox?.enabled === true;
};

export class NaxJobRulesCheck implements JobRulesCheck {
  constructor(private readonly deps: { readonly nax: NaxCli; readonly timeoutMs?: number }) {}

  async check(job: JobRow, repoDir: string, required: RequiredRules): Promise<RulesVerdict> {
    const chain = [...job.assign.profiles, jobProfileName(job.jobId)].join(',');
    const json = parseNaxJson(await this.deps.nax.run(['config', '-d', repoDir, '--profile', chain, '--json'], { cwd: repoDir, timeoutMs: this.deps.timeoutMs }));
    if (!json.ok) return { ok: false, reason: RULES_NOT_APPLIED, ...(json.code === 'NAX_TIMEOUT' ? { timedOut: true as const } : {}) };
    const denyRead = parseDenyRead(json.value);
    const held = denyRead !== null && required.denyRead.every((path) => denyRead.includes(path));
    return held && (!required.sandbox || sandboxIsOn(json.value)) ? { ok: true } : { ok: false, reason: RULES_NOT_APPLIED };
  }
}

/** The job check's retry, for the same reason: a busy host answers late. */
export class RetryingJobRulesCheck implements JobRulesCheck {
  constructor(private readonly deps: RetryTiming & { readonly inner: JobRulesCheck }) {}

  check(job: JobRow, repoDir: string, required: RequiredRules, options?: JobCheckOptions): Promise<RulesVerdict> {
    return retryWhileTimedOut(() => this.deps.inner.check(job, repoDir, required, options), this.deps, options);
  }
}
