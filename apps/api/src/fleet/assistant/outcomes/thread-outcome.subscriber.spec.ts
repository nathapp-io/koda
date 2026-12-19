import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { createMock } from '@golevelup/ts-vitest';
import type { ITransactionManager } from '@nathapp/nestjs-data';
import type { PermissionService } from '../../../permissions/permission.service';
import { FanOutPublisher } from '../../../outbox/fan-out-publisher';
import { ThreadEventBus } from '../../../live/thread-event-bus';
import { FLEET_THREAD_OUTCOME, THREAD_WAKE_TEXT, type ThreadOutcomePayload } from '../../common/thread-outcome-events';
import { THREAD_QUEUED_INPUT_LIMIT } from '../../threads/thread-send-rules';
import { THREAD_WAITING_CHECK, type ThreadWaitingCheckEvent } from '../../threads/thread-waiting-check.event';
import type { ThreadOutcomeRecord, ThreadOutcomeRepository, ThreadWakeState } from './thread-outcome.domain';
import { ThreadOutcomeSubscriber } from './thread-outcome.subscriber';

/**
 * thread-pipeline-awareness US-005: the subscriber turns one `fleet_thread_outcome` event into a durable transcript
 * note plus its ledger row, in one transaction, and publishes the thread frames only after that transaction
 * committed. The unit fakes pin the transaction shape, the two skip rules (deleted thread, redelivery), the
 * malformed-payload guard and the error contract the outbox relay retries on; the PostgreSQL suite
 * (`test/integration/fleet/thread-job-outcome.integration.spec.ts`) pins the same facts through `FanOutPublisher`.
 *
 * US-007 adds the wake branch: a `wake: true` event also asks for a turn, inserting one `origin: 'wake'` waiting
 * message as the event's requester when the thread may be woken, and emitting `THREAD_WAITING_CHECK` after the
 * commit the waiting path (`ThreadWaitingListener` -> `ThreadsService.startWaitingTurn`) reads.
 */
