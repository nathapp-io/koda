import type { OutboxEventInput, OutboxService } from '@nathapp/nestjs-outbox';
import { FLEET_MISSION_NOTICE, parseMissionNoticePayload } from '../../notifications/fleet/fleet-notification-events';
import type { TrackedNotice } from '../../notifications/fleet/mission-notice-tracker.service';
import type { MissionRecord } from './domain/mission.domain';
import { FLEET_MISSION_CHECKPOINT } from './mission-checkpoint-event';
import { MissionNotices } from './mission-notices';

const mission = (over: Partial<MissionRecord> = {}): MissionRecord => ({
  id: 'm1', projectId: 'p1', repoId: 'r1', name: 'demo', branch: 'mission/demo', planPath: 'docs/plan.md', planThreadId: null, planThreadVersion: null, planSha256: null, planBaseSha: null, branchReadyAt: null, model: 'x/y',
  reviewModel: null, mergeAllowed: false,
  costCapUsd: '5.0000', maxPhases: 50, phaseTimeoutSec: 3600, protectedPaths: ['.gitlab/**'], state: 'RUNNING',
  stopReason: null, stopDetail: null, spentUsd: '0.0000', createdByType: 'USER', createdById: 'u1',
  approvalRequestId: 'a1', ...over,
});

function harness() {
  const outbox = { record: vi.fn(async (_event: OutboxEventInput): Promise<void> => undefined) };
  const tracker = {
    open: vi.fn(async (_notice: TrackedNotice): Promise<void> => undefined),
    closeOver: vi.fn(async (_missionId: string, _facts: unknown, _now: Date): Promise<number> => 0),
  };
  const item = (id: string, answer: string | null) => ({
    id, missionId: 'm1', phaseId: 'ph1', kind: 'question' as const, text: 'Which?', answer,
    answeredById: null, deliveredPhase: null,
  });
  const repo = {
    findById: vi.fn(async () => mission()),
    items: vi.fn(async () => [item('i1', '8080'), item('i2', null)]),
  };
  const notices = new MissionNotices(outbox as unknown as OutboxService, tracker as never, repo as never);
  const events = () => outbox.record.mock.calls.map(([event]) => event);
  return { notices, outbox, tracker, repo, events };
}

