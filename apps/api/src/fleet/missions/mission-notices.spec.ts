import type { OutboxEventInput, OutboxService } from '@nathapp/nestjs-outbox';
import { FLEET_MISSION_NOTICE, parseMissionNoticePayload } from '../../notifications/fleet/fleet-notification-events';
import type { MissionRecord } from './domain/mission.domain';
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
  const notices = new MissionNotices(outbox as unknown as OutboxService);
  const events = () => outbox.record.mock.calls.map(([event]) => event);
  return { notices, outbox, events };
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
});
