import { Readable } from 'node:stream';
import { ThreadImagesService } from './thread-images.service';

const JOB = { id: 'job-1', command: 'THREAD', state: 'RUNNING', runnerId: 'runner-1', leaseEpoch: 3 };

function setup(image: { storageKey: string; expiredAt: Date | null } | null) {
  const body = Readable.from([Buffer.from('bytes')]);
  const images = { findAttachedForJob: vi.fn(async () => image) };
  const store = { get: vi.fn(async () => body) };
  const jobs = { lockById: vi.fn(async () => JOB) };
  const fence = { holds: vi.fn(() => true), abandon: vi.fn(async () => true) };
  const txManager = { run: vi.fn(async (fn: () => Promise<unknown>) => fn()) };
  const service = new ThreadImagesService(
    images as never, store as never, {} as never, {} as never, jobs as never, fence as never, txManager as never,
  );
  return { service, body, images, fence, store };
}

describe('ThreadImagesService.readForRunner behind the runner lease check', () => {
  it("answers the bytes of an image attached to the fenced job's conversation", async () => {
    const { service, body, images, fence } = setup({ storageKey: 'thread-images/img-1', expiredAt: null });

    await expect(service.readForRunner('runner-1', 'job-1', '3', 'img-1')).resolves.toBe(body);

    expect(fence.holds).toHaveBeenCalledWith(JOB, 'runner-1', 3);
    expect(images.findAttachedForJob).toHaveBeenCalledWith('job-1', 'img-1');
  });

  it('answers 404 with the image key for an image outside the job', async () => {
    const { service } = setup(null);

    await expect(service.readForRunner('runner-1', 'job-1', '3', 'img-1'))
      .rejects.toMatchObject({ prefix: 'threads.imageNotFound' });
  });

  it('answers 410 for an expired image without reading its bytes', async () => {
    const { service, store } = setup({ storageKey: 'thread-images/img-1', expiredAt: new Date('2026-10-01T00:00:00.000Z') });

    await expect(service.readForRunner('runner-1', 'job-1', '3', 'img-1'))
      .rejects.toMatchObject({ status: 410, prefix: 'threads.imageExpired' });
    expect(store.get).not.toHaveBeenCalled();
  });
});
