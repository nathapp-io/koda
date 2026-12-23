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

const notFound = { response: { code: 404 }, prefix: 'mocks.notFound' };

describe('RunnerThreadMocksService.readForRunner', () => {
  it('answers the bytes of the approved version to the lease holder', async () => {
    const { read, body, jobs, mocks, fence } = setup();

    await expect(read()).resolves.toBe(body);

    expect(jobs.lockById).toHaveBeenCalledWith('job-1');
    expect(mocks.readContent).toHaveBeenCalledWith('project-1', 'mock-1', 2);
    expect(fence.abandon).not.toHaveBeenCalled();
  });

  // The refusals themselves are covered once, in sync/read-fenced-thread-job.spec.ts; these two prove the wiring.
  it('answers 404 with the mock key for a job that is not a thread job', async () => {
    const { read, mocks } = setup({ command: 'RUN' });

    await expect(read()).rejects.toMatchObject(notFound);
    expect(mocks.readContent).not.toHaveBeenCalled();
  });

  it('looks up no mock for a stale lease, and queues the abandon', async () => {
    const { read, fence, jobRow, rows } = setup();

    await expect(read({ leaseEpoch: '2' })).rejects.toMatchObject({ prefix: 'fleet.jobState' });
    expect(fence.abandon).toHaveBeenCalledWith('runner-1', jobRow, 2);
    expect(rows.findById).not.toHaveBeenCalled();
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
