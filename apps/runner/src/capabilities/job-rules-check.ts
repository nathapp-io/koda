import { jobProfileName } from '../executor/job-profile';
import type { JobRow } from '../journal/types';
import { parseNaxJson, type NaxCli } from '../nax/nax-cli';
import type { JobCheckOptions } from './job-check';
import { retryWhileTimedOut, type RetryTiming } from './job-check-retry';
import { parseAllowWrite, parseDenyRead, parseSandboxFacts, type SandboxFacts } from './nax-json';
import { writesGuardedPath, type WriteGuard } from './write-overlap';

export const RULES_NOT_APPLIED = 'sandbox rules not applied';
const WRITE_SETTING = 'execution.sandbox.filesystem.allowWrite';
export const CONFIG_NOT_READABLE = 'masked variables: nax config not readable';

/** What the resolved config of a job must hold before nax starts. */
export interface RequiredRules {
  /** Paths the sandbox denies to read, each of them. */
  readonly denyRead: readonly string[];
  /** The sandbox is on. */
  readonly sandbox: boolean;
  /** What the config may let no command write. */
  readonly guard: WriteGuard;
  /** The repository's own writable paths, where the job's profile holds fewer of them: judged like the config's. */
  readonly written?: readonly string[];
  /** Masks were added: a `credentials` block is there and each of these hosts is allowed. */
  readonly masks?: { readonly hosts: readonly string[] };
}

export type RulesVerdict =
  | { readonly ok: true }
  /** `setting`: the job may write the runner's private files, through this setting. */
  | { readonly ok: false; readonly reason: string; readonly timedOut?: true; readonly setting?: string };

export type FactsVerdict =
  | { readonly ok: true; readonly facts: SandboxFacts }
  | { readonly ok: false; readonly reason: string; readonly timedOut?: true };

/** Asked once the job's profile is written: what does nax make of the whole chain in this clone? */
export interface JobRulesCheck {
  check(job: JobRow, repoDir: string, required: RequiredRules, options?: JobCheckOptions): Promise<RulesVerdict>;
  /** What the same resolved chain says about masking. */
  facts(job: JobRow, repoDir: string, options?: JobCheckOptions): Promise<FactsVerdict>;
}

const sandboxIsOn = (value: unknown): boolean => {
  const report = value as { config?: { execution?: { sandbox?: { enabled?: unknown } } } };
  return report.config?.execution?.sandbox?.enabled === true;
};

const masksHeld = (value: unknown, masks: RequiredRules['masks']): boolean => {
  if (masks === undefined) return true;
  const facts = parseSandboxFacts(value);
  return facts !== null && facts.hasOwnMasks && masks.hosts.every((host) => facts.allowedDomains?.includes(host) === true);
};

export class NaxJobRulesCheck implements JobRulesCheck {
  constructor(private readonly deps: { readonly nax: NaxCli; readonly timeoutMs?: number }) {}

  async check(job: JobRow, repoDir: string, required: RequiredRules): Promise<RulesVerdict> {
    const json = await this.resolve(job, repoDir);
    if (!json.ok) return { ok: false, reason: RULES_NOT_APPLIED, ...(json.code === 'NAX_TIMEOUT' ? { timedOut: true as const } : {}) };
    const allowWrite = parseAllowWrite(json.value);
    if (allowWrite === null || await writesGuardedPath([...(required.written ?? []), ...allowWrite], repoDir, required.guard)) {
      return { ok: false, reason: RULES_NOT_APPLIED, setting: WRITE_SETTING };
    }
    const denyRead = parseDenyRead(json.value);
    const held = denyRead !== null && required.denyRead.every((path) => denyRead.includes(path));
    const sandboxed = !required.sandbox || sandboxIsOn(json.value);
    return held && sandboxed && masksHeld(json.value, required.masks) ? { ok: true } : { ok: false, reason: RULES_NOT_APPLIED };
  }

  async facts(job: JobRow, repoDir: string): Promise<FactsVerdict> {
    const json = await this.resolve(job, repoDir);
    if (!json.ok) return { ok: false, reason: CONFIG_NOT_READABLE, ...(json.code === 'NAX_TIMEOUT' ? { timedOut: true as const } : {}) };
    const facts = parseSandboxFacts(json.value);
    return facts === null ? { ok: false, reason: CONFIG_NOT_READABLE } : { ok: true, facts };
  }

  /** The job's whole chain, its own profile last, as nax resolves it in the clone. */
  private async resolve(job: JobRow, repoDir: string): Promise<ReturnType<typeof parseNaxJson>> {
    const chain = [...job.assign.profiles, jobProfileName(job.jobId)].join(',');
    const args = ['config', '-d', repoDir, '--profile', chain, '--json'];
    return parseNaxJson(await this.deps.nax.run(args, { cwd: repoDir, timeoutMs: this.deps.timeoutMs }));
  }
}

/** The job check's retry, for the same reason: a busy host answers late. */
export class RetryingJobRulesCheck implements JobRulesCheck {
  constructor(private readonly deps: RetryTiming & { readonly inner: JobRulesCheck }) {}

  check(job: JobRow, repoDir: string, required: RequiredRules, options?: JobCheckOptions): Promise<RulesVerdict> {
    return retryWhileTimedOut(() => this.deps.inner.check(job, repoDir, required, options), this.deps, options);
  }

  facts(job: JobRow, repoDir: string, options?: JobCheckOptions): Promise<FactsVerdict> {
    return retryWhileTimedOut(() => this.deps.inner.facts(job, repoDir, options), this.deps, options);
  }
}