describe('ThreadOutcomeSubscriber', () => {
  const payload: ThreadOutcomePayload = {
    eventId: 'j1:3:thread',
    threadId: 't1',
    projectId: 'p1',
    note: 'Job j1 (RUN f in acme/app) ended FAILED, reason "checkout: no prd.json at ref". Cost $0.',
    wake: false,
    requester: { type: 'USER', id: 'u1' },
  };
  /** The same event asking for the turn (US-007): the note is written either way, the wake is the branch. */
  const wakePayload = (over: Partial<ThreadOutcomePayload> = {}): ThreadOutcomePayload => ({ ...payload, wake: true, ...over });
  let outcomes: ReturnType<typeof createMock<ThreadOutcomeRepository>>;
  let bus: ThreadEventBus;
  let emitter: EventEmitter2;
  let publisher: FanOutPublisher;
  let tx: ReturnType<typeof createMock<ITransactionManager>>;
  let permissions: ReturnType<typeof createMock<PermissionService>>;
  let inTransaction: boolean;
  let ledger: ThreadOutcomeRecord;

  beforeEach(() => {
    outcomes = createMock<ThreadOutcomeRepository>();
    permissions = createMock<PermissionService>({ effectiveKeys: vi.fn(async () => new Set(['thread.message.send'])) });
    bus = new ThreadEventBus();
    emitter = new EventEmitter2();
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
    outcomes.wakeState.mockResolvedValue({
      status: 'ACTIVE', wakePending: false, queuedInput: 0, kind: 'PROJECT', projectId: 'thread-project',
      createdById: 'u1', createdByType: 'USER',
    });
    outcomes.insertWakeMessage.mockResolvedValue('m2');
    new ThreadOutcomeSubscriber(publisher, outcomes, tx, bus, emitter, permissions).onModuleInit();
  });

  const record = (p: unknown) => ({ id: 'e1', type: FLEET_THREAD_OUTCOME, payload: p });
  // FanOutPublisher uses only these record fields; use its public argument type to include library defaults.
  const publish = (p: unknown) => publisher.publish(record(p) as Parameters<FanOutPublisher['publish']>[0]);

  /** Records what the bus and `THREAD_WAITING_CHECK` receive, in the order they receive it. */
  const trace = (): { order: string[]; checks: ThreadWaitingCheckEvent[] } => {
    const order: string[] = [];
    const checks: ThreadWaitingCheckEvent[] = [];
    bus.subscribe('t1', (frame) => {
      expect(inTransaction).toBe(false);
      order.push(frame.type === 'message' ? `message:${frame.messageId}` : frame.type);
    });
    emitter.on(THREAD_WAITING_CHECK, (event: ThreadWaitingCheckEvent) => {
      expect(inTransaction).toBe(false);
      order.push('waiting-check');
      checks.push(event);
    });
    return { order, checks };
  };

  const wakeState = (state: Partial<ThreadWakeState>): void => {
    outcomes.wakeState.mockResolvedValue({
      status: 'ACTIVE', wakePending: false, queuedInput: 0, kind: 'PROJECT', projectId: 'thread-project',
      createdById: 'u1', createdByType: 'USER', ...state,
    });
  };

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

  it('US-007 AC-1: a wake payload inserts one wake message named by the ledger row, in the same transaction', async () => {
    outcomes.insertWakeMessage.mockImplementation(async () => {
      expect(inTransaction).toBe(true);
      // The ledger row exists before the message that names it, and the thread lock is already held.
      expect(outcomes.insertOutcome).toHaveBeenCalledTimes(1);
      expect(outcomes.lockThread).toHaveBeenCalledWith('t1');
      return 'm2';
    });

    await publish(wakePayload());

    expect(outcomes.insertWakeMessage).toHaveBeenCalledExactlyOnceWith({
      threadId: 't1', clientMessageId: `wake-${ledger.id}`, content: THREAD_WAKE_TEXT,
      authorUserId: 'u1', authorType: 'USER',
    });
  });

  it('US-007 AC-2: the wake message is authored by the payload requester, an agent requester included', async () => {
    await publish(wakePayload({ requester: { type: 'AGENT', id: 'a9' } }));
    expect(outcomes.insertWakeMessage).toHaveBeenLastCalledWith(expect.objectContaining({ authorUserId: 'a9', authorType: 'AGENT' }));

    await publish(wakePayload({ requester: { type: 'USER', id: 'u7' } }));
    expect(outcomes.insertWakeMessage).toHaveBeenLastCalledWith(expect.objectContaining({ authorUserId: 'u7', authorType: 'USER' }));
    // The note itself is the event's, never the requester's: only the wake message carries an author.
    expect(outcomes.insertSystemNote).toHaveBeenNthCalledWith(1, 't1', payload.note);
  });

  it('AC-7: the registered handler inserts a non-creator wake with the requester as author when they hold full send', async () => {
    const requester = { type: 'AGENT' as const, id: 'agent-2' };
    wakeState({ createdById: 'u1', createdByType: 'USER', projectId: 'actual-project' });
    permissions.effectiveKeys.mockResolvedValue(new Set(['thread.message.send']));

    await publish(wakePayload({ requester, projectId: 'event-project' }));

    expect(outcomes.insertWakeMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ authorUserId: requester.id, authorType: requester.type }));
    expect(permissions.effectiveKeys).toHaveBeenCalledExactlyOnceWith(requester, { projectId: 'actual-project' });
  });

  it('AC-8/AC-9: own-send only denies wake but keeps note and outcome writes', async () => {
    wakeState({ createdById: 'u2', createdByType: 'USER' });
    permissions.effectiveKeys.mockResolvedValue(new Set(['thread.message.send.own']));

    await publish(wakePayload({ requester: { type: 'USER', id: 'u1' } }));

    expect(outcomes.insertWakeMessage).not.toHaveBeenCalled();
    expect(outcomes.insertSystemNote).toHaveBeenCalledExactlyOnceWith('t1', payload.note);
    expect(outcomes.insertOutcome).toHaveBeenCalledTimes(1);
  });

  it('AC-10: creator fast path inserts wake without reading effective keys', async () => {
    await publish(wakePayload());

    expect(outcomes.insertWakeMessage).toHaveBeenCalledTimes(1);
    expect(permissions.effectiveKeys).not.toHaveBeenCalled();
  });

  it('AC-11: non-creator keys are read in the thread project, not the event project', async () => {
    wakeState({ createdById: 'u2', createdByType: 'USER', projectId: 'thread-project' });
    permissions.effectiveKeys.mockResolvedValue(new Set(['thread.message.send']));
    const requester = { type: 'USER' as const, id: 'u1' };

    await publish(wakePayload({ requester, projectId: 'event-project' }));

    expect(permissions.effectiveKeys).toHaveBeenCalledExactlyOnceWith(requester, { projectId: 'thread-project' });
  });

  it('US-007 AC-3: after the commit the note and wake frames go out, then one THREAD_WAITING_CHECK', async () => {
    const { order, checks } = trace();

    await publish(wakePayload());

    expect(order).toEqual(['message:m1', 'message:m2', 'thread', 'waiting-check']);
    expect(checks).toEqual([{ threadId: 't1' }]);
  });

  it('US-007 AC-4: a wake: false payload inserts no wake message and emits no THREAD_WAITING_CHECK', async () => {
    const { order, checks } = trace();

    await publish(payload);

    expect(outcomes.wakeState).not.toHaveBeenCalled();
    expect(outcomes.insertWakeMessage).not.toHaveBeenCalled();
    expect(order).toEqual(['message:m1', 'thread']);
    expect(checks).toEqual([]);

    // The control: the same event asking for the turn wakes the thread in the same fake, so the silence above was
    // the flag's own answer and not a wake branch that never ran.
    await publish(wakePayload({ eventId: 'j2:1:thread' }));
    expect(outcomes.insertWakeMessage).toHaveBeenCalledTimes(1);
    expect(checks).toEqual([{ threadId: 't1' }]);
  });

  it.each([
    ['AC-5', { status: 'ARCHIVED' }, 'the thread is archived'],
    ['AC-6', { wakePending: true }, 'a wake message already waits'],
    ['AC-7', { queuedInput: THREAD_QUEUED_INPUT_LIMIT }, 'the queued input is full'],
  ] as const)('US-007 %s: %s writes the note and ledger row and inserts no wake message', async (_ac, state, _why) => {
    wakeState(state);
    const { order, checks } = trace();

    await publish(wakePayload());

    expect(outcomes.wakeState).toHaveBeenCalledWith('t1');
    expect(outcomes.insertSystemNote).toHaveBeenCalledExactlyOnceWith('t1', payload.note);
    expect(outcomes.insertOutcome).toHaveBeenCalledExactlyOnceWith({
      threadId: 't1', eventId: payload.eventId, content: payload.note, wake: true, noteMessageId: 'm1',
    });
    expect(outcomes.insertWakeMessage).not.toHaveBeenCalled();
    // No wake means no turn to ask for: the note waits for the next message a person or an agent sends.
    expect(order).toEqual(['message:m1', 'thread']);
    expect(checks).toEqual([]);
  });

  it('US-007 AC-7: one queued message below the limit still wakes the thread', async () => {
    wakeState({ queuedInput: THREAD_QUEUED_INPUT_LIMIT - 1 });
    const { checks } = trace();

    await publish(wakePayload());

    expect(outcomes.insertWakeMessage).toHaveBeenCalledTimes(1);
    expect(checks).toEqual([{ threadId: 't1' }]);
  });

  it('US-007 AC-8: a redelivered wake payload writes no wake message and asks for no turn', async () => {
    outcomes.findByEventId.mockResolvedValue({ ...ledger, wake: true });
    const { order, checks } = trace();

    await publish(wakePayload());

    expect(outcomes.wakeState).not.toHaveBeenCalled();
    expect(outcomes.insertWakeMessage).not.toHaveBeenCalled();
    expect(order).toEqual([]);
    expect(checks).toEqual([]);

    // The control: the same payload on a first delivery does wake the thread and ask for its turn once.
    outcomes.findByEventId.mockResolvedValue(null);
    await publish(wakePayload());
    expect(outcomes.insertWakeMessage).toHaveBeenCalledTimes(1);
    expect(checks).toEqual([{ threadId: 't1' }]);
  });

  it('US-007: a failing waiting-check listener is logged and never fails the event that committed', async () => {
    const error = vi.spyOn(Logger.prototype, 'error');
    error.mockClear();
    emitter.on(THREAD_WAITING_CHECK, () => { throw new Error('listener down'); });

    await expect(publish(wakePayload())).resolves.toBeUndefined();

    expect(outcomes.insertWakeMessage).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith('thread t1 waiting check listener failed: listener down');
  });
});
