import { Inject, Injectable, Logger } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { bookkeeping } from '../../action-context/audit-coverage';
import { FleetJobKind } from '../../common/enums';
import { FleetActivityService } from '../activity/fleet-activity.service';
import type { JobVariableError, JobVariableGrant, JobVariableRequest } from '../common/protocol';
import { responsibleUserOf } from '../common/responsible-user';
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

/** The commands whose jobs receive variables (for FIX, the runner sets them on the fix step only). */
const VARIABLE_COMMANDS: readonly string[] = [FleetJobKind.RUN, FleetJobKind.FIX, FleetJobKind.AGENT];

interface Admission {
  eligible: FleetJobRecord[];
  jobVariableErrors: JobVariableError[];
  unknownJobIds: string[];
}

type Answer = { grant: JobVariableGrant } | { error: JobVariableError };

const errorName = (error: unknown): string => (error instanceof Error ? error.name : 'unknown');

const byName = (a: ResolvedJobVariable, b: ResolvedJobVariable): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * Hands a job's variables to the runner that holds it. Three phases: the jobs are fenced and checked under their
 * locks, the values are read with no transaction or lock held, and each hand-out is recorded. A value is only ever in
 * the answer: nothing here logs or stores one.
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
    _now: Date,
    runnerEnabled: boolean,
  ): Promise<JobVariableOutcome> {
    if (requests.length === 0) return { jobVariables: [], jobVariableErrors: [], unknownJobIds: [] };
    const admission = await this.txManager.run(() => this.admit(runnerId, requests, runnerEnabled));
    const resolved = await Promise.all(admission.eligible.map(async (job) => ({ job, ...(await this.resolve(job)) })));

    const jobVariables: JobVariableGrant[] = [];
    const jobVariableErrors = [...admission.jobVariableErrors];
    // One job at a time: a hand-out that cannot be recorded must not take another job's answer with it.
    for (const { job, variables, reason } of resolved) {
      const answer: Answer = variables
        ? await this.handOut(runnerId, job, variables)
        : { error: { jobId: job.id, reason } };
      if ('grant' in answer) jobVariables.push(answer.grant);
      else jobVariableErrors.push(answer.error);
    }
    return { jobVariables, jobVariableErrors, unknownJobIds: admission.unknownJobIds };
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
      if (!(RUNNER_HELD_STATES as readonly string[]).includes(job.state) || !runnerEnabled) {
        admission.jobVariableErrors.push({ jobId: job.id, reason: 'job_not_active' });
      } else if (!VARIABLE_COMMANDS.includes(job.command)) {
        admission.jobVariableErrors.push({ jobId: job.id, reason: 'not_eligible' });
      } else {
        admission.eligible.push(job);
      }
    }
    return admission;
  }

  /** Outside any transaction: the stores are remote. */
  private async resolve(job: FleetJobRecord): Promise<
    { variables: ResolvedJobVariable[]; reason?: never } | { variables?: never; reason: JobVariableError['reason'] }
  > {
    try {
      const resolution = await this.reader.resolve({ projectId: job.projectId, repoId: job.repoId });
      // strictNullChecks is off repo-wide, so `resolution.ok` does not narrow the union; `in` does.
      return 'variables' in resolution ? { variables: resolution.variables } : { reason: resolution.reason };
    } catch (error) {
      this.logger.warn(`job variables not resolved for job ${job.id}: ${errorName(error)}`);
      return { reason: 'store_unavailable' };
    }
  }

  /** A hand-out that cannot be recorded is not made. */
  private async handOut(runnerId: string, job: FleetJobRecord, variables: readonly ResolvedJobVariable[]): Promise<Answer> {
    const ordered = [...variables].sort(byName);
    try {
      if (ordered.length > 0) await this.recordIssues(runnerId, job, ordered);
    } catch (error) {
      this.logger.error(`job variable hand-out not recorded for job ${job.id}: ${errorName(error)}`);
      return { error: { jobId: job.id, reason: 'store_unavailable' } };
    }
    return { grant: { jobId: job.id, variables: ordered.map(({ name, value }) => ({ name, value })) } };
  }

  /**
   * One row per (job, secret, version): only the first hand-out of a version records `secret.issued`. Rows are
   * written in name order, so two syncs recording the same job cannot deadlock.
   */
  private recordIssues(runnerId: string, job: FleetJobRecord, variables: readonly ResolvedJobVariable[]): Promise<void> {
    return bookkeeping('runner.job-variable-issue', () => this.txManager.run(async () => {
      for (const { secretId, name, version, scope } of variables) {
        if (!(await this.issues.record({ jobId: job.id, secretId, version }))) continue;
        await this.activity.record({
          actorType: 'RUNNER', actorId: runnerId, action: 'secret.issued', entityType: 'secret', entityId: secretId,
          jobId: job.id, projectId: job.projectId, responsibleUserId: responsibleUserOf(job),
          payload: { name, level: 'LOW', scope, version },
        });
      }
    }));
  }
}
