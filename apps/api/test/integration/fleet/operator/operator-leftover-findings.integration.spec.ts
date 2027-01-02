import { canRunDbTests } from '../../../helpers/test-environment';
/**
 * operator-leftovers US-010 — S-4: a leftover report that arrives through POST /fleet/runner/sync opens
 * one finding of the check job_leftover in the next run of OperatorTicker.run, and the finding closes in
 * the next run after a report without the job arrived.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/operator/operator-leftover-findings.integration.spec.ts
 */
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { Prisma, type PrismaClient } from '../../../../src/generated/prisma/client';
import { OperatorTicker } from '../../../../src/fleet/operator/operator.ticker';
import type { SyncResponse } from '../../../../src/fleet/common/protocol';
import { bootHttpApp, data } from '../../../helpers/http-app';
import { enrollRunner, FLEET_CAPS, FleetHttpWorld, seedFleetHttpWorld, syncBody } from '../../../helpers/fleet-fixtures';
import { fixtureDb } from '../../../helpers/action-context';
import { resetDb } from '../../../helpers/reset-db';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

vi.setConfig({ testTimeout: 60_000 });

describeIntegration('operator leftover findings (PG, operator-leftovers US-010)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let ticker: OperatorTicker;
  let world: FleetHttpWorld;
  let runner: { runnerId: string; apiKey: string };
  /** The start of the process: the boot grace is measured from it. */
  let started: Date;
  const saved = process.env.FLEET_SYNC_WAIT_MS;
  /** Ten minutes after the start, well past the boot grace of `runnerOfflineSec` (90 s under test). */
  const now = (): Date => new Date(started.getTime() + 10 * 60_000);

  const sync = async (body: Record<string, unknown> = {}) =>
    data<SyncResponse>(await request(server).post('/api/fleet/runner/sync')
      .set({ Authorization: `Bearer ${runner.apiKey}` })
      .send({ ...syncBody(), ...body }).expect(200));

  /** A COMPLETED job of the web project, ended five minutes before the start so it is settled before `now`. */
  const finishedJob = () => prisma.fleetJob.create({
    data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'RUN', feature: 'add-auth',
      profiles: ['fast'], maxCostUsd: new Prisma.Decimal('2.5'), selectorLabels: [], requestedById: world.ids.root,
      state: 'COMPLETED', runnerId: runner.runnerId, finishedAt: new Date(started.getTime() - 5 * 60_000),
    },
  });

  beforeAll(async () => {
    // No long poll: each sync answers at once, so the assertions do not wait out FLEET_SYNC_WAIT_MS.
    process.env.FLEET_SYNC_WAIT_MS = '0';
    started = new Date();
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    ticker = app.get(OperatorTicker);
    world = await seedFleetHttpWorld(server, prisma);
    runner = await enrollRunner(server, world.tokens.root, 'box-1', { capabilities: { ...FLEET_CAPS, leftovers: true } });
  });
  afterAll(async () => {
    await app.close();
    if (saved === undefined) delete process.env.FLEET_SYNC_WAIT_MS;
    else process.env.FLEET_SYNC_WAIT_MS = saved;
  });
  beforeEach(async () => {
    await prisma.operatorFinding.deleteMany();
    await prisma.operatorCheck.deleteMany();
    await prisma.fleetJob.deleteMany();
    await prisma.auditEntry.deleteMany();
  });

  it('AC-11: a report through the sync opens one finding of the check job_leftover in the next run', async () => {
    const job = await finishedJob();
    await sync({ leftovers: [{ jobId: job.id, processes: 2, programs: ['bun', 'node'] }] });

    const result = await ticker.run(now());
    expect(result.opened).toBeGreaterThanOrEqual(1);

    const findings = await prisma.operatorFinding.findMany({ where: { checkId: 'job_leftover' } });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      checkId: 'job_leftover',
      key: `job_leftover:${runner.runnerId}:${job.id}`,
      closedAt: null,
      closeReason: null,
      projectId: world.projectId,
      lastSeenAt: now(),
      evidence: expect.objectContaining({
        kind: 'job_leftover', severity: 'warning', subjectType: 'job', subjectId: job.id, subjectName: 'add-auth',
        projectSlug: 'web', runnerId: runner.runnerId, runnerName: 'box-1',
        leftover: { processes: 2, programs: ['bun', 'node'] },
      }),
    });
  });

  it('AC-12: the finding closes in the next run after a report without the job arrived', async () => {
    const job = await finishedJob();
    await sync({ leftovers: [{ jobId: job.id, processes: 1, programs: ['bun'] }] });
    await ticker.run(now());
    const finding = await prisma.operatorFinding.findFirstOrThrow({ where: { checkId: 'job_leftover' } });

    const next = new Date(now().getTime() + 60_000);
    await sync({ leftovers: [] });
    const result = await ticker.run(next);

    expect(result.closed).toBeGreaterThanOrEqual(1);
    const closed = await prisma.operatorFinding.findUniqueOrThrow({ where: { id: finding.id } });
    expect(closed.closedAt).toEqual(next);
    expect(closed.closeReason).toBe('cleared');
  });
});
