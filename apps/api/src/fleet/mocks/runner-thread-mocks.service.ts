import type { Readable } from 'node:stream';
import { Inject, Injectable } from '@nestjs/common';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { FleetJobState } from '../../common/enums';
import { isThreadKind } from '../common/thread-jobs';
import { FLEET_JOB_REPOSITORY, type IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import { FenceService } from '../sync/fence.service';
import { MOCK_REPOSITORY, type MockRepository } from './mock.repository';
import { MocksService } from './mocks.service';

/** A version path parameter: a positive integer written plainly. */
const VERSION_PATH = /^[1-9][0-9]*$/;

/**
 * mock-publish: the bytes a runner writes into the repository when it publishes a thread's worktree. Only the
 * approved version of an ACTIVE mock of the fenced THREAD job's own thread is served. Any other mock or version
 * answers the same 404, so the answer says nothing about another thread's mocks.
 */
@Injectable()
export class RunnerThreadMocksService {
  constructor(
    @Inject(MOCK_REPOSITORY) private readonly rows: Pick<MockRepository, 'findById'>,
    private readonly mocks: MocksService,
    @Inject(FLEET_JOB_REPOSITORY) private readonly jobs: Pick<IFleetJobRepository, 'lockById'>,
    private readonly fence: FenceService,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
  ) {}

  async readForRunner(
    runnerId: string,
    jobId: string,
    leaseEpochRaw: string | undefined,
    mockId: string,
    versionRaw: string,
  ): Promise<Readable> {
    const outcome = await this.txManager.run(async () => {
      const job = await this.jobs.lockById(jobId);
      if (!job || !isThreadKind(job.command)) return { kind: 'missing' as const };

      const leaseEpoch = Number(leaseEpochRaw);
      if (leaseEpochRaw === undefined || leaseEpochRaw.trim() === '' || !Number.isInteger(leaseEpoch) || leaseEpoch < 0) {
        return { kind: 'invalid-lease' as const };
      }
      if (!this.fence.holds(job, runnerId, leaseEpoch)) {
        await this.fence.abandon(runnerId, job, leaseEpoch);
        return { kind: 'fenced' as const };
      }
      if (job.state !== FleetJobState.ASSIGNED && job.state !== FleetJobState.RUNNING) {
        return { kind: 'state' as const, state: job.state };
      }
      const version = Number(versionRaw);
      const mock = await this.rows.findById(mockId);
      if (!mock || mock.threadId !== job.threadId || mock.status !== 'ACTIVE'
        || !VERSION_PATH.test(versionRaw) || version !== mock.approvedVersion) {
        return { kind: 'missing' as const };
      }
      return { kind: 'ok' as const, projectId: mock.projectId, version };
    });

    if (outcome.kind === 'missing') throw new NotFoundAppException({}, 'threads.imageNotFound');
    if (outcome.kind === 'invalid-lease') throw new ConflictAppException({}, 'fleet.jobState');
    if (outcome.kind === 'fenced') throw new ConflictAppException({}, 'fleet.jobState');
    if (outcome.kind === 'state') throw new ConflictAppException({ state: outcome.state }, 'fleet.jobState');
    // An expired or missing object answers as the download route does (410).
    return (await this.mocks.readContent(outcome.projectId, mockId, outcome.version)).body;
  }
}
