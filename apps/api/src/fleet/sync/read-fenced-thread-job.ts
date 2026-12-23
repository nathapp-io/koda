import type { ITransactionManager } from '@nathapp/nestjs-data';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { FleetJobState } from '../../common/enums';
import { isThreadKind } from '../common/thread-jobs';
import type { FleetJobRecord, IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import type { FenceService } from './fence.service';

export interface FencedThreadJobDeps {
  txManager: ITransactionManager;
  jobs: Pick<IFleetJobRepository, 'lockById'>;
  fence: Pick<FenceService, 'holds' | 'abandon'>;
}

export interface FencedThreadJobRequest {
  runnerId: string;
  jobId: string;
  leaseEpochRaw: string | undefined;
  /** The route's 404: a missing or non-THREAD job answers as a scope miss does. */
  notFound: () => Error;
}

/**
 * The lease fence of a runner route that reads something of a THREAD job's thread. In one transaction: lock the job,
 * require the THREAD kind, require the caller's (runnerId, leaseEpoch) to hold it (else queue ABANDON), require
 * ASSIGNED or RUNNING, then ask `findInScope` for what the route serves; null is a miss. Refusals are thrown after
 * the transaction commits, so a queued ABANDON is kept.
 */
export async function readFencedThreadJob<T>(
  { txManager, jobs, fence }: FencedThreadJobDeps,
  { runnerId, jobId, leaseEpochRaw, notFound }: FencedThreadJobRequest,
  findInScope: (job: FleetJobRecord) => Promise<T | null>,
): Promise<T> {
  const outcome = await txManager.run(async () => {
    const job = await jobs.lockById(jobId);
    if (!job || !isThreadKind(job.command)) return { kind: 'missing' as const };

    const leaseEpoch = Number(leaseEpochRaw);
    if (leaseEpochRaw === undefined || leaseEpochRaw.trim() === '' || !Number.isInteger(leaseEpoch) || leaseEpoch < 0) {
      return { kind: 'invalid-lease' as const };
    }
    if (!fence.holds(job, runnerId, leaseEpoch)) {
      await fence.abandon(runnerId, job, leaseEpoch);
      return { kind: 'fenced' as const };
    }
    if (job.state !== FleetJobState.ASSIGNED && job.state !== FleetJobState.RUNNING) {
      return { kind: 'state' as const, state: job.state };
    }
    const found = await findInScope(job);
    return found === null ? { kind: 'missing' as const } : { kind: 'ok' as const, found };
  });

  if (outcome.kind === 'missing') throw notFound();
  if (outcome.kind === 'invalid-lease') throw new ConflictAppException({}, 'fleet.jobState');
  if (outcome.kind === 'fenced') throw new ConflictAppException({}, 'fleet.jobState');
  if (outcome.kind === 'state') throw new ConflictAppException({ state: outcome.state }, 'fleet.jobState');
  return outcome.found;
}
