import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { grantKeys } from '../../../src/approvals/test-helpers/approval-fixtures';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { CHAT_THREAD_REPOSITORY, type ChatThreadRepository } from '../../../src/fleet/threads/domain/chat-thread.domain';
import permissionMessages from '../../../src/i18n/en/permissions.json';
import messages from '../../../src/i18n/en/threads.json';
import { canRunDbTests } from '../../helpers/test-environment';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, resetThrottle } from '../../helpers/http-app';
import { fixtureDb } from '../../helpers/action-context';
import { insertRunner, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { createTestPrismaClient } from '../../helpers/test-prisma';

const describeDb = canRunDbTests() ? describe : describe.skip;

type Who = keyof FleetHttpWorld['tokens'];
type Refusal = 'moveNotNeeded' | 'runnerStillOnline';
type TurnState = 'QUEUED' | 'ASSIGNED' | 'RUNNING';

/**
 * US-019: the move routes' permission rule, their behaviour under two concurrent moves, the queued turn a
 * refused move must keep, and the audit entries Move and Stop write — all at the HTTP/database boundary,
 * over the routes and services US-012 built. Every case drives the booted app (real guards, the approval
 * gate, the action context) and then reads Postgres, so a test can only pass if the transaction wrote
 * what the AC names.
 */
describeDb('thread move permissions, concurrency and audit (HTTP + Postgres)', () => {
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  /** A second connection: a heartbeat or an enable that commits outside the move's transaction and locks. */
  let recoveryDb: PrismaClient;
  /** A third connection: holds a row lock the move must wait on, so the move can be observed mid-transaction. */
  let blockerDb: PrismaClient;
  let world: FleetHttpWorld;
  let config: IFleetConfig;
  let saved: Pick<IFleetConfig, 'threadsEnabled' | 'runnerOfflineSec'>;

  const auth = (who: Who) => ({ Authorization: `Bearer ${world.tokens[who]}` });
  const threadPath = (id: string, workspace = false) => workspace ? `/api/threads/${id}` : `/api/projects/web/threads/${id}`;
  const move = (id: string, who: Who = 'dev', workspace = false) => request(app.getHttpServer())
    .post(`${threadPath(id, workspace)}/move`).set(auth(who)).send({});
  const stop = (id: string, who: Who = 'dev') => request(app.getHttpServer())
    .post(`/api/projects/web/threads/${id}/stop`).set(auth(who)).send({});
  const stored = (id: string) => db.chatThread.findUniqueOrThrow({ where: { id } });
  const jobState = async (id: string | null) => {
    if (id === null) throw new Error('fixture needs a turn job');
    return (await db.fleetJob.findUniqueOrThrow({ where: { id } })).state;
  };
  /** The thread-resource audit rows only: a cancel also writes a `fleet-job` row of its own. */
  const threadEntries = (id: string) => db.auditEntry.findMany({
    where: { resourceType: 'thread', resourceId: id }, orderBy: { createdAt: 'asc' },
  });
  const refusal = (res: request.Response, key: Refusal) => {
    expect(res.body.message).toBe((messages[key] as Record<string, string>)['409']);
  };
  /** A domain authorization refusal, not an authentication or proxy artifact. */
  const forbidden = (res: request.Response) => {
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ ret: 40003, message: permissionMessages['403'] });
  };

  interface SeedOptions {
    owner?: 'dev' | 'viewer';
    workspace?: boolean;
    online?: boolean;
    state?: TurnState;
    action?: string;
    noRunner?: boolean;
  }

  /**
   * A thread pinned to a runner that is offline (default) or online, optionally holding one turn job.
   * `createdById` is the owner the permission cases need: the project route admits a non-creator only
   * with the any-row key, and the workspace route admits nobody else at all.
   */
  async function seed(options: SeedOptions = {}) {
    const owner = options.owner ?? 'dev';
    const runner = await insertRunner(db, {
      createdById: world.ids.root, enabled: true,
      lastSeenAt: options.online ? new Date() : new Date(Date.now() - 600_000), protocolVersion: 4,
    });
    const thread = await db.chatThread.create({ data: {
      projectId: world.projectId, kind: options.workspace ? 'WORKSPACE' : 'REPO',
      repoId: options.workspace ? null : world.repoId, baseRef: options.workspace ? null : 'trunk',
      feature: options.workspace ? null : `move-${randomUUID()}`, title: 'Move me',
      createdById: world.ids[owner], backend: { kind: 'native', model: 'm1' }, skills: [],
      runnerId: options.noRunner ? null : runner.id,
    } });
    let jobId: string | null = null;
    if (options.state) {
      const state = options.state;
      const held = state !== 'QUEUED';
      const job = await db.fleetJob.create({ data: {
        projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'THREAD', feature: `thread-${thread.id}`,
        profiles: [], selectorLabels: [], maxCostUsd: 5, requestedById: world.ids[owner], requestedByType: 'USER',
        state, runnerId: held ? runner.id : null, pinnedRunnerId: runner.id,
        leaseEpoch: 1, firstStartedAt: state === 'RUNNING' ? new Date() : null, threadId: thread.id,
      } });
      jobId = job.id;
      if (state === 'ASSIGNED') await db.fleetCommand.create({ data: {
        runnerId: runner.id, jobId, type: 'ASSIGN', leaseEpoch: 1, payload: {},
      } });
      await db.fleetThreadTurn.create({ data: {
        jobId, threadId: thread.id, action: options.action ?? 'SESSION', instructions: '',
        backend: { kind: 'native', model: 'm1' }, skills: [], resume: true,
      } });
      // A queued turn's own input: a refusal must leave these `pending`, a cancel errors them.
      await db.chatMessage.createMany({ data: [1, 7].map(seq => ({
        threadId: thread.id, seq, jobId, role: 'user', authorUserId: world.ids[owner],
        content: `message ${seq}`, status: 'pending',
      })) });
    }
    return { thread, runner, jobId };
  }

  /** The queued turn's input, still waiting: no cancel and no errored row reached it. */
  async function expectQueuedTurnIntact(threadId: string, jobId: string | null) {
    expect(await jobState(jobId)).toBe('QUEUED');
    const rows = await db.chatMessage.findMany({ where: { threadId }, take: 10 });
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row).toMatchObject({ status: 'pending', errorReason: null });
  }

  /**
   * Waits until the move holds its protective runner-row lock, probed on a separate connection with
   * `FOR UPDATE NOWAIT`: Postgres refuses the lock only while another transaction holds one on that row,
   * and the probe holds nothing when it succeeds. Nothing else in the fixture locks a runner row.
   */
  async function waitForRunnerLock(runnerId: string): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      try {
        await recoveryDb.$queryRaw`SELECT "id" FROM "Runner" WHERE "id" = ${runnerId} FOR UPDATE NOWAIT`;
      } catch (error) {
        // 55P03 lock_not_available, which Prisma may surface as its write-conflict code.
        const code = (error as { code?: unknown }).code;
        if (code === '55P03' || code === 'P2034' || /55P03/.test(String((error as Error).message))) return;
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('the move never took the runner row lock');
  }

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    recoveryDb = createTestPrismaClient();
    blockerDb = createTestPrismaClient();
    config = app.get<IFleetConfig>(FLEET_CFG);
    saved = { threadsEnabled: config.threadsEnabled, runnerOfflineSec: config.runnerOfflineSec };
    config.threadsEnabled = true;
    config.runnerOfflineSec = 90;
    world = await seedFleetHttpWorld(app.getHttpServer(), db);
    // AC-2's principal: `viewer` is a member of `web` and holds no thread key from its role, so the only
    // thread.end-session it can have is the any-row one granted here. Written before its first request,
    // while the effective-key cache is still cold.
    await grantKeys(db, { type: 'USER', id: world.ids.viewer }, ['project.read', 'thread.end-session'], world.projectId);
  }, 60_000);
  beforeEach(() => resetThrottle(app));
  afterAll(async () => {
    try { await app?.close(); }
    finally {
      if (config && saved) Object.assign(config, saved);
      await recoveryDb?.$disconnect();
      await blockerDb?.$disconnect();
    }
  });

  it('AC-1: the project move by a non-creator without the any-row key answers 403 and moves nothing', async () => {
    // `dev` is a developer: its role holds thread.end-session in the own-row form only, and the thread is
    // someone else's, so the row check refuses it. Its own thread moves (AC-9), so the refusal is ownership.
    const { thread, runner } = await seed({ owner: 'viewer' });
    forbidden(await move(thread.id, 'dev'));
    expect(await stored(thread.id)).toMatchObject({ runnerId: runner.id, movedAt: null, movedAfterSeq: null });
    expect(await threadEntries(thread.id)).toEqual([]);
  });

  it('AC-2: the project move by a non-creator holding the any-row key answers 200', async () => {
    const { thread, runner } = await seed({ owner: 'dev' });
    await move(thread.id, 'viewer').expect(200);
    expect(await stored(thread.id)).toMatchObject({ runnerId: null, movedFromRunnerId: runner.id });
  });

  it('AC-3: the workspace move by the creator of an offline-runner thread answers 200', async () => {
    const { thread, runner } = await seed({ workspace: true, owner: 'dev' });
    await move(thread.id, 'dev', true).expect(200);
    expect(await stored(thread.id)).toMatchObject({ runnerId: null, movedFromRunnerId: runner.id });
  });

  it('AC-4: the workspace move by a non-creator answers 403 even with the any-row key', async () => {
    // `root` is the project's owner and holds every project key, thread.end-session included. A workspace
    // thread is creator-private regardless: any-row authority never bypasses that ownership.
    const { thread, runner } = await seed({ workspace: true, owner: 'dev' });
    forbidden(await move(thread.id, 'root', true));
    expect(await stored(thread.id)).toMatchObject({ runnerId: runner.id, movedAt: null, movedAfterSeq: null });
    expect(await threadEntries(thread.id)).toEqual([]);
  });

  it('AC-5: of two moves of the same thread started together, exactly one answers 200', async () => {
    const { thread, runner } = await seed();
    const responses = await Promise.all([move(thread.id), move(thread.id)]);
    expect(responses.map((res) => res.status).sort()).toEqual([200, 409]);
    // The winning move is the one whose state is stored: one move, not two.
    expect(await stored(thread.id)).toMatchObject({ runnerId: null, movedFromRunnerId: runner.id });
    expect(await threadEntries(thread.id)).toEqual([
      expect.objectContaining({ key: 'thread.end-session', summary: 'moved' }),
    ]);
  });

  it('AC-6: the other of those two moves answers 409 threads.moveNotNeeded', async () => {
    const { thread } = await seed();
    const responses = await Promise.all([move(thread.id), move(thread.id)]);
    const [refused] = responses.filter((res) => res.status !== 200);
    expect(refused?.status).toBe(409);
    refusal(refused as request.Response, 'moveNotNeeded');
  });

  it('AC-7: a move refused with threads.runnerStillOnline leaves its QUEUED session turn job QUEUED', async () => {
    const { thread, runner, jobId } = await seed({ online: true, state: 'QUEUED' });
    refusal(await move(thread.id).expect(409), 'runnerStillOnline');
    await expectQueuedTurnIntact(thread.id, jobId);
    // The refusal precedes every write: not the cancel, not the move, not its audit entry.
    expect(await stored(thread.id)).toMatchObject({ runnerId: runner.id, movedAt: null });
    expect(await threadEntries(thread.id)).toEqual([]);
  });

  it('AC-8: a move refused with threads.moveNotNeeded leaves its QUEUED session turn job QUEUED', async () => {
    // The state a returned move leaves behind: the thread carries no runner while an unstarted turn is
    // still queued on it. Move refuses it; the queued turn is not cancelled on the way out.
    const { thread, jobId } = await seed({ state: 'QUEUED', noRunner: true });
    refusal(await move(thread.id).expect(409), 'moveNotNeeded');
    await expectQueuedTurnIntact(thread.id, jobId);
    expect(await threadEntries(thread.id)).toEqual([]);
  });

  it('AC-9: a successful move records an audit entry with key thread.end-session and summary moved', async () => {
    const { thread, runner } = await seed();
    await move(thread.id).expect(200);
    expect(await threadEntries(thread.id)).toEqual([
      expect.objectContaining({ key: 'thread.end-session', resourceId: thread.id, projectId: world.projectId, summary: 'moved' }),
    ]);
    expect((await stored(thread.id)).movedFromRunnerId).toBe(runner.id);
  });

  it('AC-10: a move that cancels a QUEUED turn records that cancel as thread.end-session with the move summary', async () => {
    const { thread, jobId } = await seed({ state: 'QUEUED' });
    await move(thread.id).expect(200);
    expect(await jobState(jobId)).toBe('CANCELLED');
    const entries = await threadEntries(thread.id);
    expect(entries.map((entry) => entry.summary)).toEqual(
      expect.arrayContaining(['move cancelled the queued turn', 'moved']),
    );
    expect(entries).toHaveLength(2);
    expect(entries.map((entry) => entry.key)).toEqual(['thread.end-session', 'thread.end-session']);
  });

  it('AC-11: a Stop that cancels a QUEUED turn still records thread.stop with the stop summary', async () => {
    const { thread, jobId } = await seed({ state: 'QUEUED' });
    await stop(thread.id).expect(200);
    expect(await jobState(jobId)).toBe('CANCELLED');
    expect(await threadEntries(thread.id)).toEqual([
      expect.objectContaining({ key: 'thread.stop', resourceId: thread.id, projectId: world.projectId, summary: 'stop cancelled the queued turn' }),
    ]);
  });

  // D-2 (carried from US-012), first half: the authoritative availability check is the one made under the
  // move's own protection, so a heartbeat that commits before it — even after the read-only preflight said
  // "offline" — refuses the move and the queued turn survives.
  it.each([{ surface: 'project' }, { surface: 'workspace' }] as const)(
    'D-2 ($surface): a runner recovery committed before the authoritative check refuses the move and keeps the queued turn',
    async ({ surface }) => {
      const workspace = surface === 'workspace';
      const { thread, runner, jobId } = await seed({ workspace, state: 'QUEUED' });
      const repository = app.get<ChatThreadRepository>(CHAT_THREAD_REPOSITORY, { strict: false });
      const eligibility = repository.moveEligibility.bind(repository);
      const preflight = vi.spyOn(repository, 'moveEligibility').mockImplementationOnce(async (...args) => {
        const record = await eligibility(...args);
        // The recovery is its own connection and its own transaction: it takes and releases the runner row
        // lock itself, so it is neither rolled back with the move nor blocked by it.
        await recoveryDb.runner.update({ where: { id: runner.id }, data: { lastSeenAt: new Date(), enabled: true } });
        return record;
      });
      try {
        refusal(await move(thread.id, 'dev', workspace).expect(409), 'runnerStillOnline');
        await expectQueuedTurnIntact(thread.id, jobId);
        expect(await stored(thread.id)).toMatchObject({ runnerId: runner.id, movedAt: null });
        expect(await threadEntries(thread.id)).toEqual([]);
      } finally {
        preflight.mockRestore();
      }
    },
  );

  // D-2, second half: once the move holds its protection, a recovery waits for it to commit rather than
  // landing mid-transaction. The thread row is held by a third connection so the move is alive and locked
  // while the recovery is attempted — nothing inside the move awaits the blocked update.
  it.each([{ surface: 'project' }, { surface: 'workspace' }] as const)(
    'D-2 ($surface): a runner recovery waits for a move that already holds its protection',
    async ({ surface }) => {
      const workspace = surface === 'workspace';
      const { thread, runner, jobId } = await seed({ workspace, state: 'QUEUED' });
      let release!: () => void;
      const releaseBarrier = new Promise<void>((resolve) => { release = resolve; });
      let holdingThread = false;
      const blocker = blockerDb.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "ChatThread" WHERE "id" = ${thread.id} FOR UPDATE`;
        holdingThread = true;
        await releaseBarrier;
      }, { timeout: 20_000 });
      try {
        for (let attempt = 0; !holdingThread && attempt < 400; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        expect(holdingThread).toBe(true);
        // Started now, not awaited: supertest sends its request on the first `then`, so an unawaited Test would
        // never reach the database while the probe below waits for its locks.
        const moving = move(thread.id, 'dev', workspace).then((response) => response);
        await waitForRunnerLock(runner.id);
        let recovered = false;
        const recovering = recoveryDb.runner.update({ where: { id: runner.id }, data: { lastSeenAt: new Date() } })
          .then(() => { recovered = true; });
        // The move is still inside its transaction, waiting for the thread row; the recovery cannot land yet.
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(recovered).toBe(false);
        release();
        const [response] = await Promise.all([moving, recovering, blocker]);
        expect(response.status).toBe(200);
        // The move's authoritative recheck read the runner row while the recovery was still blocked, so it saw the
        // offline runner and moved the thread. A recovery that had committed first would have answered
        // threads.runnerStillOnline and moved nothing, which is the first D-2 case.
        expect(recovered).toBe(true);
        expect(await stored(thread.id)).toMatchObject({ runnerId: null, movedFromRunnerId: runner.id });
        expect(await jobState(jobId)).toBe('CANCELLED');
        expect(await recoveryDb.runner.findUniqueOrThrow({ where: { id: runner.id } }))
          .toMatchObject({ enabled: true });
      } finally {
        release();
        await blocker.catch(() => undefined);
      }
    },
  );
});