describe('MissionNotices', () => {
  it('AC-1: records one fleet_mission_notice a parser accepts, with the mission, its approval request and its creator', async () => {
    const h = harness();
    await h.notices.record(
      mission({ approvalRequestId: 'a1', createdByType: 'AGENT', createdById: 'ag9' }),
      { kind: 'paused', reason: 'waiting_for_answers', detail: 'ask them' },
    );
    expect(h.events()).toHaveLength(1);
    expect(h.events()[0].type).toBe(FLEET_MISSION_NOTICE);
    const payload = parseMissionNoticePayload(h.events()[0].payload);
    expect(payload).toMatchObject({
      missionId: 'm1', projectId: 'p1', mission: 'demo', approvalRequestId: 'a1',
      creatorType: 'AGENT', creatorId: 'ag9', notice: { kind: 'paused', reason: 'waiting_for_answers', detail: 'ask them' },
    });
    expect(typeof payload?.noticeId).toBe('string');
    expect(h.events()[0].metadata).toEqual({ projectId: 'p1', eventId: payload?.noticeId });
  });

  it('AC-2: gives two paused notices two different noticeIds', async () => {
    const h = harness();
    await h.notices.record(mission(), { kind: 'paused', reason: 'waiting_for_answers', detail: null });
    await h.notices.record(mission(), { kind: 'paused', reason: 'waiting_for_answers', detail: null });
    const ids = h.events().map((event) => parseMissionNoticePayload(event.payload)?.noticeId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
    expect(h.events().map((event) => event.metadata?.['eventId'])).toEqual(ids);
  });

  it('AC-15: emits a distinct budget notice when the mission cap is raised', async () => {
    const h = harness();
    await h.notices.record(mission({ costCapUsd: '3.0000' }), { kind: 'budget', spentUsd: '2.4000', costCapUsd: '3.0000' });
    await h.notices.record(mission({ costCapUsd: '10.0000' }), { kind: 'budget', spentUsd: '8.0000', costCapUsd: '10.0000' });
    expect(h.events().map((event) => parseMissionNoticePayload(event.payload)?.noticeId))
      .toEqual(['m1:budget:3.0000', 'm1:budget:10.0000']);
  });

  it('AC-3: names a budget notice by mission and cap', async () => {
    const h = harness();
    await h.notices.record(mission(), { kind: 'budget', spentUsd: '2.4000', costCapUsd: '3.0000' });
    expect(parseMissionNoticePayload(h.events()[0].payload)).toMatchObject({
      noticeId: 'm1:budget:5.0000',
      notice: { kind: 'budget', spentUsd: '2.4000', costCapUsd: '3.0000' },
    });
    expect(h.events()[0].metadata).toEqual({ projectId: 'p1', eventId: 'm1:budget:5.0000' });
  });

  it('AC-5: opens a row for items with its item ids, and for paused and budget with none', async () => {
    const h = harness();
    await h.notices.record(mission(), { kind: 'items', count: 2, text: 'two items' }, ['i1', 'i2']);
    await h.notices.record(mission(), { kind: 'paused', reason: 'waiting_for_answers', detail: null });
    await h.notices.record(mission(), { kind: 'budget', spentUsd: '2.4000', costCapUsd: '5.0000' });
    const noticeIds = h.events().map((event) => parseMissionNoticePayload(event.payload)?.noticeId);
    expect(noticeIds[2]).toBe('m1:budget:5.0000');
    expect(h.tracker.open.mock.calls.map(([notice]) => notice)).toEqual([
      { id: noticeIds[0], missionId: 'm1', kind: 'items', itemIds: ['i1', 'i2'] },
      { id: noticeIds[1], missionId: 'm1', kind: 'paused', itemIds: [] },
      { id: noticeIds[2], missionId: 'm1', kind: 'budget', itemIds: [] },
    ]);
  });

  it('AC-6: opens no row for the news notices stopped, completed, merged and to_merge', async () => {
    const h = harness();
    await h.notices.record(mission(), { kind: 'stopped', reason: 'red_phases', detail: null });
    await h.notices.record(mission(), { kind: 'completed' });
    await h.notices.record(mission(), { kind: 'merged', prNumber: 4 });
    await h.notices.record(mission(), { kind: 'to_merge', prNumber: 4, reason: null });
    expect(h.events()).toHaveLength(4);
    expect(h.tracker.open).not.toHaveBeenCalled();
    // Positive control: the same path opens a row for a notice that can clear, so absence above is the rule.
    await h.notices.record(mission(), { kind: 'paused', reason: 'budget', detail: null });
    expect(h.tracker.open.mock.calls.map(([notice]) => notice.kind)).toEqual(['paused']);
  });

  it('US-004: closeOver reads the mission state and its open items, and hands them to the tracker', async () => {
    const h = harness();
    const now = new Date('2027-03-01T00:00:00.000Z');

    await h.notices.closeOver('m1', now);

    expect(h.repo.findById).toHaveBeenCalledWith('m1');
    expect(h.tracker.closeOver).toHaveBeenCalledWith('m1', { state: 'RUNNING', openItemIds: ['i2'] }, now);
  });

  it('US-004: closeOver answers nothing when the mission is gone, and closes nothing', async () => {
    const h = harness();
    h.repo.findById.mockResolvedValue(null);

    await expect(h.notices.closeOver('m1', new Date())).resolves.toBeUndefined();

    expect(h.tracker.closeOver).not.toHaveBeenCalled();
  });

  it('US-006: checkpointEnded records one fleet_mission_checkpoint named by the checkpoint', async () => {
    const h = harness();
    await h.notices.checkpointEnded(mission({ projectId: 'p9' }), 'cp7');
    expect(h.events()).toHaveLength(1);
    expect(h.events()[0].type).toBe(FLEET_MISSION_CHECKPOINT);
    expect(h.events()[0].payload).toEqual({ checkpointId: 'cp7', missionId: 'm1', projectId: 'p9' });
    expect(h.events()[0].metadata).toEqual({ projectId: 'p9', eventId: 'cp7' });
    expect(h.tracker.open).not.toHaveBeenCalled();
  });
});
