import type { Readable } from 'node:stream';
import { Inject, Injectable } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { FLEET_JOB_REPOSITORY, type IFleetJobRepository } from '../jobs/domain/fleet-job.domain';
import { FenceService } from '../sync/fence.service';
import { readFencedThreadJob } from '../sync/read-fenced-thread-job';
import { MockException } from './mock.exception';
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
    const version = await readFencedThreadJob(
      { txManager: this.txManager, jobs: this.jobs, fence: this.fence },
      { runnerId, jobId, leaseEpochRaw, notFound: () => new MockException(404, 'mocks.notFound') },
      async (job) => {
        const wanted = Number(versionRaw);
        const mock = await this.rows.findById(mockId);
        if (!mock || mock.threadId !== job.threadId || mock.status !== 'ACTIVE'
          || !VERSION_PATH.test(versionRaw) || wanted !== mock.approvedVersion) {
          return null;
        }
        return wanted;
      },
    );
    // An expired or missing object answers as the download route does (410).
    // The job's thread is the whole rule, whatever its kind, so no door's scope applies.
    return (await this.mocks.openVersion(mockId, version)).body;
  }
}
