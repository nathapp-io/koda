import { Logger } from '@nestjs/common';
import { createMock } from '@golevelup/ts-vitest';
import type { ITransactionManager } from '@nathapp/nestjs-data';
import { FanOutPublisher } from '../../../outbox/fan-out-publisher';
import { ThreadEventBus } from '../../../live/thread-event-bus';
import { FLEET_THREAD_OUTCOME, type ThreadOutcomePayload } from '../../common/thread-outcome-events';
import type { ThreadOutcomeRecord, ThreadOutcomeRepository } from './thread-outcome.domain';
import { ThreadOutcomeSubscriber } from './thread-outcome.subscriber';

/**
 * thread-pipeline-awareness US-005: the subscriber turns one `fleet_thread_outcome` event into a durable transcript
 * note plus its ledger row, in one transaction, and publishes the thread frames only after that transaction
 * committed. The unit fakes pin the transaction shape, the two skip rules (deleted thread, redelivery), the
 * malformed-payload guard and the error contract the outbox relay retries on; the PostgreSQL suite
 * (`test/integration/fleet/thread-job-outcome.integration.spec.ts`) pins the same facts through `FanOutPublisher`.
 */
describe('ThreadOutcomeSubscriber', () => {
  const payload: ThreadOutcomePayload = {
    eventId: 'j1:3:thread',
    threadId: 't1',
    projectId: 'p1',
    note: 'Job j1 (RUN f in acme/app) ended FAILED: checkout: no prd.json at ref. Cost $0.',
    wake: false,
    requester: { type: 'USER', id: 'u1' },
  };
  let outcomes: ReturnType<typeof createMock<ThreadOutcomeRepository>>;
  let bus: ThreadEventBus;
  let publisher: FanOutPublisher;
  let tx: ReturnType<typeof createMock<ITransactionManager>>;
  let inTransaction: boolean;
  let ledger: ThreadOutcomeRecord;

  beforeEach(() => {
    outcomes = createMock<ThreadOutcomeRepository>();
    bus = new ThreadEventBus();
    publisher = new FanOutPublisher({ recordLastError: vi.fn() });
    inTransaction = false;
    tx = createMock<ITransactionManager>({ run: vi.fn(async (fn) => {
      inTransaction = true;
      try { return await fn(); } finally { inTransaction = false; }
    }) });
    ledger = {
      id: 'o1', threadId: 't1', eventId: payload.eventId, content: payload.note, wake: payload.wake,
      noteMessageId: 'm1', deliveredAt: null, deliveredMessageId: null, createdAt: new Date(),
    };
    outcomes.lockThread.mockResolvedValue(true);
    outcomes.findByEventId.mockResolvedValue(null);
    outcomes.insertSystemNote.mockResolvedValue('m1');
    outcomes.insertOutcome.mockResolvedValue(ledger);
    new ThreadOutcomeSubscriber(publisher, outcomes, tx, bus).onModuleInit();
  });

  const record = (p: unknown) => ({ id: 'e1', type: FLEET_THREAD_OUTCOME, payload: p });
  // FanOutPublisher uses only these record fields; use its public argument type to include library defaults.
  const publish = (p: unknown) => publisher.publish(record(p) as Parameters<FanOutPublisher['publish']>[0]);

  afterEach(() => { vi.restoreAllMocks(); });

  it('AC-3: warns exactly once and writes nothing for a payload the parser rejects', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockClear();

    await publish({ ...payload, note: '' });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('fleet_thread_outcome: malformed payload skipped');
    expect(tx.run).not.toHaveBeenCalled();
    expect(outcomes.lockThread).not.toHaveBeenCalled();
    expect(outcomes.insertSystemNote).not.toHaveBeenCalled();
    expect(outcomes.insertOutcome).not.toHaveBeenCalled();
  });

  it('AC-1: writes the system note and its ledger row in one transaction, then emits message and thread', async () => {
    const frames: unknown[] = [];
    bus.subscribe('t1', (frame) => {
      expect(inTransaction).toBe(false);
      expect(outcomes.insertOutcome).toHaveBeenCalledWith({
        threadId: 't1', eventId: payload.eventId, content: payload.note, wake: false, noteMessageId: 'm1',
      });
      frames.push(frame);
    });
    outcomes.insertSystemNote.mockImplementation(async () => {
      expect(inTransaction).toBe(true);
      expect(outcomes.lockThread).toHaveBeenCalledWith('t1');
      expect(outcomes.findByEventId).toHaveBeenCalledWith(payload.eventId);
      return 'm1';
    });

    await publish(payload);

    expect(outcomes.insertSystemNote).toHaveBeenCalledWith('t1', payload.note);
    expect(frames).toEqual([
      expect.objectContaining({ type: 'message', threadId: 't1', messageId: 'm1' }),
      expect.objectContaining({ type: 'thread', threadId: 't1' }),
    ]);
  });

  it('AC-2: a redelivered event writes nothing and emits no frame', async () => {
    outcomes.findByEventId.mockResolvedValue(ledger);
    const frame = vi.fn();
    bus.subscribe('t1', frame);

    await publish(payload);

    expect(outcomes.insertSystemNote).not.toHaveBeenCalled();
    expect(outcomes.insertOutcome).not.toHaveBeenCalled();
    expect(frame).not.toHaveBeenCalled();
  });

  it('AC-4: a thread that is gone when the lock is taken writes nothing and emits no frame', async () => {
    outcomes.lockThread.mockResolvedValue(false);
    const frame = vi.fn();
    bus.subscribe('t1', frame);

    await publish(payload);

    expect(outcomes.findByEventId).not.toHaveBeenCalled();
    expect(outcomes.insertSystemNote).not.toHaveBeenCalled();
    expect(outcomes.insertOutcome).not.toHaveBeenCalled();
    expect(frame).not.toHaveBeenCalled();
  });

  it('propagates a database failure to the fan-out retry and emits no frame', async () => {
    outcomes.insertOutcome.mockRejectedValue(new Error('database down'));
    const frame = vi.fn();
    bus.subscribe('t1', frame);

    await expect(publish(payload)).rejects.toThrow('database down');

    expect(frame).not.toHaveBeenCalled();
  });
});
