/**
 * Missions attention US-004 — a mission notice clears when its need is gone, through the routes and the engine.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/missions/mission-notices-clear.integration.spec.ts
 */
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../../src/generated/prisma/client';
import { MissionTicker } from '../../../../src/fleet/missions/mission.ticker';
import { parseMissionNoticePayload } from '../../../../src/notifications/fleet/fleet-notification-events';
import { MissionNoticeTracker } from '../../../../src/notifications/fleet/mission-notice-tracker.service';
import { FanOutPublisher } from '../../../../src/outbox/fan-out-publisher';
import { fixtureDb } from '../../../helpers/action-context';
import { FleetHttpWorld, seedFleetHttpWorld } from '../../../helpers/fleet-fixtures';
import { bootHttpApp, data, resetThrottle } from '../../../helpers/http-app';
import { outboxRecord } from '../../../helpers/outbox-record';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

vi.setConfig({ testTimeout: 20_000 });

/** What a phase job writes as its report (see `readPhaseReport`). */
const output = (report: object): string =>
  `Work done.\n\`\`\`json\n${JSON.stringify({ questions: [], unverified: [], ...report })}\n\`\`\`\n`;

describeIntegration('mission notices clear (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let seq = 0;
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const base = '/api/projects/web/fleet/missions';
  const tick = () => app.get(MissionTicker).tick(new Date());
  const missionRow = (id: string) => db.fleetMission.findUniqueOrThrow({ where: { id } });
  const stateOf = async (id: string) => (await missionRow(id)).state;
  const post = (path: string, payload: object = {}) =>
    request(server()).post(`${base}${path}`).set(auth(world.tokens.dev)).send(payload);

  const newMission = async (state = 'RUNNING'): Promise<string> => {
    seq += 1;
    const row = await db.fleetMission.create({
      data: {
        projectId: world.projectId, repoId: world.repoId, name: `clear-m${seq}`, branch: `mission/clear-m${seq}`,
        planPath: 'docs/plan.md', model: 'deepseek/model', reviewModel: null, costCapUsd: '5', protectedPaths: [],
        state, createdByType: 'USER', createdById: world.ids.dev,
      },
    });
    return row.id;
  };

  /**
   * An open phase whose job already ended with `report`, as a tick leaves it when it reads a job the runner
   * finished: the engine settles the phase on its next pass.
   */
  const seedSettledPhase = async (missionId: string, number: number, report: object) => {
    const job = await db.fleetJob.create({
      data: {
        projectId: world.projectId, repoId: world.repoId, ref: 'refs/heads/trunk', command: 'PHASE',
        feature: 'mission-clear', profiles: [], maxCostUsd: 5, selectorLabels: [], requestedById: world.ids.dev,
        missionId, state: 'COMPLETED',
        phaseResult: {
          outcome: 'green', gates: [{ name: 'test', status: 'passed' }], violations: [], progressed: true,
          output: output(report),
        },
      },
    });
    return db.fleetMissionPhase.create({ data: { missionId, number, attempt: 1, jobId: job.id, unverified: [] } });
  };

  const seedItem = (missionId: string, phaseId: string, text: string, over: { answer?: string } = {}) =>
    db.fleetMissionItem.create({
      data: {
        missionId, phaseId, kind: 'question', text,
        ...(over.answer === undefined
          ? {}
          : { answer: over.answer, answeredById: world.ids.dev }),
      },
    });

  const seedNotification = (noticeId: string, kind: string) => db.notification.create({
    data: {
      userId: world.ids.dev, projectId: world.projectId, category: 'FLEET_NEEDS_YOU', kind,
      title: 'Mission needs you', link: `/web/missions/${noticeId}`, sourceType: 'fleet_mission', sourceId: noticeId,
    },
  });

  const noticesOf = (missionId: string, kind: string) => db.fleetMissionNotice.findMany({
    where: { missionId, kind }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const notificationsOf = (noticeId: string) =>
    db.notification.findMany({ where: { sourceType: 'fleet_mission', sourceId: noticeId } });
  const noteOf = (id: string) => db.notification.findUniqueOrThrow({ where: { id } });

  /** The outbox relay, for the notices this test recorded: `FanOutPublisher.publish` → the fleet subscriber. */
  const deliver = async () => {
    const rows = await db.outboxEvent.findMany({ where: { type: 'fleet_mission_notice' }, orderBy: { createdAt: 'asc' } });
    for (const row of rows) {
      await app.get(FanOutPublisher).publish(outboxRecord(row.type, JSON.parse(row.payload), {
        id: row.id, metadata: { projectId: row.projectId, eventId: row.eventId },
      }));
    }
  };
  /** The notice ids the engine recorded, by the kind of notice they carry. */
  const recordedNoticeIds = async (kind: string): Promise<string[]> => {
    const rows = await db.outboxEvent.findMany({ where: { type: 'fleet_mission_notice' }, orderBy: { createdAt: 'asc' } });
    return rows
      .map((row) => parseMissionNoticePayload(JSON.parse(row.payload)))
      .flatMap((payload) => (payload?.notice.kind === kind ? [payload.noticeId] : []));
  };

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
  }, 120_000);
  afterAll(async () => { await app?.close(); });
  afterEach(() => vi.restoreAllMocks());
  beforeEach(async () => {
    resetThrottle(app);
    await db.fleetCommand.deleteMany();
    await db.fleetJob.deleteMany();
    await db.notification.deleteMany();
    await db.fleetMission.deleteMany();
    await db.outboxEvent.deleteMany();
    await db.approvalDecision.deleteMany();
    await db.approvalRequest.deleteMany();
  });

  /** A mission koda paused for an open question, with its pause and items notices delivered. */
  const pausedForAnAnswer = async () => {
    const missionId = await newMission('RUNNING');
    await seedSettledPhase(missionId, 1, { status: 'blocked', summary: 'stuck', questions: ['Which port?'] });
    await tick();
    expect(await stateOf(missionId)).toBe('PAUSED');
    await deliver();
    return missionId;
  };

  it('AC-1: resume resolves the notification of the pause koda made', async () => {
    const missionId = await pausedForAnAnswer();
    const [paused] = await noticesOf(missionId, 'paused');
    expect(paused).toMatchObject({ closedAt: null });
    expect(await notificationsOf(paused.id)).toEqual([
      expect.objectContaining({ kind: 'mission_paused', resolvedAt: null, readAt: null }),
    ]);

    await post(`/${missionId}/resume`).expect(200);

    expect(await stateOf(missionId)).toBe('RUNNING');
    expect(await db.fleetMissionNotice.findUniqueOrThrow({ where: { id: paused.id } }))
      .toMatchObject({ closedAt: expect.any(Date) });
    expect((await notificationsOf(paused.id))[0])
      .toMatchObject({ resolvedAt: expect.any(Date), readAt: expect.any(Date) });
  });

  it('AC-4: a resume leaves the notification of an open item unresolved', async () => {
    const missionId = await pausedForAnAnswer();
    const [items] = await noticesOf(missionId, 'items');
    const [paused] = await noticesOf(missionId, 'paused');
    expect(await notificationsOf(items.id)).toEqual([
      expect.objectContaining({ kind: 'mission_items', resolvedAt: null, readAt: null }),
    ]);

    await post(`/${missionId}/resume`).expect(200);

    // The resume did reach the notices: the pause it ended is resolved, the item it did not answer is not.
    expect((await notificationsOf(paused.id))[0]).toMatchObject({ resolvedAt: expect.any(Date) });
    expect(await db.fleetMissionNotice.findUniqueOrThrow({ where: { id: items.id } }))
      .toMatchObject({ closedAt: null });
    expect((await notificationsOf(items.id))[0])
      .toMatchObject({ resolvedAt: null, readAt: null });
  });

  it('AC-2: answering one of two items of one notice leaves its notification unresolved, and the second resolves it', async () => {
    const missionId = await newMission('RUNNING');
    const phase = await db.fleetMissionPhase.create({
      data: { missionId, number: 1, attempt: 1, unverified: [] },
    });
    const first = await seedItem(missionId, phase.id, 'Which port?');
    const second = await seedItem(missionId, phase.id, 'Which host?');
    const notice = await db.fleetMissionNotice.create({
      data: { id: 'n-items-two', missionId, kind: 'items', itemIds: [first.id, second.id] },
    });
    const note = await seedNotification(notice.id, 'mission_items');

    await post(`/${missionId}/items/${first.id}/answer`, { answer: '8080' }).expect(200);

    expect(await noteOf(note.id)).toMatchObject({ resolvedAt: null, readAt: null });
    expect(await db.fleetMissionNotice.findUniqueOrThrow({ where: { id: notice.id } }))
      .toMatchObject({ closedAt: null });

    await post(`/${missionId}/items/${second.id}/answer`, { answer: 'db' }).expect(200);

    expect(await noteOf(note.id)).toMatchObject({ resolvedAt: expect.any(Date), readAt: expect.any(Date) });
    expect(await db.fleetMissionNotice.findUniqueOrThrow({ where: { id: notice.id } }))
      .toMatchObject({ closedAt: expect.any(Date) });
  });

  it('AC-3: stopping a paused mission resolves the notifications of the pause, of the item and of the budget', async () => {
    const missionId = await newMission('PAUSED');
    const phase = await db.fleetMissionPhase.create({
      data: { missionId, number: 1, attempt: 1, unverified: [] },
    });
    const open = await seedItem(missionId, phase.id, 'Which port?');
    const paused = await db.fleetMissionNotice.create({
      data: { id: 'n-paused', missionId, kind: 'paused', itemIds: [] },
    });
    const items = await db.fleetMissionNotice.create({
      data: { id: 'n-items', missionId, kind: 'items', itemIds: [open.id] },
    });
    const budget = await db.fleetMissionNotice.create({
      data: { id: `${missionId}:budget:5.0000`, missionId, kind: 'budget', itemIds: [] },
    });
    const notes = await Promise.all([
      seedNotification(paused.id, 'mission_paused'),
      seedNotification(items.id, 'mission_items'),
      seedNotification(budget.id, 'mission_budget'),
    ]);

    await post(`/${missionId}/stop`).expect(200);

    expect(await stateOf(missionId)).toBe('STOPPED');
    for (const note of notes) {
      expect(await noteOf(note.id)).toMatchObject({ resolvedAt: expect.any(Date), readAt: expect.any(Date) });
    }
    expect(await db.fleetMissionNotice.count({ where: { missionId, closedAt: null } })).toBe(0);
  });

  it('AC-5: the tick that completes a mission resolves its budget notification, and the completion one is unresolved', async () => {
    const missionId = await newMission('RUNNING');
    const budget = await db.fleetMissionNotice.create({
      data: { id: `${missionId}:budget:5.0000`, missionId, kind: 'budget', itemIds: [] },
    });
    const budgetNote = await seedNotification(budget.id, 'mission_budget');
    await seedSettledPhase(missionId, 1, { status: 'plan_complete', summary: 'all built' });

    await tick();

    expect(await stateOf(missionId)).toBe('COMPLETED');
    expect(await db.fleetMissionNotice.findUniqueOrThrow({ where: { id: budget.id } }))
      .toMatchObject({ closedAt: expect.any(Date) });
    expect(await noteOf(budgetNote.id)).toMatchObject({ resolvedAt: expect.any(Date), readAt: expect.any(Date) });

    // The completion notice is recorded by the same transaction and delivered after it.
    const [completedId] = await recordedNoticeIds('completed');
    expect(completedId).toEqual(expect.any(String));
    await deliver();
    expect(await notificationsOf(completedId)).toEqual([
      expect.objectContaining({ kind: 'mission_completed', resolvedAt: null }),
    ]);
  });

  it('AC-6: the tick that pauses a mission a second time gives an unresolved notification, while the first is resolved', async () => {
    const missionId = await pausedForAnAnswer();
    const [firstPause] = await noticesOf(missionId, 'paused');
    expect(await notificationsOf(firstPause.id)).toEqual([
      expect.objectContaining({ kind: 'mission_paused', resolvedAt: null }),
    ]);

    await post(`/${missionId}/resume`).expect(200);
    await seedSettledPhase(missionId, 2, { status: 'blocked', summary: 'stuck again', questions: ['Which host?'] });
    await tick();
    await deliver();

    expect(await stateOf(missionId)).toBe('PAUSED');
    const paused = await noticesOf(missionId, 'paused');
    expect(paused).toHaveLength(2);
    const closed = paused.filter((row) => row.closedAt !== null);
    const open = paused.filter((row) => row.closedAt === null);
    expect(closed.map((row) => row.id)).toEqual([firstPause.id]);
    expect(open).toHaveLength(1);
    expect((await notificationsOf(closed[0].id))[0])
      .toMatchObject({ kind: 'mission_paused', resolvedAt: expect.any(Date) });
    expect(await notificationsOf(open[0].id)).toEqual([
      expect.objectContaining({ kind: 'mission_paused', resolvedAt: null, readAt: null }),
    ]);
  });

  it('AC-7: an answer of an item answered before answers 409 and resolves nothing', async () => {
    const missionId = await newMission('PAUSED');
    const phase = await db.fleetMissionPhase.create({
      data: { missionId, number: 1, attempt: 1, unverified: [] },
    });
    const answered = await seedItem(missionId, phase.id, 'Which port?', { answer: '8080' });
    const open = await seedItem(missionId, phase.id, 'Which host?');
    const notice = await db.fleetMissionNotice.create({
      data: { id: 'n-items-409', missionId, kind: 'items', itemIds: [answered.id, open.id] },
    });
    const note = await seedNotification(notice.id, 'mission_items');

    await post(`/${missionId}/items/${answered.id}/answer`, { answer: '9090' }).expect(409);

    expect(await noteOf(note.id)).toMatchObject({ resolvedAt: null, readAt: null });
    expect(await db.fleetMissionNotice.findUniqueOrThrow({ where: { id: notice.id } }))
      .toMatchObject({ closedAt: null });
    expect(await db.fleetMissionItem.findUniqueOrThrow({ where: { id: answered.id } }))
      .toMatchObject({ answer: '8080' });

    // Positive control: the same notice does clear once its last item is answered.
    await post(`/${missionId}/items/${open.id}/answer`, { answer: 'db' }).expect(200);
    expect(await noteOf(note.id)).toMatchObject({ resolvedAt: expect.any(Date) });
  });

  it('AC-10: when the tracker throws during a resume, the mission is still PAUSED', async () => {
    const missionId = await newMission('PAUSED');
    const tracker = app.get(MissionNoticeTracker);
    const spy = vi.spyOn(tracker, 'closeOver').mockRejectedValue(new Error('notice store is down'));

    const failed = await post(`/${missionId}/resume`);

    expect(spy).toHaveBeenCalled();
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect(await stateOf(missionId)).toBe('PAUSED');
    expect(await missionRow(missionId)).toMatchObject({ state: 'PAUSED' });
  });

  it('AC-10 control: the same resume succeeds and runs the tracker once the tracker answers', async () => {
    const missionId = await newMission('PAUSED');
    const tracker = app.get(MissionNoticeTracker);
    const spy = vi.spyOn(tracker, 'closeOver');

    expect(data<{ state: string }>(await post(`/${missionId}/resume`).expect(200)).state).toBe('RUNNING');
    expect(spy).toHaveBeenCalledWith(missionId, expect.objectContaining({ state: 'RUNNING' }), expect.any(Date));
  });
});
