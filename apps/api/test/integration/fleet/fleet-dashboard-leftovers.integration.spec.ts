import { canRunDbTests } from '../../helpers/test-environment';
/**
 * operator-leftovers US-010 — findLeftovers reads the stored leftover reports of the enabled runners that
 * carry the capability and answers the entries whose job is terminal in the scope, of a live project, and
 * settled before the cutoff, oldest first.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/fleet-dashboard-leftovers.integration.spec.ts
 */
import { NathApplication } from '@nathapp/nestjs-app';
import { Prisma, PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp } from '../../helpers/http-app';
import { FLEET_CAPS, insertRunner, seedFleetBase } from '../../helpers/fleet-fixtures';
import { PrismaDashboardRepository } from '../../../src/fleet/dashboard/prisma-dashboard.repository';
import { expectGuardActive, fixtureDb } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

type Base = Awaited<ReturnType<typeof seedFleetBase>>;

describeIntegration('fleet dashboard findLeftovers (PG, operator-leftovers US-010)', () => {
  let app: NathApplication;
  let prisma: PrismaClient;
  let repo: PrismaDashboardRepository;
  let web: Base;
  let ops: Base;
  let gone: Base;
  let n = 0;
  const minutesAgo = (m: number): Date => new Date(Date.now() - m * 60_000);

  const job = (base: { projectId: string; repoId: string; adminId: string }, over: Partial<Prisma.FleetJobUncheckedCreateInput> = {}) =>
    prisma.fleetJob.create({
      data: {
        projectId: base.projectId, repoId: base.repoId, ref: 'main', command: 'RUN', feature: `f${++n}`, profiles: ['fast'],
        maxCostUsd: new Prisma.Decimal('2.5'), selectorLabels: [], requestedById: base.adminId, ...over,
      },
    });

  /** A runner that advertises the capability, unless a case says otherwise. */
  const leftoversRunner = (over: Parameters<typeof insertRunner>[1] = {}) =>
    insertRunner(prisma, { ...over, capabilities: over.capabilities ?? { ...FLEET_CAPS, leftovers: true } });

  /** Writes `leftovers` as the runner reported it (any JSON, so a corrupt report is representable). */
  const storedReport = (runnerId: string, leftovers: unknown) =>
    prisma.runner.update({ where: { id: runnerId }, data: { leftovers: leftovers as Prisma.InputJsonValue } });

  const report = (runnerId: string, entries: unknown) =>
    storedReport(runnerId, Array.isArray(entries) ? entries : [entries]);

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    prisma = fixtureDb(app);
    repo = app.get(PrismaDashboardRepository);
    web = await seedFleetBase(prisma);
    ops = await seedFleetBase(prisma);
    gone = await seedFleetBase(prisma);
    await prisma.project.update({ where: { id: gone.projectId }, data: { deletedAt: new Date() } });
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await prisma.fleetJob.deleteMany();
    await prisma.runner.deleteMany();
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('AC-1: answers a COMPLETED job a runner reported, with the runner name, project slug, processes and programs', async () => {
    const runner = await leftoversRunner({ name: 'box-1' });
    const finishedAt = minutesAgo(30);
    const completed = await job(web, { feature: 'add-auth', state: 'COMPLETED', runnerId: runner.id, finishedAt });
    await report(runner.id, [{ jobId: completed.id, processes: 3, programs: ['bun', 'node'] }]);

    expect(await repo.findLeftovers({ kind: 'global' }, minutesAgo(1), 200)).toEqual([{
      runnerId: runner.id, runnerName: 'box-1', jobId: completed.id, feature: 'add-auth',
      projectId: web.projectId, projectSlug: web.projectSlug, processes: 3, programs: ['bun', 'node'], finishedAt,
    }]);
  });

  it('counts the report of an offline runner, because it is the last thing known', async () => {
    const runner = await leftoversRunner({ name: 'offline-box', lastSeenAt: minutesAgo(600) });
    const finishedAt = minutesAgo(30);
    const completed = await job(web, { state: 'COMPLETED', runnerId: runner.id, finishedAt });
    await report(runner.id, [{ jobId: completed.id, processes: 1, programs: ['sleep'] }]);

    expect(await repo.findLeftovers({ kind: 'global' }, minutesAgo(1), 200))
      .toEqual([expect.objectContaining({ runnerId: runner.id, jobId: completed.id })]);
  });

  it('AC-2: leaves out a reported job that is RUNNING in koda', async () => {
    const runner = await leftoversRunner({ name: 'box-2' });
    const running = await job(web, { state: 'RUNNING', runnerId: runner.id });
    await report(runner.id, [{ jobId: running.id, processes: 2, programs: ['bun'] }]);

    expect(await repo.findLeftovers({ kind: 'global' }, minutesAgo(1), 200)).toEqual([]);
  });

  it('AC-3: leaves out a job whose finishedAt is not before finishedBefore', async () => {
    const runner = await leftoversRunner({ name: 'box-3' });
    const cutoff = minutesAgo(10);
    const exactly = await job(web, { state: 'COMPLETED', runnerId: runner.id, finishedAt: cutoff });
    const after = await job(web, { state: 'COMPLETED', runnerId: runner.id, finishedAt: new Date(cutoff.getTime() + 60_000) });
    await report(runner.id, [
      { jobId: exactly.id, processes: 1, programs: ['bun'] },
      { jobId: after.id, processes: 1, programs: ['bun'] },
    ]);

    expect(await repo.findLeftovers({ kind: 'global' }, cutoff, 200)).toEqual([]);

    const before = await job(web, { state: 'COMPLETED', runnerId: runner.id, finishedAt: new Date(cutoff.getTime() - 60_000) });
    await report(runner.id, [{ jobId: before.id, processes: 1, programs: ['bun'] }]);
    expect((await repo.findLeftovers({ kind: 'global' }, cutoff, 200)).map((entry) => entry.jobId)).toEqual([before.id]);
  });

  it('AC-4: leaves out the report of a disabled runner, and of a runner without the capability', async () => {
    const disabled = await leftoversRunner({ name: 'disabled-box', enabled: false });
    const unable = await insertRunner(prisma, { name: 'older-box', capabilities: FLEET_CAPS });
    const finishedAt = minutesAgo(30);
    const disabledJob = await job(web, { state: 'COMPLETED', finishedAt });
    const unableJob = await job(web, { state: 'COMPLETED', finishedAt });
    await report(disabled.id, [{ jobId: disabledJob.id, processes: 1, programs: ['bun'] }]);
    await report(unable.id, [{ jobId: unableJob.id, processes: 1, programs: ['bun'] }]);

    expect(await repo.findLeftovers({ kind: 'global' }, minutesAgo(1), 200)).toEqual([]);
  });

  it('AC-5: in the scope of a project answers only jobs of that project', async () => {
    const runner = await leftoversRunner({ name: 'box-5' });
    const finishedAt = minutesAgo(30);
    const webJob = await job(web, { state: 'COMPLETED', finishedAt });
    const opsJob = await job(ops, { state: 'COMPLETED', finishedAt });
    await report(runner.id, [
      { jobId: webJob.id, processes: 1, programs: ['bun'] },
      { jobId: opsJob.id, processes: 1, programs: ['bun'] },
    ]);

    const project = await repo.findLeftovers({ kind: 'project', projectId: web.projectId }, minutesAgo(1), 200);
    expect(project.map((entry) => entry.jobId)).toEqual([webJob.id]);
    expect((await repo.findLeftovers({ kind: 'global' }, minutesAgo(1), 200)).map((entry) => entry.jobId).sort())
      .toEqual([webJob.id, opsJob.id].sort());
  });

  it('AC-6: leaves out a job of a deleted project, and an id that no job has', async () => {
    const runner = await leftoversRunner({ name: 'box-6' });
    const finishedAt = minutesAgo(30);
    const deletedProjectJob = await job(gone, { state: 'COMPLETED', finishedAt });
    await report(runner.id, [
      { jobId: deletedProjectJob.id, processes: 1, programs: ['bun'] },
      { jobId: 'no-such-job', processes: 1, programs: ['bun'] },
    ]);

    expect(await repo.findLeftovers({ kind: 'global' }, minutesAgo(1), 200)).toEqual([]);
    expect(await repo.findLeftovers({ kind: 'project', projectId: gone.projectId }, minutesAgo(1), 200)).toEqual([]);
  });

  it('AC-7: answers the entries of the other runners when the stored report of one is not a list', async () => {
    const broken = await leftoversRunner({ name: 'broken-box' });
    const good = await leftoversRunner({ name: 'good-box' });
    const finishedAt = minutesAgo(30);
    const reportedJob = await job(web, { state: 'COMPLETED', finishedAt });
    await storedReport(broken.id, { not: 'a list' });
    await report(good.id, [{ jobId: reportedJob.id, processes: 2, programs: ['bun'] }]);

    expect(await repo.findLeftovers({ kind: 'global' }, minutesAgo(1), 200)).toEqual([
      expect.objectContaining({ runnerId: good.id, runnerName: 'good-box', jobId: reportedJob.id, processes: 2, programs: ['bun'] }),
    ]);
  });

  it('AC-14: with the limit 1 answers the job that ended first', async () => {
    const runner = await leftoversRunner({ name: 'box-14' });
    const earlier = await job(web, { state: 'COMPLETED', finishedAt: minutesAgo(50) });
    const later = await job(web, { state: 'COMPLETED', finishedAt: minutesAgo(20) });
    await report(runner.id, [
      { jobId: later.id, processes: 1, programs: ['bun'] },
      { jobId: earlier.id, processes: 1, programs: ['bun'] },
    ]);

    expect((await repo.findLeftovers({ kind: 'global' }, minutesAgo(1), 1)).map((entry) => entry.jobId)).toEqual([earlier.id]);
  });
});
