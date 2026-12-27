import { Inject, Injectable, Logger } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { FleetActivityService } from '../activity/fleet-activity.service';
import { takesJobVariables } from '../common/job-variable-commands';
import type { MaskedValue, MaskedValueError, MaskedValueRequest } from '../common/protocol';
import { FLEET_JOB_REPOSITORY, type FleetJobRecord, type IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import { JobVariableReader, type MaskedTarget, type ValueRead } from '../secrets/job-variable.reader';
import { isMaskableValue } from '../secrets/masked-variable';
import type { Secret } from '../secrets/secret.domain';
import { SecretIssueRecorder } from '../secrets/secret-issue.recorder';
import { FenceService } from './fence.service';
import { isJobActive, isRunnerEnabled, recordSecretIssues, type HandedSecret } from './secret-hand-out';

/** What one sync's masked value requests produced, merged into the sync response. */
export interface MaskedValueOutcome {
  maskedValues: MaskedValue[];
  maskedValueErrors: MaskedValueError[];
  unknownJobIds: string[];
}

type Reason = MaskedValueError['reason'];

/** One name a job asked for that a masked row applies to. */
type Target = MaskedTarget & { name: string };

interface AdmittedJob {
  job: FleetJobRecord;
  targets: Target[];
}

interface Admission {
  eligible: AdmittedJob[];
  maskedValueErrors: MaskedValueError[];
  unknownJobIds: string[];
}

/** A target with what was read for it; no `read` when the read could not be made at all. */
type ReadTarget = Target & { read?: ValueRead };

const errorName = (error: unknown): string => (error instanceof Error ? error.name : 'unknown');

const inOrder = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const errorsFor = (jobId: string, names: readonly string[], reason: Reason): MaskedValueError[] =>
  names.map((name) => ({ jobId, name, reason }));

/** Why a job whose lease holds is given no masked value, or null when it may be. */
function refusalOf(job: FleetJobRecord, runnerEnabled: boolean): Reason | null {
  if (!isJobActive(job, runnerEnabled)) return 'job_not_active';
  return takesJobVariables(job.command) ? null : 'not_eligible';
}

/**
 * Hands one masked value at a time, by name, to the runner that holds the job. The same three phases as the job
 * variables: fence and check under the job's lock, read with no lock, then lock, check again and record. It fails
 * closed: whatever is unexpected is an error entry or no entry. A value is only ever in the answer.
 */
@Injectable()
export class MaskedValueGranter {
  private readonly logger = new Logger(MaskedValueGranter.name);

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
    requests: readonly MaskedValueRequest[],
    runnerEnabled: boolean,
  ): Promise<MaskedValueOutcome> {
    if (requests.length === 0) return { maskedValues: [], maskedValueErrors: [], unknownJobIds: [] };
    const admission = await this.txManager.run(() => this.admit(runnerId, requests, runnerEnabled));
    const jobs = await this.read(admission.eligible);

    const maskedValues: MaskedValue[] = [];
    const maskedValueErrors = [...admission.maskedValueErrors];
    const unknownJobIds = [...admission.unknownJobIds];
    // One job at a time: a hand-out that cannot be recorded must not take another job's answer with it.
    for (const { job, targets } of jobs) {
      const outcome = await this.handOut(runnerId, job, targets);
      maskedValues.push(...outcome.maskedValues);
      maskedValueErrors.push(...outcome.maskedValueErrors);
      unknownJobIds.push(...outcome.unknownJobIds);
    }
    return { maskedValues, maskedValueErrors, unknownJobIds };
  }

  /** Inside one transaction. Locks are taken in jobId order, so reversed batches cannot deadlock. */
  private async admit(
    runnerId: string,
    requests: readonly MaskedValueRequest[],
    runnerEnabled: boolean,
  ): Promise<Admission> {
    const admission: Admission = { eligible: [], maskedValueErrors: [], unknownJobIds: [] };
    for (const jobId of [...new Set(requests.map((req) => req.jobId))].sort()) {
      const job = await this.repo.lockById(jobId);
      if (!job) {
        admission.unknownJobIds.push(jobId);
        continue;
      }
      const names = await this.heldNames(runnerId, job, requests.filter((req) => req.jobId === jobId));
      if (names.length === 0) continue;
      const reason = refusalOf(job, runnerEnabled);
      if (reason) {
        admission.maskedValueErrors.push(...errorsFor(job.id, names, reason));
        continue;
      }
      const scope = { projectId: job.projectId, repoId: job.repoId };
      const targets: Target[] = [];
      const rows = await this.reader.maskedRows(scope, names);
      for (const name of names) {
        const row = rows.get(name);
        if (row) targets.push({ name, row, scope });
        else admission.maskedValueErrors.push({ jobId: job.id, name, reason: 'not_eligible' });
      }
      if (targets.length > 0) admission.eligible.push({ job, targets });
    }
    return admission;
  }

  /** The names asked for under the lease that holds, each once, in name order. A stale lease is abandoned. */
  private async heldNames(
    runnerId: string,
    job: FleetJobRecord,
    requests: readonly MaskedValueRequest[],
  ): Promise<string[]> {
    const names = new Set<string>();
    for (const req of requests) {
      if (this.fence.holds(job, runnerId, req.leaseEpoch)) names.add(req.name);
      else await this.fence.abandon(runnerId, job, req.leaseEpoch);
    }
    return [...names].sort(inOrder);
  }

  /** Outside any transaction: the stores are remote. A failure is logged by ids, never with what was read. */
  private async read(jobs: readonly AdmittedJob[]): Promise<Array<{ job: FleetJobRecord; targets: ReadTarget[] }>> {
    const targets = jobs.flatMap((admitted) => admitted.targets);
    let reads: readonly ValueRead[] = [];
    try {
      if (targets.length > 0) reads = await this.reader.readMasked(targets);
    } catch (error) {
      this.logger.warn(`masked values not read: ${errorName(error)}`);
    }
    for (const read of reads) {
      if (read.kind !== 'failed') continue;
      this.logger.warn(`masked value not read: secret ${read.secretId} on store ${read.storeId}: ${read.detail}`);
    }
    const readOf = new Map(targets.map((target, index) => [target, reads[index]]));
    return jobs.map(({ job, targets: own }) => ({
      job,
      targets: own.map((target) => ({ ...target, read: readOf.get(target) })),
    }));
  }

  /** A hand-out that cannot be checked and recorded is not made. */
  private async handOut(
    runnerId: string,
    admitted: FleetJobRecord,
    targets: readonly ReadTarget[],
  ): Promise<MaskedValueOutcome> {
    try {
      return await this.txManager.run(() => this.recordHandOut(runnerId, admitted, targets));
    } catch (error) {
      this.logger.error(`masked value hand-out not recorded for job ${admitted.id}: ${errorName(error)}`);
      const names = targets.map(({ name }) => name);
      return { maskedValues: [], maskedValueErrors: errorsFor(admitted.id, names, 'store_unavailable'), unknownJobIds: [] };
    }
  }

  /**
   * Inside one transaction that locks this job only. The job and the secrets may have changed while the values were
   * read, so both are looked at again, the job with the lease it was admitted under.
   */
  private async recordHandOut(
    runnerId: string,
    admitted: FleetJobRecord,
    targets: readonly ReadTarget[],
  ): Promise<MaskedValueOutcome> {
    const none: MaskedValueOutcome = { maskedValues: [], maskedValueErrors: [], unknownJobIds: [] };
    const job = await this.repo.lockById(admitted.id);
    if (!job) return { ...none, unknownJobIds: [admitted.id] };
    if (!this.fence.holds(job, runnerId, admitted.leaseEpoch)) {
      await this.fence.abandon(runnerId, job, admitted.leaseEpoch);
      return none;
    }
    const refusal = refusalOf(job, await isRunnerEnabled(this.repo, runnerId));
    if (refusal) {
      return { ...none, maskedValueErrors: errorsFor(job.id, targets.map(({ name }) => name), refusal) };
    }

    const maskedValues: MaskedValue[] = [];
    const maskedValueErrors: MaskedValueError[] = [];
    const handed: HandedSecret[] = [];
    const rows = await this.reader.maskedRows(targets[0].scope, targets.map(({ name }) => name));
    for (const target of targets) {
      const answer = this.secondLook(target, rows.get(target.name));
      if ('reason' in answer) {
        maskedValueErrors.push({ jobId: job.id, name: target.name, reason: answer.reason });
        continue;
      }
      const { value, ...secret } = answer.variable;
      maskedValues.push({ jobId: job.id, name: target.name, value });
      handed.push(secret);
    }
    const records = { issues: this.issues, activity: this.activity };
    await recordSecretIssues(records, { runnerId, job, level: 'STANDARD' }, handed);
    return { ...none, maskedValues, maskedValueErrors };
  }

  /** The value read is handed out only while the row it was read from still applies to the name. */
  private secondLook(
    { read }: ReadTarget,
    row: Secret | undefined,
  ): Extract<ValueRead, { kind: 'value' }> | { reason: Reason } {
    if (!row) return { reason: 'not_eligible' };
    if (read?.kind !== 'value' || read.variable.secretId !== row.id || read.variable.version !== row.version) {
      return { reason: 'store_unavailable' };
    }
    return isMaskableValue(read.variable.value) ? read : { reason: 'not_usable' };
  }
}
