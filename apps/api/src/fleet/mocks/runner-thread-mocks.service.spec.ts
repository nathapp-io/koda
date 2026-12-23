import { Readable } from 'node:stream';
import { RunnerThreadMocksService } from './runner-thread-mocks.service';

const JOB = { id: 'job-1', command: 'THREAD', state: 'RUNNING', runnerId: 'runner-1', leaseEpoch: 3, threadId: 'thread-1' };
const MOCK = { id: 'mock-1', projectId: 'project-1', threadId: 'thread-1', status: 'ACTIVE', approvedVersion: 2 };

function setup(job: Partial<typeof JOB> | null = {}, mock: Partial<Record<keyof typeof MOCK, unknown>> | null = {}) {
  const body = Readable.from([Buffer.from('<!doctype html>')]);
  const jobRow = job === null ? null : { ...JOB, ...job };
  const jobs = { lockById: vi.fn(async () => jobRow) };
  const rows = { findById: vi.fn(async () => (mock === null ? null : { ...MOCK, ...mock })) };
  const mocks = { readContent: vi.fn(async () => ({ bytes: 15, body })) };
  const fence = {
    holds: vi.fn((held: typeof JOB, runnerId: string, epoch: number) => held.runnerId === runnerId && held.leaseEpoch === epoch),
    abandon: vi.fn(async () => true),
  };
  const txManager = { run: vi.fn(async (fn: () => Promise<unknown>) => fn()) };
  const service = new RunnerThreadMocksService(
    rows as never, mocks as never, jobs as never, fence as never, txManager as never,
  );
  const read = (over: { runnerId?: string; leaseEpoch?: string; version?: string } = {}) => service.readForRunner(
    over.runnerId ?? 'runner-1', 'job-1', 'leaseEpoch' in over ? over.leaseEpoch : '3', 'mock-1', over.version ?? '2',
  );
  return { read, body, jobRow, jobs, rows, mocks, fence };
}

const notFound = { response: { code: 404 }, prefix: 'threads.imageNotFound' };

describe('RunnerThreadMocksService.readForRunner', () => {
  it('answers the bytes of the approved version to the lease holder', async () => {
    const { read, body, jobs, mocks, fence } = setup();

    await expect(read()).resolves.toBe(body);

    expect(jobs.lockById).toHaveBeenCalledWith('job-1');
    expect(mocks.readContent).toHaveBeenCalledWith('project-1', 'mock-1', 2);
    expect(fence.abandon).not.toHaveBeenCalled();
  });

  it('serves an ASSIGNED job too', async () => {
    const { read, body } = setup({ state: 'ASSIGNED' });

    await expect(read()).resolves.toBe(body);
  });

  it.each([
    ['a missing job', null],
    ['a job that is not a thread job', { command: 'RUN' }],
  ])('answers 404 for %s', async (_name, job) => {
    const { read, mocks } = setup(job);

    await expect(read()).rejects.toMatchObject({ status: 404 });
    expect(mocks.readContent).not.toHaveBeenCalled();
  });

  it.each([undefined, '', ' ', 'x', '1.5', '-1'])('answers 409 for the lease epoch %j without abandoning', async (leaseEpoch) => {
    const { read, fence, mocks } = setup();

    await expect(read({ leaseEpoch })).rejects.toMatchObject({ status: 409 });
    expect(fence.abandon).not.toHaveBeenCalled();
    expect(mocks.readContent).not.toHaveBeenCalled();
  });

  it.each([
    ['another runner', { runnerId: 'runner-2' }, 'runner-2', 3],
    ['a stale lease epoch', { leaseEpoch: '2' }, 'runner-1', 2],
  ])('answers 409 to %s and queues the abandon', async (_name, over, runnerId, epoch) => {
    const { read, fence, jobRow, rows, mocks } = setup();

    await expect(read(over)).rejects.toMatchObject({ status: 409 });
    expect(fence.abandon).toHaveBeenCalledWith(runnerId, jobRow, epoch);
    expect(rows.findById).not.toHaveBeenCalled();
    expect(mocks.readContent).not.toHaveBeenCalled();
  });

  it('answers 409 for a terminal job', async () => {
    const { read, rows, mocks } = setup({ state: 'COMPLETED' });

    await expect(read()).rejects.toMatchObject({ status: 409 });
    expect(rows.findById).not.toHaveBeenCalled();
    expect(mocks.readContent).not.toHaveBeenCalled();
  });

  it.each([
    ['a missing mock', null],
    ["another thread's mock", { threadId: 'thread-2' }],
    ['an archived mock', { status: 'ARCHIVED' }],
    ['a mock with no approval', { approvedVersion: null }],
    ['a version that is not the approved one', { approvedVersion: 1 }],
  ])('answers 404 for %s', async (_name, mock) => {
    const { read, mocks } = setup({}, mock);

    await expect(read()).rejects.toMatchObject(notFound);
    expect(mocks.readContent).not.toHaveBeenCalled();
  });

  it.each(['', 'two', '0', '02', '2.0', '-2', '0x2', ' 2'])('answers 404 for the malformed version %j', async (version) => {
    const { read, mocks } = setup();

    await expect(read({ version })).rejects.toMatchObject(notFound);
    expect(mocks.readContent).not.toHaveBeenCalled();
  });
});
