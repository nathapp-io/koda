import { FanOutPublisher } from '../../outbox/fan-out-publisher';
import { NotificationWriter } from '../notification-writer';
import { FleetNotificationReader } from './fleet-notification.reader';
import { FleetMissionNoticeSubscriber } from './fleet-mission-notice.subscriber';
import { FLEET_MISSION_NOTICE, parseMissionNoticePayload, type FleetMissionNoticePayload } from './fleet-notification-events';
import { missionNoticeDraft } from './fleet-notification-drafts';

const base = { noticeId: 'n1', missionId: 'm1', projectId: 'p1', mission: 'demo', approvalRequestId: 'a1', creatorType: 'USER' as const, creatorId: 'u1' };
const notices = [
  { kind: 'items', count: 2, text: 'two items' },
  { kind: 'paused', reason: 'checkpoint_failed', detail: 'ci did not finish' },
  { kind: 'stopped', reason: 'red_phases', detail: null },
  { kind: 'completed' }, { kind: 'merged', prNumber: 7 }, { kind: 'to_merge', prNumber: 7, reason: null },
  { kind: 'budget', spentUsd: '4.1000', costCapUsd: '5.0000' },
] as const;
const payload = (notice: FleetMissionNoticePayload['notice'], extra = {}) => ({ ...base, ...extra, notice });

describe('mission notice contract', () => {
  it('AC-1: parses each valid notice kind', () => {
    for (const notice of notices) expect(parseMissionNoticePayload(payload(notice))).toEqual(payload(notice));
  });
  it('AC-2: rejects missing nullable reason and detail fields', () => {
    expect(parseMissionNoticePayload(payload({ kind: 'paused', detail: 'detail' } as never))).toBeNull();
    expect(parseMissionNoticePayload(payload({ kind: 'paused', reason: 'reason' } as never))).toBeNull();
    expect(parseMissionNoticePayload(payload({ kind: 'stopped', detail: 'detail' } as never))).toBeNull();
    expect(parseMissionNoticePayload(payload({ kind: 'stopped', reason: 'reason' } as never))).toBeNull();
    expect(parseMissionNoticePayload(payload({ kind: 'to_merge', prNumber: 7 } as never))).toBeNull();
    const inheritedPause = Object.assign(Object.create({ reason: 'reason', detail: 'detail' }) as object, { kind: 'paused' });
    expect(parseMissionNoticePayload(payload(inheritedPause as never))).toBeNull();
  });

  it('AC-2: rejects unknown kinds and malformed required fields', () => {
    expect(parseMissionNoticePayload(payload({ kind: 'other' } as never))).toBeNull();
    const { noticeId: _, ...missing } = payload(notices[0]);
    expect(parseMissionNoticePayload(missing)).toBeNull();
    expect(parseMissionNoticePayload(payload({ kind: 'merged', prNumber: '7' } as never))).toBeNull();
  });
  it('AC-4: creates the items draft with expected delivery identity and body', () => {
    const draft = missionNoticeDraft(payload(notices[0]) as FleetMissionNoticePayload, 'sandbox', 'u1');
    expect(draft).toMatchObject({ kind: 'mission_items', category: 'FLEET_NEEDS_YOU', link: '/sandbox/missions/m1', sourceType: 'fleet_mission', sourceId: 'n1', body: 'two items' });
  });
  it('AC-5: prefers pause detail and retains both params', () => {
    const draft = missionNoticeDraft(payload(notices[1]) as FleetMissionNoticePayload, 'sandbox', 'u1');
    expect(draft.body).toBe('ci did not finish');
    expect(draft.params).toMatchObject({ reason: 'checkpoint_failed', detail: 'ci did not finish' });
  });
  it('AC-6: uses stop reason as body and empty detail param', () => {
    const draft = missionNoticeDraft(payload(notices[2]) as FleetMissionNoticePayload, 'sandbox', 'u1');
    expect(draft.body).toBe('red_phases'); expect(draft.params.detail).toBe('');
  });
  it('AC-7: drafts the to-merge title with no reason body', () => {
    expect(missionNoticeDraft(payload(notices[5]) as FleetMissionNoticePayload, 'sandbox', 'u1')).toMatchObject({ title: 'Mission demo: pull request #7 waits for a person to merge it', body: null });
  });
  it('AC-8: formats budget amounts to two decimal places', () => {
    expect(missionNoticeDraft(payload(notices[6]) as FleetMissionNoticePayload, 'sandbox', 'u1').title).toBe('Mission demo has spent $4.10 of $5.00');
  });
});

