/**
 * Operator actions US-009 — the operator restarts an unresponsive runner: one restart request on the
 * runner row, one pending `restart_runner` action, one audit entry, and how a pending restart settles.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/operator/operator-restart-runner.integration.spec.ts
 */
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { Prisma, type PrismaClient } from '../../../../src/generated/prisma/client';
import { hashSecret } from '../../../../src/fleet/common/fleet-keys';
import type { RunnerCapabilities, SyncResponse } from '../../../../src/fleet/common/protocol';
import { OperatorRetentionProcessor } from '../../../../src/fleet/operator/operator-retention.processor';
import { OperatorTicker } from '../../../../src/fleet/operator/operator.ticker';
import { RunnersService } from '../../../../src/fleet/runners/runners.service';
import { fixtureDb, withTestActor } from '../../../helpers/action-context';
import { FLEET_CAPS, seedFleetBase, syncBody } from '../../../helpers/fleet-fixtures';
import { bootHttpApp, data } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

vi.setConfig({ testTimeout: 60_000 });

/** operator-actions US-007: a runner a service manager supervises, so it may be asked to restart. */
const RESTART_CAPS: RunnerCapabilities = { ...FLEET_CAPS, restart: true };

describeIntegration('operator restart of an unresponsive runner (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let ticker: OperatorTicker;
  let runners: RunnersService;
  let retention: OperatorRetentionProcessor;
  let tx: ITransactionManager;
  /** The start of the process: the boot grace is measured from it. */
  let started: Date;
  let base: Awaited<ReturnType<typeof seedFleetBase>>;
  let n = 0;

  /** Ten minutes after the start: well past the boot grace of `runnerOfflineSec` (90 s under test). */
  const runAt = (): Date => new Date(started.getTime() + 10 * 60_000);
  const secondsBefore = (now: Date, sec: number): Date => new Date(now.getTime() - sec * 1000);

  /**
   * A runner the operator may restart, with a key its sync can present: a `kr_` key whose HMAC is the row's
   * `apiKeyHash`, so a spec needs no enrollment round trip to reach `POST /fleet/runner/sync`.
   */
  const insertRestartRunner = async (
    now: Date,
    over: { capabilities?: RunnerCapabilities; enabled?: boolean; bootId?: string } = {},
  ): Promise<{ id: string; name: string; apiKey: string }> => {
    const apiKey = `kr_${randomBytes(32).toString('hex')}`;
    return db.runner.create({
      data: {
        name: `op-restart-${++n}`, apiKeyHash: hashSecret(process.env.API_KEY_SECRET as string, apiKey),
        os: 'linux', arch: 'x64', labels: ['linux'], capacity: 10,
        capabilities: (over.capabilities ?? RESTART_CAPS) as object, daemonVersion: '0.1.0', protocolVersion: 1,
        bootId: over.bootId ?? 'boot-1', enabled: over.enabled ?? true, lastSeenAt: now, createdById: base.adminId,
      },
      select: { id: true, name: true },
    }).then((row) => ({ ...row, apiKey }));
  };

  const keepOnline = (runnerId: string, now: Date) =>
    db.runner.update({ where: { id: runnerId }, data: { lastSeenAt: now } });

  const restartRequestedAt = async (runnerId: string): Promise<Date | null> =>
    (await db.runner.findUniqueOrThrow({ where: { id: runnerId }, select: { restartRequestedAt: true } })).restartRequestedAt;

  const restartActions = (runnerId: string) =>
    db.operatorAction.findMany({
      where: { subjectId: runnerId, kind: 'restart_runner' },
      orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
    });

  /** A held job of `runnerId`; the cases name the state and the cancel that make it qualify or not. */
  const insertJob = (runnerId: string, over: Partial<Prisma.FleetJobUncheckedCreateInput>) =>
    db.fleetJob.create({
      data: {
        projectId: base.projectId, repoId: base.repoId, ref: 'main', command: 'RUN', feature: `restart${++n}`, profiles: [],
        maxCostUsd: new Prisma.Decimal(5), selectorLabels: [], requestedById: base.adminId,
        state: 'RUNNING', runnerId, leaseEpoch: 1, ...over,
      },
    });

  /** A `RUNNING` job whose cancel was requested at `cancelAt`, and whose last heartbeat is then served too. */
  const jobWithCancel = (runnerId: string, cancelAt: Date, over: Partial<Prisma.FleetJobUncheckedCreateInput> = {}) =>
    insertJob(runnerId, { cancelRequestedAt: cancelAt, startedAt: cancelAt, lastHeartbeatAt: cancelAt, ...over });

  /** `requestOperatorRestart` for a caller that holds the transaction, as the operator ticker reaches it. */
  const requestRestart = (runnerId: string, ignoredBefore: Date, now: Date) =>
    withTestActor({ type: 'SYSTEM', id: 'operator' }, () =>
      tx.run(() => runners.requestOperatorRestart(runnerId, ignoredBefore, now)));

  const sync = (apiKey: string, bootId: string) =>
    request(server).post('/api/fleet/runner/sync').set({ Authorization: `Bearer ${apiKey}` }).send(syncBody({ bootId })).expect(200);

  const savedSyncWait = process.env.FLEET_SYNC_WAIT_MS;
  const savedCancelSec = process.env.FLEET_RUNNER_CANCEL_SEC;

  beforeAll(async () => {
    // No long poll: a sync answers at once, so a restart request is delivered in this very response.
    process.env.FLEET_SYNC_WAIT_MS = '0';
    // Review B3: a five-second cancel limit, so a second cancel episode appears and is ignored long before the
    // first restart's five-minute timeout passes. Every cancel this spec makes is older than both limits.
    process.env.FLEET_RUNNER_CANCEL_SEC = '5';
    started = new Date();
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    db = fixtureDb(app);
    ticker = app.get(OperatorTicker);
    runners = app.get(RunnersService, { strict: false });
    retention = app.get(OperatorRetentionProcessor);
    tx = app.get<ITransactionManager>(TRANSACTION_MANAGER);
    base = await seedFleetBase(db);
  });
  afterAll(async () => {
    await app.close();
    if (savedSyncWait === undefined) delete process.env.FLEET_SYNC_WAIT_MS;
    else process.env.FLEET_SYNC_WAIT_MS = savedSyncWait;
    if (savedCancelSec === undefined) delete process.env.FLEET_RUNNER_CANCEL_SEC;
    else process.env.FLEET_RUNNER_CANCEL_SEC = savedCancelSec;
  });
  beforeEach(async () => {
    await db.operatorAction.deleteMany();
    await db.operatorActionSwitch.deleteMany();
    await db.operatorFinding.deleteMany();
    await db.operatorCheck.deleteMany();
    await db.auditEntry.deleteMany();
    // Cascades to the job's commands and events.
    await db.fleetJob.deleteMany();
    await db.runner.deleteMany();
  });

  it('AC-1: sets restartRequestedAt and stores one pending restart_runner action with ignoredCancels 1', async () => {
    const now = runAt();
    const runner = await insertRestartRunner(now);
    const cancelAt = secondsBefore(now, 601);
    await jobWithCancel(runner.id, cancelAt);

    await ticker.run(now);

    expect(await restartRequestedAt(runner.id)).toEqual(now);
    const actions = await restartActions(runner.id);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      kind: 'restart_runner',
      key: `restart_runner:${runner.id}:${cancelAt.toISOString()}`,
      subjectId: runner.id,
      subjectName: runner.name,
      projectId: null,
      outcome: 'pending',
      startedAt: now,
      finishedAt: null,
      evidence: { ignoredCancels: 1, bootId: 'boot-1' },
    });
    expect(await db.operatorAction.count()).toBe(1);
  });

  it('AC-2: the next sync of that runner answers restart: true and clears the request', async () => {
    const now = runAt();
    const runner = await insertRestartRunner(now);
    await jobWithCancel(runner.id, secondsBefore(now, 601));
    await ticker.run(now);
    expect(await restartRequestedAt(runner.id)).toEqual(now);

    const answer = data<SyncResponse>(await sync(runner.apiKey, 'boot-1'));

    expect(answer.restart).toBe(true);
    expect(await restartRequestedAt(runner.id)).toBeNull();
  });

  it('review B2: a sync that already carries a new boot id is answered without restart, and the request is discarded', async () => {
    const now = runAt();
    const runner = await insertRestartRunner(now);
    await jobWithCancel(runner.id, secondsBefore(now, 601));
    await ticker.run(now);
    expect(await restartRequestedAt(runner.id)).toEqual(now);

    // The daemon came back on its own before this sync: the boot the operator saw is gone, so the request
    // must not restart the daemon that is running now.
    const answer = data<SyncResponse>(await sync(runner.apiKey, 'boot-2'));

    expect(answer.restart).toBeUndefined();
    // Cleared all the same: the request must not sit on the row to be sent by a later sync.
    expect(await restartRequestedAt(runner.id)).toBeNull();
  });

  it('review B3: settling an old failed restart leaves the request a newer cancel episode stamped', async () => {
    const now = runAt();
    const runner = await insertRestartRunner(now);
    const first = await jobWithCancel(runner.id, secondsBefore(now, 601));
    await ticker.run(now);
    expect(await restartRequestedAt(runner.id)).toEqual(now);

    // The restarted-for job ends, and a new cancel shows up a second later — a second episode, while the first
    // restart (five-minute timeout) is still pending.
    await db.fleetJob.update({ where: { id: first.id }, data: { state: 'COMPLETED', finishedAt: now } });
    const secondCancelAt = new Date(now.getTime() + 1_000);
    await jobWithCancel(runner.id, secondCancelAt);
    // With the short cancel limit the second episode is ignored six seconds on, and the operator asks again.
    const secondTick = new Date(secondCancelAt.getTime() + 6_000);
    await keepOnline(runner.id, secondTick);
    await ticker.run(secondTick);

    expect((await restartActions(runner.id)).map((action) => action.outcome)).toEqual(['pending', 'pending']);
    expect(await restartRequestedAt(runner.id)).toEqual(secondTick);

    // The first restart times out. Clearing it must clear its own request only, not the second one's.
    const thirdTick = new Date(now.getTime() + 301_000);
    await keepOnline(runner.id, thirdTick);
    await ticker.run(thirdTick);

    expect((await restartActions(runner.id)).map((action) => action.outcome)).toEqual(['not_restarted', 'pending']);
    expect(await restartRequestedAt(runner.id)).toEqual(secondTick);
  });

  it('review B4: starts no second restart for a still-ignored cancel after retention purged the action', async () => {
    const now = runAt();
    const runner = await insertRestartRunner(now);
    await jobWithCancel(runner.id, secondsBefore(now, 601));
    await ticker.run(now);
    expect(await restartActions(runner.id)).toHaveLength(1);

    // The runner never restarts: five minutes on, the action is given up and the cancel is still ignored.
    const settled = new Date(now.getTime() + 301_000);
    await keepOnline(runner.id, settled);
    await ticker.run(settled);
    const [failed] = await restartActions(runner.id);
    expect(failed).toMatchObject({ outcome: 'not_restarted' });
    expect(await restartRequestedAt(runner.id)).toBeNull();

    // Thirty-one days on, retention purges the action: the runner's watermark is the evidence that is left.
    // Its purge is a system write, so it runs under the actor `scheduledPurge` sets (the API's Prisma client
    // refuses a context-less write); the retention unit of the processor is the operator's own.
    await withTestActor({ type: 'SYSTEM', id: 'operator' }, () =>
      retention.purge(new Date(settled.getTime() + 31 * 86_400_000)));
    expect(await restartActions(runner.id)).toHaveLength(0);

    const later = new Date(settled.getTime() + 60_000);
    await keepOnline(runner.id, later);
    await ticker.run(later);

    // The same problem, never a second restart for it.
    expect(await restartRequestedAt(runner.id)).toBeNull();
    expect(await restartActions(runner.id)).toHaveLength(0);
  });

  it('AC-3: answers null and leaves restartRequestedAt empty when it also holds a RUNNING thread job without a cancel', async () => {
    const now = runAt();
    const runner = await insertRestartRunner(now);
    await jobWithCancel(runner.id, secondsBefore(now, 601));
    await insertJob(runner.id, {
      command: 'THREAD', state: 'RUNNING', startedAt: now, lastHeartbeatAt: now, cancelRequestedAt: null,
    });

    expect(await requestRestart(runner.id, secondsBefore(now, 600), now)).toBeNull();
    expect(await restartRequestedAt(runner.id)).toBeNull();
    expect(await restartActions(runner.id)).toHaveLength(0);
  });

  it('AC-4: answers null when it also holds an UPLOADING job', async () => {
    const now = runAt();
    const runner = await insertRestartRunner(now);
    await jobWithCancel(runner.id, secondsBefore(now, 601));
    await insertJob(runner.id, {
      state: 'UPLOADING', startedAt: now, lastHeartbeatAt: now, cancelRequestedAt: secondsBefore(now, 601),
    });

    expect(await requestRestart(runner.id, secondsBefore(now, 600), now)).toBeNull();
    expect(await restartRequestedAt(runner.id)).toBeNull();
  });

  it('AC-5: answers null for a runner without `restart` and for a disabled one', async () => {
    const now = runAt();
    const ignored = secondsBefore(now, 601);
    const ignoredBefore = secondsBefore(now, 600);

    const plain = await insertRestartRunner(now, { capabilities: FLEET_CAPS });
    await jobWithCancel(plain.id, ignored);
    expect(await requestRestart(plain.id, ignoredBefore, now)).toBeNull();
    expect(await restartRequestedAt(plain.id)).toBeNull();

    const disabled = await insertRestartRunner(now, { enabled: false });
    await jobWithCancel(disabled.id, ignored);
    expect(await requestRestart(disabled.id, ignoredBefore, now)).toBeNull();
    expect(await restartRequestedAt(disabled.id)).toBeNull();
  });

  it('AC-6: a pending restart becomes restarted in the next run after the runner synced with a new boot id', async () => {
    const now = runAt();
    const runner = await insertRestartRunner(now);
    await jobWithCancel(runner.id, secondsBefore(now, 601));
    await ticker.run(now);

    // The runner came back as a new boot: the sync records the new boot id and takes the request.
    await sync(runner.apiKey, 'boot-2');

    const tick = new Date(now.getTime() + 60_000);
    await keepOnline(runner.id, tick);
    await ticker.run(tick);

    const actions = await restartActions(runner.id);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ outcome: 'restarted', finishedAt: tick });
  });

  it('AC-7: a pending restart whose runner keeps its boot id becomes not_restarted 301 seconds after its start', async () => {
    const now = runAt();
    const runner = await insertRestartRunner(now);
    const job = await jobWithCancel(runner.id, secondsBefore(now, 601));
    await ticker.run(now);
    expect(await restartRequestedAt(runner.id)).toEqual(now);
    // The job ends, so nothing asks for another restart while this one settles.
    await db.fleetJob.update({ where: { id: job.id }, data: { state: 'COMPLETED', finishedAt: now } });

    const tick = new Date(now.getTime() + 301_000);
    await keepOnline(runner.id, tick);
    await ticker.run(tick);

    const actions = await restartActions(runner.id);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ outcome: 'not_restarted', finishedAt: tick });
    expect(await restartRequestedAt(runner.id)).toBeNull();
  });

  it('AC-8: starts no second restart while a cancel ignored at the last one is still ignored', async () => {
    const now = runAt();
    const runner = await insertRestartRunner(now);
    const oldest = await jobWithCancel(runner.id, secondsBefore(now, 700));
    await jobWithCancel(runner.id, secondsBefore(now, 650));
    await ticker.run(now);
    expect(await restartRequestedAt(runner.id)).toEqual(now);

    // The oldest ignored cancel of that restart ends; the other one still predates the restart.
    await db.fleetJob.update({ where: { id: oldest.id }, data: { state: 'COMPLETED', finishedAt: now } });

    const tick = new Date(now.getTime() + 60_000);
    await keepOnline(runner.id, tick);
    await ticker.run(tick);

    expect(await restartActions(runner.id)).toHaveLength(1);
    // The request of the first restart is left where it was: nothing was asked again.
    expect(await restartRequestedAt(runner.id)).toEqual(now);
  });

  it('AC-9: starts a new restart for a cancel requested after the last restart and ignored for 601 seconds', async () => {
    const now = runAt();
    const runner = await insertRestartRunner(now);
    const first = await jobWithCancel(runner.id, secondsBefore(now, 700));
    await ticker.run(now);
    expect(await restartRequestedAt(runner.id)).toEqual(now);

    // The job that was restarted for ends, and a later cancel is the one the runner then ignores.
    await db.fleetJob.update({ where: { id: first.id }, data: { state: 'COMPLETED', finishedAt: now } });
    const requestedAt = new Date(now.getTime() + 1_000);
    await jobWithCancel(runner.id, requestedAt);

    const tick = new Date(requestedAt.getTime() + 601_000);
    await keepOnline(runner.id, tick);
    await ticker.run(tick);

    const actions = await restartActions(runner.id);
    expect(actions).toHaveLength(2);
    expect(actions[1]).toMatchObject({
      key: `restart_runner:${runner.id}:${requestedAt.toISOString()}`,
      outcome: 'pending', startedAt: tick, evidence: { ignoredCancels: 1, bootId: 'boot-1' },
    });
    expect(await restartRequestedAt(runner.id)).toEqual(tick);
  });

  it('AC-10: sets no restartRequestedAt while the switch restart_runner is off, and one once it is on', async () => {
    const now = runAt();
    const runner = await insertRestartRunner(now);
    await jobWithCancel(runner.id, secondsBefore(now, 601));
    await db.operatorActionSwitch.create({ data: { id: 'restart_runner', enabled: false } });

    await ticker.run(now);

    expect(await restartRequestedAt(runner.id)).toBeNull();
    expect(await restartActions(runner.id)).toHaveLength(0);

    // Switched on again, the same runner is restarted by the next run.
    await db.operatorActionSwitch.update({ where: { id: 'restart_runner' }, data: { enabled: true } });
    const tick = new Date(now.getTime() + 60_000);
    await keepOnline(runner.id, tick);
    await ticker.run(tick);

    expect(await restartRequestedAt(runner.id)).toEqual(tick);
    expect(await restartActions(runner.id)).toHaveLength(1);
  });

  it('AC-11: records restart requested and restart: restarted under system.operator.act', async () => {
    const now = runAt();
    const runner = await insertRestartRunner(now);
    await jobWithCancel(runner.id, secondsBefore(now, 601));

    await ticker.run(now);
    expect(await db.auditEntry.findMany({ where: { key: 'system.operator.act', resourceId: runner.id } }))
      .toEqual([expect.objectContaining({
        key: 'system.operator.act', resourceType: 'fleet-runner', resourceId: runner.id, projectId: null,
        summary: 'restart requested', actorType: 'SYSTEM', actorId: 'operator',
      })]);

    await db.runner.update({ where: { id: runner.id }, data: { bootId: 'boot-2' } });
    const tick = new Date(now.getTime() + 60_000);
    await keepOnline(runner.id, tick);
    await ticker.run(tick);

    const entries = await db.auditEntry.findMany({
      where: { key: 'system.operator.act', resourceId: runner.id }, orderBy: { createdAt: 'asc' },
    });
    expect(entries.map((entry) => [entry.summary, entry.resourceType])).toEqual([
      ['restart requested', 'fleet-runner'],
      ['restart: restarted', 'fleet-runner'],
    ]);
  });

  it('AC-13: sets no restartRequestedAt while the check runner_unhealthy is off, and one once it is on', async () => {
    const now = runAt();
    const runner = await insertRestartRunner(now);
    await jobWithCancel(runner.id, secondsBefore(now, 601));
    await db.operatorCheck.create({ data: { id: 'runner_unhealthy', enabled: false } });

    await ticker.run(now);

    expect(await restartRequestedAt(runner.id)).toBeNull();
    expect(await restartActions(runner.id)).toHaveLength(0);

    await db.operatorCheck.update({ where: { id: 'runner_unhealthy' }, data: { enabled: true } });
    const tick = new Date(now.getTime() + 60_000);
    await keepOnline(runner.id, tick);
    await ticker.run(tick);

    expect(await restartRequestedAt(runner.id)).toEqual(tick);
    expect(await restartActions(runner.id)).toHaveLength(1);
  });

  it('AC-14: a pending restart whose runner was deleted becomes not_restarted', async () => {
    const now = runAt();
    const runner = await insertRestartRunner(now);
    await jobWithCancel(runner.id, secondsBefore(now, 601));
    await ticker.run(now);

    await db.runner.delete({ where: { id: runner.id } });
    const tick = new Date(now.getTime() + 60_000);
    await ticker.run(tick);

    const actions = await restartActions(runner.id);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ outcome: 'not_restarted', finishedAt: tick });
  });

  it('AC-15: leaves restartRequestedAt empty when an action with the key of the restart exists already', async () => {
    const now = runAt();
    const runner = await insertRestartRunner(now);
    const cancelAt = secondsBefore(now, 601);
    await jobWithCancel(runner.id, cancelAt);
    await db.operatorAction.create({
      data: {
        kind: 'restart_runner', key: `restart_runner:${runner.id}:${cancelAt.toISOString()}`,
        subjectId: runner.id, subjectName: runner.name, projectId: null,
        evidence: { ignoredCancels: 1, bootId: 'boot-1' },
        outcome: 'restarted', startedAt: secondsBefore(now, 3600), finishedAt: secondsBefore(now, 3600),
      },
    });

    await ticker.run(now);

    expect(await restartRequestedAt(runner.id)).toBeNull();
    const actions = await restartActions(runner.id);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ outcome: 'restarted' });

    // Once the action with that key is gone, the next run starts the restart.
    await db.operatorAction.deleteMany();
    const tick = new Date(now.getTime() + 60_000);
    await keepOnline(runner.id, tick);
    await ticker.run(tick);

    expect(await restartRequestedAt(runner.id)).toEqual(tick);
    expect(await restartActions(runner.id)).toHaveLength(1);
  });
});
