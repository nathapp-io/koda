import { Logger } from '@nestjs/common';
import type { ITransactionManager } from '@nathapp/nestjs-data';
import { currentBookkeepingReason } from '../../action-context/audit-coverage';
import { CiSyncSweeper } from './ci-sync.sweeper';
import type { ICiTargetRepository } from './ci-target.domain';
import type { CiTargetQueue } from './ci-target.queue';

describe('CiSyncSweeper', () => {
  const NOW = new Date('2027-01-01T01:00:00.000Z');
  const left = [{ id: 't-1', repoId: 'repo-1' }];
  let inTransaction = false;
  const txManager = {
    run: async <T>(fn: () => Promise<T>) => {
      inTransaction = true;
      try { return await fn(); } finally { inTransaction = false; }
    },
  } as ITransactionManager;

  const setup = (options: { targets?: typeof left; sweepEnabled?: boolean } = {}) => {
    const listSweepable = vi.fn(async () => options.targets ?? left);
    const queued: unknown[] = [];
    const enqueue = vi.fn(async (targets: unknown) => {
      queued.push({ targets, inTransaction, reason: currentBookkeepingReason() });
    });
    const sweeper = new CiSyncSweeper(
      { listSweepable } as unknown as ICiTargetRepository,
      { enqueue } as unknown as CiTargetQueue,
      txManager,
      { sweepEnabled: options.sweepEnabled ?? true },
    );
    return { sweeper, listSweepable, enqueue, queued };
  };

  afterEach(() => vi.restoreAllMocks());

  it('queues at most 25 targets untouched for 10 minutes, in one transaction', async () => {
    const { sweeper, listSweepable, queued } = setup();

    await expect(sweeper.sweep(NOW)).resolves.toBe(1);

    expect(listSweepable).toHaveBeenCalledWith(new Date('2027-01-01T00:50:00.000Z'), 25);
    expect(queued).toEqual([{ targets: left, inTransaction: true, reason: 'fleet.ci-sync' }]);
  });

  it('queues nothing when nothing was left behind', async () => {
    const { sweeper, enqueue } = setup({ targets: [] });

    await expect(sweeper.sweep(NOW)).resolves.toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('logs only the name of a failure and waits for the next run', async () => {
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { sweeper, listSweepable } = setup();
    listSweepable.mockRejectedValue(new TypeError('row contents'));

    await expect(sweeper.sweep(NOW)).resolves.toBe(0);
    expect(error).toHaveBeenCalledWith('CI sync sweep failed with TypeError');
  });

  it('does not run on its schedule with the fleet sweeps off', async () => {
    const { sweeper, listSweepable } = setup({ sweepEnabled: false });

    await sweeper.scheduledSweep();

    expect(listSweepable).not.toHaveBeenCalled();
  });

  it('runs every 10 minutes', () => {
    expect(Reflect.getMetadata('SCHEDULE_CRON_OPTIONS', CiSyncSweeper.prototype.scheduledSweep))
      .toMatchObject({ cronTime: '*/10 * * * *' });
  });
});
