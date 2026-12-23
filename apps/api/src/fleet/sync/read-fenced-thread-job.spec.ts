import { NotFoundAppException } from '@nathapp/nestjs-common';
import { readFencedThreadJob } from './read-fenced-thread-job';

const JOB = { id: 'job-1', command: 'THREAD', state: 'RUNNING', runnerId: 'runner-1', leaseEpoch: 3, threadId: 'thread-1' };

function setup(job: Partial<typeof JOB> | null = {}, found: string | null = 'found') {
  const jobRow = job === null ? null : { ...JOB, ...job };
  const jobs = { lockById: vi.fn(async () => jobRow) };
  const fence = {
    holds: vi.fn((held: typeof JOB, runnerId: string, epoch: number) => held.runnerId === runnerId && held.leaseEpoch === epoch),
    abandon: vi.fn(async () => true),
  };
  let inTransaction = false;
  const txManager = {
    run: vi.fn(async (fn: () => Promise<unknown>) => {
      inTransaction = true;
      try { return await fn(); } finally { inTransaction = false; }
    }),
  };
  const scopedInTransaction: boolean[] = [];
  const scope = vi.fn(async () => { scopedInTransaction.push(inTransaction); return found; });
  const notFound = new NotFoundAppException({}, 'threads.imageNotFound');
  const read = (over: { runnerId?: string; leaseEpochRaw?: string | undefined } = {}) => readFencedThreadJob(
    { txManager: txManager as never, jobs: jobs as never, fence: fence as never },
    { runnerId: 'runner-1', jobId: 'job-1', leaseEpochRaw: '3', notFound: () => notFound, ...over },
    scope,
  );
  return { read, jobRow, jobs, fence, scope, scopedInTransaction, notFound };
}

describe('readFencedThreadJob', () => {
  it.each(['ASSIGNED', 'RUNNING'])('runs the scope with the locked %s job inside the transaction', async (state) => {
    const { read, jobRow, jobs, fence, scope, scopedInTransaction } = setup({ state });

    await expect(read()).resolves.toBe('found');

    expect(jobs.lockById).toHaveBeenCalledWith('job-1');
    expect(scope).toHaveBeenCalledWith(jobRow);
    expect(scopedInTransaction).toEqual([true]);
    expect(fence.abandon).not.toHaveBeenCalled();
  });

  it.each([
    ['a missing job', null],
    ['a job that is not a thread job', { command: 'RUN' }],
  ])("throws the route's not-found for %s", async (_name, job) => {
    const { read, scope, notFound } = setup(job);

    await expect(read({ leaseEpochRaw: undefined })).rejects.toBe(notFound);
    expect(scope).not.toHaveBeenCalled();
  });

  it.each([undefined, '', ' ', 'x', '1.5', '-1'])('answers 409 for the lease epoch %j without abandoning', async (leaseEpochRaw) => {
    const { read, fence, scope } = setup();

    await expect(read({ leaseEpochRaw })).rejects.toMatchObject({ prefix: 'fleet.jobState' });
    expect(fence.abandon).not.toHaveBeenCalled();
    expect(scope).not.toHaveBeenCalled();
  });

  it.each([
    ['another runner', { runnerId: 'runner-2' }, 'runner-2', 3],
    ['a stale lease epoch', { leaseEpochRaw: '2' }, 'runner-1', 2],
  ])('answers 409 to %s and queues the abandon', async (_name, over, runnerId, epoch) => {
    const { read, fence, jobRow, scope } = setup();

    await expect(read(over)).rejects.toMatchObject({ prefix: 'fleet.jobState' });
    expect(fence.abandon).toHaveBeenCalledWith(runnerId, jobRow, epoch);
    expect(scope).not.toHaveBeenCalled();
  });

  it('answers 409 for a job that is neither ASSIGNED nor RUNNING', async () => {
    const { read, scope } = setup({ state: 'COMPLETED' });

    await expect(read()).rejects.toMatchObject({ prefix: 'fleet.jobState' });
    expect(scope).not.toHaveBeenCalled();
  });

  it("throws the route's not-found when the scope finds nothing", async () => {
    const { read, notFound } = setup({}, null);

    await expect(read()).rejects.toBe(notFound);
  });
});
