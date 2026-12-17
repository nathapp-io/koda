import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-pipeline-awareness US-003 — a job remembers the thread that started it (`originThreadId`) without being
 * bound to it (PG). `dispatch` writes the origin thread with the job's own insert and leaves `threadId` null, and
 * `requeue` re-points the origin thread when the caller names one while keeping it when the caller does not.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/thread-job-origin.integration.spec.ts
 */
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp } from '../../helpers/http-app';
import { seedFleetBase } from '../../helpers/fleet-fixtures';
import { FleetJobsService } from '../../../src/fleet/jobs/fleet-jobs.service';
import type { DispatchFleetJobDto } from '../../../src/fleet/jobs/dto/dispatch-fleet-job.dto';
import { fixtureDb, withTestActor } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

vi.setConfig({ testTimeout: 30_000 });

/** The two thread columns a job carries: the origin it reports to, and the thread it serves (null for a non-THREAD job). */
interface OriginRow { originThreadId: string | null; threadId: string | null }

describeIntegration('fleet job origin thread (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let jobs: FleetJobsService;
  let projectId: string;
  let repoId: string;
  let userId: string;
  let n = 0;

  /** A RUN on its own feature, so no two dispatches collide on the active (repoId, feature) index. */
  const runDto = (): DispatchFleetJobDto => ({
    repoId, command: 'RUN', feature: `origin-run-${++n}`, ref: 'main', profiles: [], maxCostUsd: 5,
    bashMode: 'raw', approvalTimeoutSec: 600,
  } as DispatchFleetJobDto);

  const dispatch = (opts: Parameters<FleetJobsService['dispatch']>[3] = {}) =>
    withTestActor({ type: 'USER', id: userId }, () => jobs.dispatch(userId, projectId, runDto(), opts));

  const requeue = (jobId: string, opts?: { originThreadId?: string }) =>
    withTestActor({ type: 'USER', id: userId }, () =>
      (opts === undefined ? jobs.requeue(userId, projectId, jobId) : jobs.requeue(userId, projectId, jobId, opts)));

  const rowOf = (jobId: string): Promise<OriginRow> =>
    db.fleetJob.findUniqueOrThrow({ where: { id: jobId }, select: { originThreadId: true, threadId: true } });

  /** Ends the job FAILED, as the runner's failed attempt would, so the requeue has an eligible terminal state. */
  const endFailed = (jobId: string) =>
    db.fleetJob.update({ where: { id: jobId }, data: { state: 'FAILED', stateReason: 'checkout: no prd.json at ref' } });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    const base = await seedFleetBase(db);
    ({ projectId, repoId } = base);
    userId = base.adminId;
    jobs = app.get(FleetJobsService);
  });
  afterAll(async () => {
    await app.close();
  });

  it('AC-10: dispatch with an origin thread stores it and leaves the job unbound (threadId null)', async () => {
    const res = await dispatch({ originThreadId: 't1' });

    expect(await rowOf(res.job.id)).toEqual({ originThreadId: 't1', threadId: null });
  });

  it('stores no origin thread when the dispatch names none', async () => {
    const res = await dispatch();

    expect(await rowOf(res.job.id)).toEqual({ originThreadId: null, threadId: null });
  });

  it('AC-11: a requeue with an origin thread re-points it, and a later requeue without one keeps it', async () => {
    const res = await dispatch();
    const jobId = res.job.id;
    await endFailed(jobId);

    await requeue(jobId, { originThreadId: 't2' });
    expect((await rowOf(jobId)).originThreadId).toBe('t2');

    // The new attempt ends as well; the second requeue comes from the job page, which names no thread.
    await endFailed(jobId);
    await requeue(jobId);
    expect(await rowOf(jobId)).toEqual({ originThreadId: 't2', threadId: null });
  });
});
