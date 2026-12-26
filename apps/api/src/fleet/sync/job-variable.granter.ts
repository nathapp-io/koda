import { Inject, Injectable, Logger } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { bookkeeping } from '../../action-context/audit-coverage';
import { FleetActivityService } from '../activity/fleet-activity.service';
import { takesJobVariables } from '../common/job-variable-commands';
import type { JobVariableError, JobVariableGrant, JobVariableRequest } from '../common/protocol';
import { responsibleUserOf } from '../common/responsible-user';
import { isThreadKind } from '../common/thread-jobs';
import { threadTakesVariables } from '../common/thread-variables';
import { FLEET_JOB_REPOSITORY, type FleetJobRecord, type IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import { RUNNER_HELD_STATES } from '../jobs/job-state';
import { JobVariableReader, type ResolvedJobVariable } from '../secrets/job-variable.reader';
import { SecretIssueRecorder } from '../secrets/secret-issue.recorder';
import { FenceService } from './fence.service';

/** What one sync's variable requests produced, merged into the sync response. */
export interface JobVariableOutcome {
  jobVariables: JobVariableGrant[];
  jobVariableErrors: JobVariableError[];
  unknownJobIds: string[];
}

/** Where a job's variables are read. */
type VariableScope = Parameters<JobVariableReader['resolve']>[0];

type Eligibility = { scope: VariableScope; reason?: never } | { scope?: never; reason: JobVariableError['reason'] };

interface Admission {
  eligible: Array<{ job: FleetJobRecord; scope: VariableScope }>;
  jobVariableErrors: JobVariableError[];
  unknownJobIds: string[];
}

/** What a job's hand-out ends in. `none` is the stale lease: it gets no entry at all. */
type Answer = { grant: JobVariableGrant } | { error: JobVariableError } | { unknownJobId: string } | { none: true };

const errorName = (error: unknown): string => (error instanceof Error ? error.name : 'unknown');

const byName = (a: ResolvedJobVariable, b: ResolvedJobVariable): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * Hands a job's variables to the runner that holds it. Three phases: the jobs are fenced and checked under their
 * locks, the values are read with no transaction or lock held, and each job is locked and checked again before its
 * hand-out is recorded and answered. A value is only ever in the answer: nothing here logs or stores one.
 */
@Injectable()
export class JobVariableGranter {
  private readonly logger = new Logger(JobVariableGranter.name);

  constructor(
    @Inject(FLEET_JOB_REPOSITORY) private readonly repo: IFleetJobRepository,
    private readonly fence: FenceService,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly reader: JobVariableReader,
    private readonly issues: SecretIssueRecorder,
    private readonly activity: FleetActivityService,
  ) {}

  async grant(
    runnerId: string,
    requests: readonly JobVariableRequest[],
    runnerEnabled: boolean,
  ): Promise<JobVariableOutcome> {
    if (requests.length === 0) return { jobVariables: [], jobVariableErrors: [], unknownJobIds: [] };
    const admission = await this.txManager.run(() => this.admit(runnerId, requests, runnerEnabled));
    const resolved = await Promise.all(
      admission.eligible.map(async ({ job, scope }) => ({ job, ...(await this.resolve(job, scope)) })),
    );

    const jobVariables: JobVariableGrant[] = [];
    const jobVariableErrors = [...admission.jobVariableErrors];
    const unknownJobIds = [...admission.unknownJobIds];
    // One job at a time: a hand-out that cannot be recorded must not take another job's answer with it.
    for (const { job, variables, reason } of resolved) {
      const answer: Answer = variables
        ? await this.handOut(runnerId, job, variables)
        : { error: { jobId: job.id, reason } };
      if ('grant' in answer) jobVariables.push(answer.grant);
      else if ('error' in answer) jobVariableErrors.push(answer.error);
      else if ('unknownJobId' in answer) unknownJobIds.push(answer.unknownJobId);
    }
    return { jobVariables, jobVariableErrors, unknownJobIds };
  }

  /** Inside one transaction. Locks are taken in jobId order, so reversed batches cannot deadlock. */
  private async admit(runnerId: string, requests: readonly JobVariableRequest[], runnerEnabled: boolean): Promise<Admission> {
    const admission: Admission = { eligible: [], jobVariableErrors: [], unknownJobIds: [] };
    for (const jobId of [...new Set(requests.map((req) => req.jobId))].sort()) {
      const job = await this.repo.lockById(jobId);
      if (!job) {
        admission.unknownJobIds.push(jobId);
        continue;
      }
      let held = false;
      for (const req of requests.filter((candidate) => candidate.jobId === jobId)) {
        if (this.fence.holds(job, runnerId, req.leaseEpoch)) held = true;
        else await this.fence.abandon(runnerId, job, req.leaseEpoch);
      }
      if (!held) continue;
      const { scope, reason } = await this.eligibilityOf(job, runnerEnabled);
      if (reason) admission.jobVariableErrors.push({ jobId: job.id, reason });
      else admission.eligible.push({ job, scope });
    }
    return admission;
  }

  /**
   * The scope a job whose lease holds is given variables from, or why it may not be. Called under the job's lock. A
   * thread's mode and status change on its own row, which that lock does not cover, so it is asked again before every hand-out.
   */
  private async eligibilityOf(job: FleetJobRecord, runnerEnabled: boolean): Promise<Eligibility> {
    if (!(RUNNER_HELD_STATES as readonly string[]).includes(job.state) || job.cancelRequestedAt || !runnerEnabled) {
      return { reason: 'job_not_active' };
    }
    if (isThreadKind(job.command)) return this.threadEligibilityOf(job.id);
    return takesJobVariables(job.command)
      ? { scope: { projectId: job.projectId, repoId: job.repoId } }
      : { reason: 'not_eligible' };
  }

  /** The scope is the thread's own: the job row of a project thread names a repository that is not its scope. */
  private async threadEligibilityOf(jobId: string): Promise<Eligibility> {
    const thread = await this.repo.findThreadVariableScope(jobId);
    if (!thread || !threadTakesVariables(thread)) return { reason: 'not_eligible' };
    // Refused rather than answered with nothing, so the runner does not open a session on an archived thread.
    if (!thread.active) return { reason: 'job_not_active' };
    return { scope: { projectId: thread.projectId, repoId: thread.repoId } };
  }

  /** Outside any transaction: the stores are remote. */
  private async resolve(job: FleetJobRecord, scope: VariableScope): Promise<
    { variables: ResolvedJobVariable[]; reason?: never } | { variables?: never; reason: JobVariableError['reason'] }
  > {
    try {
      const resolution = await this.reader.resolve(scope);
      // strictNullChecks is off repo-wide, so `resolution.ok` does not narrow the union; `in` does.
      return 'variables' in resolution ? { variables: resolution.variables } : { reason: resolution.reason };
    } catch (error) {
      this.logger.warn(`job variables not resolved for job ${job.id}: ${errorName(error)}`);
      return { reason: 'store_unavailable' };
    }
  }

  /** A hand-out that cannot be checked and recorded is not made. */
  private async handOut(
    runnerId: string,
    admitted: FleetJobRecord,
    variables: readonly ResolvedJobVariable[],
  ): Promise<Answer> {
    const ordered = [...variables].sort(byName);
    try {
      return await this.txManager.run(() => this.recordHandOut(runnerId, admitted, ordered));
    } catch (error) {
      this.logger.error(`job variable hand-out not recorded for job ${admitted.id}: ${errorName(error)}`);
      return { error: { jobId: admitted.id, reason: 'store_unavailable' } };
    }
  }

  /**
   * Inside one transaction that locks this job only. The job may have been requeued, leased to another runner or ended
   * while its values were read, so it is checked again, with the lease it was admitted under.
   */
  private async recordHandOut(
    runnerId: string,
    admitted: FleetJobRecord,
    variables: readonly ResolvedJobVariable[],
  ): Promise<Answer> {
    const job = await this.repo.lockById(admitted.id);
    if (!job) return { unknownJobId: admitted.id };
    if (!this.fence.holds(job, runnerId, admitted.leaseEpoch)) {
      await this.fence.abandon(runnerId, job, admitted.leaseEpoch);
      return { none: true };
    }
    const { reason } = await this.eligibilityOf(job, await this.isRunnerEnabled(runnerId));
    if (reason) return { error: { jobId: job.id, reason } };
    await this.recordIssues(runnerId, job, variables);
    return { grant: { jobId: job.id, variables: variables.map(({ name, value }) => ({ name, value })) } };
  }

  /**
   * The runner as it is now, not as the sync found it. A plain read on purpose: disabling a runner locks its row and
   * then its jobs, so taking a runner lock while holding a job lock could deadlock.
   */
  private async isRunnerEnabled(runnerId: string): Promise<boolean> {
    const [runner] = await this.repo.findPlacementRunners([runnerId]);
    return runner?.enabled === true;
  }

  /**
   * One row per (job, secret, version): only the first hand-out of a version records `secret.issued`. Rows are
   * written in name order, so two syncs recording the same job cannot deadlock.
   */
  private recordIssues(runnerId: string, job: FleetJobRecord, variables: readonly ResolvedJobVariable[]): Promise<void> {
    return bookkeeping('runner.job-variable-issue', async () => {
      for (const { secretId, name, version, scope } of variables) {
        if (!(await this.issues.record({ jobId: job.id, secretId, version }))) continue;
        await this.activity.record({
          actorType: 'RUNNER', actorId: runnerId, action: 'secret.issued', entityType: 'secret', entityId: secretId,
          jobId: job.id, projectId: job.projectId, responsibleUserId: responsibleUserOf(job),
          payload: { name, level: 'LOW', scope, version },
        });
      }
    });
  }
}
