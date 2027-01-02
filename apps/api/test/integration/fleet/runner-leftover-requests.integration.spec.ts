import { Prisma, type PrismaClient } from '../../../src/generated/prisma/client';
import { RunnersService } from '../../../src/fleet/runners/runners.service';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { hashSecret } from '../../../src/fleet/common/fleet-keys';
import { fixtureDb, withTestActor } from '../../helpers/action-context';
import { FLEET_CAPS, seedFleetBase } from '../../helpers/fleet-fixtures';
import { bootHttpApp } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';
import type { NathApplication } from '@nathapp/nestjs-app';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

describeIntegration('runner leftover stop requests (PG, operator-leftovers US-011)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let service: RunnersService;
  let tx: ITransactionManager;
  let ownerId: string;
  const runnerIds: string[] = [];
  let n = 0;
  const now = new Date('2027-03-10T12:00:00.000Z');

  const makeRunner = async (over: { enabled?: boolean; lastSeenAt?: Date; capabilities?: object; leftovers?: Prisma.InputJsonValue | null; leftoversAt?: Date | null; leftoverStopJobIds?: string[]; restartRequestedAt?: Date | null; restartRequestedBootId?: string | null } = {}) => {
    const id = `leftover-${++n}`;
    runnerIds.push(id);
    return db.runner.create({ data: {
      id, name: `runner-${id}`, apiKeyHash: hashSecret(process.env.API_KEY_SECRET as string, `kr_${id}`),
      os: 'linux', arch: 'x64', labels: ['linux'], capacity: 1,
      capabilities: over.capabilities ?? { ...FLEET_CAPS, leftovers: true }, daemonVersion: '0.1.0', protocolVersion: 1,
      bootId: 'boot-1', enabled: over.enabled ?? true, lastSeenAt: over.lastSeenAt ?? now,
      createdById: ownerId, leftovers: over.leftovers ?? [{ jobId: 'job-a', processes: 3, programs: ['bun', 'node'] }],
      leftoversAt: over.leftoversAt ?? now, leftoverStopJobIds: over.leftoverStopJobIds ?? [],
      restartRequestedAt: over.restartRequestedAt ?? null, restartRequestedBootId: over.restartRequestedBootId ?? null,
    } });
  };
  const requestStop = (runnerId: string, jobId: string) => withTestActor({ type: 'SYSTEM', id: 'operator' }, () => tx.run(() => service.requestLeftoverStop(runnerId, jobId, now)));
  const ids = async (runnerId: string) => (await db.runner.findUniqueOrThrow({ where: { id: runnerId }, select: { leftoverStopJobIds: true } })).leftoverStopJobIds;
  const stopRequestState = async (runnerId: string) => db.runner.findUniqueOrThrow({
    where: { id: runnerId }, select: { leftoverStopJobIds: true, leftoverStopRequestedAt: true },
  });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    ownerId = (await seedFleetBase(db)).adminId;
    service = app.get(RunnersService, { strict: false });
    tx = app.get<ITransactionManager>(TRANSACTION_MANAGER);
  });
  afterAll(async () => { await app.close(); });
  beforeEach(async () => {
    await db.runner.deleteMany({ where: { id: { in: runnerIds.splice(0) } } });
  });

  it('AC-1: stores a fresh reported job stop and returns its report summary', async () => {
    const runner = await makeRunner();
    await expect(requestStop(runner.id, 'job-a')).resolves.toEqual({ name: runner.name, processes: 3, programs: ['bun', 'node'] });
    expect(await ids(runner.id)).toEqual(['job-a']);
    expect((await db.runner.findUniqueOrThrow({ where: { id: runner.id }, select: { leftoverStopRequestedAt: true } })).leftoverStopRequestedAt).toEqual(now);
  });
  it('AC-2: preserves an earlier queued job when adding a second', async () => {
    const runner = await makeRunner({ leftoverStopJobIds: ['job-old'], leftovers: [{ jobId: 'job-a', processes: 1, programs: ['bun'] }, { jobId: 'job-b', processes: 2, programs: ['node'] }] });
    await requestStop(runner.id, 'job-b');
    expect(await ids(runner.id)).toEqual(['job-old', 'job-b']);
  });
  it('AC-3: deduplicates repeated requests for the same job', async () => {
    const runner = await makeRunner();
    await requestStop(runner.id, 'job-a'); await requestStop(runner.id, 'job-a');
    expect(await ids(runner.id)).toEqual(['job-a']);
  });
  it.each([
    ['4 offline', { lastSeenAt: new Date(now.getTime() - 90_001) }],
    ['5 disabled', { enabled: false }],
    ['6 job absent', { leftovers: [{ jobId: 'other', processes: 1, programs: ['sleep'] }] }],
    ['7 stale report', { leftoversAt: new Date(now.getTime() - 300_001) }],
    ['8 without capability', { capabilities: FLEET_CAPS }],
  ])('AC-%s: returns null and does not write', async (_name, over) => {
    const runner = await makeRunner(over);
    await expect(requestStop(runner.id, 'job-a')).resolves.toBeNull();
    expect(await stopRequestState(runner.id)).toEqual({ leftoverStopJobIds: [], leftoverStopRequestedAt: null });
  });
  it('AC-9: state distinguishes reported job presence and includes report time', async () => {
    const runner = await makeRunner({ leftoverStopJobIds: ['job-a'] });
    await expect(service.leftoverState(runner.id, 'job-a')).resolves.toEqual({ reportedAt: now, present: true });
    await expect(service.leftoverState(runner.id, 'job-z')).resolves.toEqual({ reportedAt: now, present: false });
  });
  /**
   * Review B1: presence is what the runner's stored report says, never what is still queued. The sync that delivers
   * a stop empties `leftoverStopJobIds`, so a queue-based answer reads "the processes are gone" as soon as the
   * runner was asked. The queue is empty here and the report still names the job; and the other way round.
   */
  it('AC-9: present follows the stored report, whatever the queue of stop requests holds', async () => {
    const reported = await makeRunner({ leftoverStopJobIds: [] });
    await expect(service.leftoverState(reported.id, 'job-a')).resolves.toEqual({ reportedAt: now, present: true });

    const gone = await makeRunner({ leftovers: [], leftoverStopJobIds: ['job-b'] });
    await expect(service.leftoverState(gone.id, 'job-b')).resolves.toEqual({ reportedAt: now, present: false });
  });
  it('AC-10: state is null for an unknown runner', async () => {
    await expect(service.leftoverState('missing-runner', 'job-a')).resolves.toBeNull();
  });
  it('AC-11: clears only the requested stop id', async () => {
    const runner = await makeRunner({ leftoverStopJobIds: ['job-a', 'job-b'] });
    await withTestActor({ type: 'SYSTEM', id: 'operator' }, () => tx.run(() => service.clearLeftoverStop(runner.id, 'job-a')));
    expect(await ids(runner.id)).toEqual(['job-b']);
  });
  it('AC-12: leaves the existing restart request intact', async () => {
    const restartAt = new Date(now.getTime() - 1_000);
    const runner = await makeRunner({ restartRequestedAt: restartAt, restartRequestedBootId: 'boot-existing' });
    await requestStop(runner.id, 'job-a');
    const stored = await db.runner.findUniqueOrThrow({ where: { id: runner.id }, select: { restartRequestedAt: true, restartRequestedBootId: true, leftoverStopJobIds: true } });
    expect(stored).toEqual({ restartRequestedAt: restartAt, restartRequestedBootId: 'boot-existing', leftoverStopJobIds: ['job-a'] });
  });
});
