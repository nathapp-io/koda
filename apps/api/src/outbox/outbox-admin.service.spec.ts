import { HttpException, HttpStatus } from '@nestjs/common';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import { OutboxStatus } from '@nathapp/nestjs-outbox';
import { OutboxAdminService } from './outbox-admin.service';

describe('OutboxAdminService', () => {
  const repo = {
    findByStatus: vi.fn().mockResolvedValue([]),
    countByStatus: vi.fn().mockResolvedValue(0),
    findById: vi.fn(),
    resetForRetry: vi.fn().mockResolvedValue(1),
  };
  const record = vi.fn(async (_entry: unknown) => undefined);
  const audited = vi.fn(async <T>(fn: () => Promise<T>, entriesOf: (result: T) => unknown) => {
    const result = await fn();
    const entries = entriesOf(result);
    for (const entry of Array.isArray(entries) ? entries : [entries]) {
      if (entry) await record(entry);
    }
    return result;
  });
  const audit = { audited, record } as never;
  const service = new OutboxAdminService(repo as never, audit);

  beforeEach(() => vi.clearAllMocks());

  it('lists pending events by default, 100 at most, with a real total', async () => {
    repo.countByStatus.mockResolvedValueOnce(3);

    const page = await service.list();

    expect(repo.findByStatus).toHaveBeenCalledWith(OutboxStatus.PENDING, 100);
    expect(repo.countByStatus).toHaveBeenCalledWith(OutboxStatus.PENDING);
    expect(page).toEqual({ items: [], total: 3 });
  });

  it('lists the requested status with its total', async () => {
    await service.list(OutboxStatus.DEAD);
    expect(repo.findByStatus).toHaveBeenCalledWith(OutboxStatus.DEAD, 100);
    expect(repo.countByStatus).toHaveBeenCalledWith(OutboxStatus.DEAD);
  });

  it.each([OutboxStatus.DEAD, OutboxStatus.PENDING])('retries a %s event', async (status) => {
    repo.findById.mockResolvedValue({ id: 'e1', status });
    await service.retry('e1');
    expect(repo.resetForRetry).toHaveBeenCalledWith('e1', expect.any(Date));
  });

  it('404s an unknown event', async () => {
    repo.findById.mockResolvedValue(null);
    await expect(service.retry('missing')).rejects.toBeInstanceOf(NotFoundAppException);
    expect(repo.resetForRetry).not.toHaveBeenCalled();
  });

  it.each([OutboxStatus.PROCESSING, OutboxStatus.PUBLISHED])('409s a %s event (no double delivery)', async (status) => {
    repo.findById.mockResolvedValue({ id: 'e1', status });
    const result = service.retry('e1');
    await expect(result).rejects.toBeInstanceOf(HttpException);
    await expect(result).rejects.toMatchObject({ status: HttpStatus.CONFLICT });
    expect(repo.resetForRetry).not.toHaveBeenCalled();
  });

  it('US-003 AC15: 409s on a zero-row reset without recording', async () => {
    repo.findById.mockResolvedValue({ id: 'e1', type: 'ticket_event', projectId: 'p1', status: OutboxStatus.DEAD });
    repo.resetForRetry.mockResolvedValueOnce(0);
    await expect(service.retry('e1')).rejects.toMatchObject({ status: HttpStatus.CONFLICT });
    expect(audited).toHaveBeenCalledTimes(1);
    expect(record).not.toHaveBeenCalled();
  });
});
