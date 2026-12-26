import { Logger } from '@nestjs/common';
import { currentActor } from '../../action-context/action-context';
import { FanOutPublisher } from '../../outbox/fan-out-publisher';
import { CiSyncSubscriber } from './ci-sync.subscriber';
import type { CiTargetReconciler } from './ci-target.reconciler';

describe('CiSyncSubscriber', () => {
  const setup = (reconcile: (targetId: string) => Promise<void>) => {
    const registry = new FanOutPublisher({ recordLastError: vi.fn() });
    const subscriber = new CiSyncSubscriber(registry, { reconcile } as unknown as CiTargetReconciler);
    subscriber.onModuleInit();
    const [handler] = registry.getHandlers('secret_ci_sync');
    return handler;
  };

  afterEach(() => vi.restoreAllMocks());

  it('reconciles the target of the event as the system', async () => {
    const seen: unknown[] = [];
    const handler = setup(async (targetId) => { seen.push(targetId, currentActor()); });

    await handler({ targetId: 't-1' });

    expect(seen).toEqual(['t-1', { type: 'SYSTEM', id: 'secret' }]);
  });

  it('rejects when the reconciler does, so the outbox retries', async () => {
    const handler = setup(async () => { throw new Error('provider_error'); });

    await expect(handler({ targetId: 't-1' })).rejects.toThrow('provider_error');
  });

  it('skips a payload that names no target', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const reconcile = vi.fn(async () => undefined);
    const handler = setup(reconcile);

    await handler({ nothing: true });

    expect(reconcile).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