describe('FleetMissionNoticeSubscriber', () => {
  const setup = () => {
    const handlers = new Map<string, ((p: unknown) => Promise<void>)[]>();
    const registry = { register: (type: string, handler: (p: unknown) => Promise<void>) => handlers.set(type, [...(handlers.get(type) ?? []), handler]) } as unknown as FanOutPublisher;
    const reader = { projectSlug: vi.fn().mockResolvedValue('sandbox'), approverOf: vi.fn().mockResolvedValue('u2') } as unknown as FleetNotificationReader;
    const writer = { deliver: vi.fn().mockResolvedValue(undefined) } as unknown as NotificationWriter;
    const tracker = { isClosed: vi.fn(async () => false) } as unknown as { isClosed: ReturnType<typeof vi.fn> };
    const notifications = { resolveBySource: vi.fn(async () => 0) } as unknown as { resolveBySource: ReturnType<typeof vi.fn> };
    const tx = { run: vi.fn(async (fn: () => Promise<unknown>) => fn()) };
    const subscriber = new FleetMissionNoticeSubscriber(
      registry, reader, writer, tracker as never, notifications as never, tx as never,
    );
    subscriber.onModuleInit();
    const handler = handlers.get(FLEET_MISSION_NOTICE)?.[0];
    if (!handler) throw new Error('mission notice handler was not registered');
    return { subscriber, reader, writer, tracker, notifications, tx, handler };
  };
  it('AC-9: delivers to creator and approver', async () => {
    const { handler, writer } = setup(); await handler(payload(notices[0]));
    expect(writer.deliver).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ userId: 'u1' }), expect.objectContaining({ userId: 'u2' })]));
    expect(writer.deliver).toHaveBeenCalledTimes(1);
  });
  it('AC-10: deduplicates a creator who approved', async () => {
    const { handler, reader, writer } = setup(); (reader.approverOf as ReturnType<typeof vi.fn>).mockResolvedValue('u1'); await handler(payload(notices[0]));
    expect(writer.deliver).toHaveBeenCalledWith([expect.objectContaining({ userId: 'u1' })]);
  });
  it('AC-11: sends to approver when creator is agent', async () => {
    const { handler, writer } = setup(); await handler(payload(notices[0], { creatorType: 'AGENT' }));
    expect(writer.deliver).toHaveBeenCalledWith([expect.objectContaining({ userId: 'u2' })]);
  });
  it('AC-12: skips malformed payload and resolves', async () => {
    const { handler, writer } = setup(); await expect(handler({})).resolves.toBeUndefined(); expect(writer.deliver).not.toHaveBeenCalled();
  });
  it('AC-13: skips a deleted project', async () => {
    const { handler, reader, writer } = setup(); (reader.projectSlug as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    await handler(payload(notices[0])); expect(writer.deliver).not.toHaveBeenCalled();
  });

  it('US-003: resolves the delivered notification when the notice row is closed', async () => {
    const { handler, tracker, notifications, tx } = setup();
    tracker.isClosed.mockResolvedValue(true);
    await handler(payload(notices[0]));
    expect(tracker.isClosed).toHaveBeenCalledExactlyOnceWith('n1');
    expect(notifications.resolveBySource).toHaveBeenCalledExactlyOnceWith('fleet_mission', ['n1'], expect.any(Date));
    expect(tx.run).toHaveBeenCalledTimes(1);
  });

  it('US-003: leaves the delivered notification as it is when the notice has no row', async () => {
    const { handler, tracker, notifications } = setup();
    await handler(payload(notices[0]));
    expect(tracker.isClosed).toHaveBeenCalledExactlyOnceWith('n1');
    expect(notifications.resolveBySource).not.toHaveBeenCalled();
  });
});
