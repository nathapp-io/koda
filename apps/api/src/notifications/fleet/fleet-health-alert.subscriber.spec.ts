import { Logger } from '@nestjs/common';
import { FanOutPublisher } from '../../outbox/fan-out-publisher';
import { noopLastErrors, outboxRecord } from '../../../test/helpers/outbox-record';
import { FleetHealthAlertSubscriber } from './fleet-health-alert.subscriber';

describe('FleetHealthAlertSubscriber (S4a §2.4)', () => {
  const writer = { deliver: vi.fn(async () => 1) };
  const eligibility = { findGlobalAdminIds: vi.fn(async () => ['a1']) };
  const alerts = { isClosed: vi.fn(async () => false) };
  const notifications = { resolveBySource: vi.fn(async () => 1) };
  const tx = { run: vi.fn(async (fn: () => Promise<unknown>) => fn()) };
  let subscriber: FleetHealthAlertSubscriber;
  let registry: FanOutPublisher;

  beforeEach(() => {
    registry = new FanOutPublisher(noopLastErrors);
    alerts.isClosed.mockReset().mockResolvedValue(false);
    subscriber = new FleetHealthAlertSubscriber(registry, eligibility as never, writer as never, alerts as never, notifications as never, tx as never);
    subscriber.onModuleInit();
  });
  afterEach(() => vi.clearAllMocks());

  it('delivers the alert to every global admin', async () => {
    await registry.publish(outboxRecord('fleet_health_alert', { alertId: 'al1', kind: 'runner_offline', runner: 'wk-mac', provider: null, expiresAt: null }));
    expect(writer.deliver).toHaveBeenCalledWith([expect.objectContaining({ userId: 'a1', kind: 'runner_offline', sourceId: 'al1', projectId: null })]);
  });

  it('AC-9: reconciles a closed alert after delivery in one transaction', async () => {
    const order: string[] = [];
    writer.deliver.mockImplementationOnce(async () => { order.push('delivered'); return 1; });
    tx.run.mockImplementationOnce(async (fn) => { order.push('tx:start'); const result = await fn(); order.push('tx:end'); return result; });
    alerts.isClosed.mockImplementationOnce(async () => { order.push('isClosed'); return true; });
    notifications.resolveBySource.mockImplementationOnce(async () => { order.push('resolve'); return 1; });
    await subscriber.handle({ alertId: 'a1', kind: 'runner_offline', runner: 'wk-mac', provider: null, expiresAt: null });
    expect(alerts.isClosed).toHaveBeenCalledExactlyOnceWith('a1');
    expect(notifications.resolveBySource).toHaveBeenCalledExactlyOnceWith('fleet_health_alert', ['a1'], expect.any(Date));
    expect(tx.run).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['delivered', 'tx:start', 'isClosed', 'resolve', 'tx:end']);
  });

  it('AC-10: checks an open alert but does not resolve it', async () => {
    await subscriber.handle({ alertId: 'a1', kind: 'runner_offline', runner: 'wk-mac', provider: null, expiresAt: null });
    expect(writer.deliver).toHaveBeenCalledTimes(1);
    expect(alerts.isClosed).toHaveBeenCalledExactlyOnceWith('a1');
    expect(tx.run).toHaveBeenCalledTimes(1);
    expect(notifications.resolveBySource).not.toHaveBeenCalled();
  });

  it('skips a malformed payload without retrying', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await expect(registry.publish(outboxRecord('fleet_health_alert', { alertId: 'al1', kind: 'nope' }))).resolves.toBeUndefined();
    expect(writer.deliver).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
