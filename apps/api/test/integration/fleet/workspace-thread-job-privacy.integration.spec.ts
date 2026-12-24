/**
 * #760: a workspace thread is private to its creator, but its jobs belong to the creator's home project. Every
 * job view answers its title and id to the creator only, and a flow start names it like a thread that never was.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/workspace-thread-job-privacy.integration.spec.ts
 */
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { fixtureDb } from '../../helpers/action-context';
import { enrollRunner, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';
import { seedThreadJobFor, type ThreadJobSeed } from '../../helpers/thread-fixtures';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000 });

interface JobView { id: string; threadId: string | null; threadTitle: string | null }
interface TitledRow { id: string; threadTitle: string | null }

const PRIVATE_TITLE = 'Private workspace plan';
const SHARED_TITLE = 'Shared project talk';

describeIntegration('workspace thread privacy in job views (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  /** dev's workspace thread with a running job, another with a failed job, and the project's two counterparts. */
  let running: ThreadJobSeed;
  let failed: ThreadJobSeed;
  let sharedRunning: ThreadJobSeed;
  let sharedFailed: ThreadJobSeed;
  const savedThreadsEnabled = process.env['FLEET_THREADS_ENABLED'];

  const get = async <T>(path: string, token: string): Promise<T> => {
    resetThrottle(app);
    return data<T>(await request(server).get(path).set({ Authorization: `Bearer ${token}` }).expect(200));
  };
  const rowOf = <T extends { id: string }>(rows: T[], seed: ThreadJobSeed): T => {
    const row = rows.find((candidate) => candidate.id === seed.jobId);
    if (!row) throw new Error(`job ${seed.jobId} is not listed`);
    return row;
  };

  beforeAll(async () => {
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    app.get<IFleetConfig>(FLEET_CFG, { strict: false }).threadsEnabled = true;
    const runner = await enrollRunner(server, world.tokens.root, 'workspace-privacy');

    const seed = async (kind: 'WORKSPACE' | 'PROJECT', title: string): Promise<ThreadJobSeed> => {
      const job = await seedThreadJobFor(prisma, world, runner, { kind });
      await prisma.chatThread.update({ where: { id: job.threadId }, data: { title } });
      return job;
    };
    const fail = (job: ThreadJobSeed) => prisma.fleetJob.update({ where: { id: job.jobId }, data: { state: 'FAILED', finishedAt: new Date() } });
    running = await seed('WORKSPACE', PRIVATE_TITLE);
    failed = await seed('WORKSPACE', PRIVATE_TITLE);
    sharedRunning = await seed('PROJECT', SHARED_TITLE);
    sharedFailed = await seed('PROJECT', SHARED_TITLE);
    await fail(failed);
    await fail(sharedFailed);
  }, 180_000);

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      if (savedThreadsEnabled === undefined) delete process.env['FLEET_THREADS_ENABLED'];
      else process.env['FLEET_THREADS_ENABLED'] = savedThreadsEnabled;
    }
  });

  /** What one caller reads for each job on every surface that shows a job's thread. */
  const viewsOf = async (token: string, private_: ThreadJobSeed[], shared: ThreadJobSeed[]) => {
    const list = (await get<{ records: JobView[] }>('/api/projects/web/fleet/jobs', token)).records;
    const details = await Promise.all([...private_, ...shared].map((job) => get<JobView>(`/api/projects/web/fleet/jobs/${job.jobId}`, token)));
    const dashboard = await get<{ activeJobs: TitledRow[]; recentJobs: TitledRow[] }>('/api/projects/web/fleet/dashboard', token);
    const home = await get<{ needsYou: { jobs: TitledRow[] } }>('/api/home', token);
    const read = (seeds: ThreadJobSeed[]) => ({
      list: seeds.map((job) => { const row = rowOf(list, job); return [row.threadId, row.threadTitle]; }),
      detail: seeds.map((job) => { const row = rowOf(details, job); return [row.threadId, row.threadTitle]; }),
      active: rowOf(dashboard.activeJobs, seeds[0] as ThreadJobSeed).threadTitle,
      recent: rowOf(dashboard.recentJobs, seeds[1] as ThreadJobSeed).threadTitle,
      homeFailed: rowOf(home.needsYou.jobs, seeds[1] as ThreadJobSeed).threadTitle,
    });
    return { private: read(private_), shared: read(shared) };
  };
  const expected = (seeds: ThreadJobSeed[], title: string | null) => {
    const pairs = seeds.map((job) => (title === null ? [null, null] : [job.threadId, title]));
    return { list: pairs, detail: pairs, active: title, recent: title, homeFailed: title };
  };

  it('shows the creator the title and id of their workspace thread', async () => {
    const views = await viewsOf(world.tokens.dev, [running, failed], [sharedRunning, sharedFailed]);
    expect(views.private).toEqual(expected([running, failed], PRIVATE_TITLE));
    expect(views.shared).toEqual(expected([sharedRunning, sharedFailed], SHARED_TITLE));
  });

  it.each([['a project member', 'viewer'], ['a global admin', 'root']] as const)(
    'shows %s neither, and still shows a project thread', async (_who, who) => {
      const views = await viewsOf(world.tokens[who], [running, failed], [sharedRunning, sharedFailed]);
      expect(views.private).toEqual(expected([running, failed], null));
      expect(views.shared).toEqual(expected([sharedRunning, sharedFailed], SHARED_TITLE));
    });

  it.each([['a project admin', 'root'], ['the creator', 'dev']] as const)(
    'answers a flow start on a workspace thread by %s as on an id that names nothing', async (_who, who) => {
      const roles = { reviewer: 'acp:claude', supervisor: 'native:fast' };
      const specSha = 'c'.repeat(40);
      const starts = [
        { path: 'flows', body: { features: [{ feature: 'flow-a', specPath: '.nax/features/flow-a/spec.md' }], roles, costCapUsd: '5' } },
        { path: 'flow-bundles', body: { repos: [{ repoId: world.repoId, specSha, costCapUsd: '5' }], roles } },
      ];
      for (const { path, body } of starts) {
        const answer = async (threadId: string) => {
          resetThrottle(app);
          const response = await request(server).post(`/api/projects/web/threads/${threadId}/${path}`)
            .set({ Authorization: `Bearer ${world.tokens[who]}` }).send(body);
          return { status: response.status, message: (response.body as { message?: unknown }).message };
        };
        const missing = await answer('cknothingthreadid000000000');
        expect(missing.status).toBe(404);
        expect([path, await answer(running.threadId)]).toEqual([path, missing]);
      }
    });
});
