import { canRunDbTests } from '../../helpers/test-environment';
/**
 * Fleet S1 slice 4a: the admin runner view (bootId, bootedAt, online; #158, D116, D117, D131)
 * and the project-member runner summaries (D118).
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/runner-views.integration.spec.ts
 */
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { Prisma, PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data } from '../../helpers/http-app';
import { enrollRunner, FleetHttpWorld, seedFleetHttpWorld, syncBody } from '../../helpers/fleet-fixtures';
import { expectGuardActive, fixtureDb } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

interface AdminRunner { id: string; bootId: string; bootedAt: string | null; online: boolean; enabled: boolean }

describeIntegration('fleet runner views (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runner: { runnerId: string; apiKey: string };
  const savedWait = process.env.FLEET_SYNC_WAIT_MS;
  const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
  const adminGet = async (id: string) =>
    data<AdminRunner>(await request(server).get(`/api/fleet/runners/${id}`).set(auth(world.tokens.root)).expect(200));
  const sync = (bootId: string) =>
    request(server).post('/api/fleet/runner/sync').set(auth(runner.apiKey)).send(syncBody({ bootId })).expect(200);

  beforeAll(async () => {
    process.env.FLEET_SYNC_WAIT_MS = '200'; // an idle sync returns after 200 ms instead of 25 s
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    runner = await enrollRunner(server, world.tokens.root, 'box-1');
  });

  afterAll(async () => {
    await app.close();
    if (savedWait === undefined) delete process.env.FLEET_SYNC_WAIT_MS;
    else process.env.FLEET_SYNC_WAIT_MS = savedWait;
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('shows bootId, bootedAt and online on the admin view (#158)', async () => {
    const r = await adminGet(runner.runnerId);
    expect(r.bootId).toBe('boot-1');
    expect(r.bootedAt).toEqual(expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/));
    expect(r.online).toBe(true);
    const page = data<{ records: AdminRunner[] }>(await request(server).get('/api/fleet/runners').set(auth(world.tokens.root)).expect(200));
    expect(page.records[0]).toEqual(expect.objectContaining({ bootId: 'boot-1', online: true }));
  });

  it('US-002 AC-6: includes the validated native catalog in admin runner list records', async () => {
    const original = await prisma.runner.findUniqueOrThrow({ where: { id: runner.runnerId }, select: { capabilities: true, protocolVersion: true } });
    try {
      await prisma.runner.update({
        where: { id: runner.runnerId },
        data: { protocolVersion: 4, capabilities: { threadBackends: { native: ['openai/gpt-5'], acp: [] }, threadNativeCatalog: ['openai/gpt-5', 'zai/glm-5'] } },
      });
      const page = data<{ records: Array<Record<string, unknown>> }>(await request(server).get('/api/fleet/runners').set(auth(world.tokens.root)).expect(200));
      expect(page.records[0]).toEqual(expect.objectContaining({ threadBackends: { native: ['openai/gpt-5'], acp: [], nativeCatalog: ['openai/gpt-5', 'zai/glm-5'] } }));
    } finally {
      await prisma.runner.update({ where: { id: runner.runnerId }, data: original });
    }
  });

  it('US-003 AC-5: includes validated per-model efforts in runner list summaries', async () => {
    const original = await prisma.runner.findUniqueOrThrow({ where: { id: runner.runnerId }, select: { capabilities: true, protocolVersion: true } });
    try {
      await prisma.runner.update({
        where: { id: runner.runnerId },
        data: {
          protocolVersion: 4,
          capabilities: {
            threadBackends: { native: [], acp: ['cursor'] },
            threadAcpModelEfforts: { cursor: { 'gpt-5.5': ['low', 'high'] } },
          },
        },
      });
      const page = data<{ records: Array<{ threadBackends: { acpModelEfforts?: unknown } }> }>(
        await request(server).get('/api/fleet/runners').set(auth(world.tokens.root)).expect(200),
      );
      expect(page.records[0]?.threadBackends.acpModelEfforts).toEqual({ cursor: { 'gpt-5.5': ['low', 'high'] } });
    } finally {
      await prisma.runner.update({ where: { id: runner.runnerId }, data: original });
    }
  });

  it('moves bootedAt on a new boot id only', async () => {
    const before = (await adminGet(runner.runnerId)).bootedAt;
    await sync('boot-1');
    expect((await adminGet(runner.runnerId)).bootedAt).toBe(before);
    await sync('boot-2');
    const after = await adminGet(runner.runnerId);
    expect(after.bootId).toBe('boot-2');
    expect(Date.parse(after.bootedAt ?? '')).toBeGreaterThan(Date.parse(before ?? ''));
  });

  it('keeps bootedAt null for a runner row from before the migration', async () => {
    await prisma.runner.update({ where: { id: runner.runnerId }, data: { bootId: 'boot-2', bootedAt: null } });
    expect((await adminGet(runner.runnerId)).bootedAt).toBeNull();
    await sync('boot-2');
    expect((await adminGet(runner.runnerId)).bootedAt).toBeNull();
  });

  interface Summary { id: string; name: string; online: boolean; profiles: string[]; profileDescriptions: Record<string, string> }

  it('shows project members runner summaries with machine profile names only (D118)', async () => {
    const page = data<{ records: Array<Record<string, unknown>> }>(
      await request(server).get('/api/projects/web/fleet/runners').set(auth(world.tokens.viewer)).expect(200),
    );
    expect(page.records).toHaveLength(1);
    expect(Object.keys(page.records[0]).sort()).toEqual(['arch', 'enabled', 'id', 'labels', 'name', 'online', 'os', 'profileDescriptions', 'profiles', 'projectThreads', 'threadBackends', 'workspaceThreads']);
    const summary = page.records[0] as unknown as Summary;
    expect(summary).toEqual(expect.objectContaining({ id: runner.runnerId, name: 'box-1', online: true, profiles: ['fast'], profileDescriptions: {} }));
  });

  it('refuses project runner summaries to outsiders and to runner keys', async () => {
    await request(server).get('/api/projects/web/fleet/runners').set(auth(world.tokens.outsider)).expect(403);
    await request(server).get('/api/projects/web/fleet/runners').set(auth(runner.apiKey)).expect(401);
    await request(server).get('/api/projects/nope/fleet/runners').set(auth(world.tokens.root)).expect(404);
  });

  /** worktree-cleanup US-004 AC-11: the admin runner list carries the stored disk measurement, or null. */
  it('US-004 AC-11: lists diskUsage as stored for a runner that reported one and null for one that has not', async () => {
    const usage = { threadsBytes: 4096, workspaceBytes: 8192, measuredAt: '2026-10-01T11:30:00.000Z' };
    type Listed = { id: string; diskUsage: unknown };
    const recordOf = async (id: string) => {
      const page = data<{ records: Listed[] }>(
        await request(server).get('/api/fleet/runners').set(auth(world.tokens.root)).expect(200),
      );
      return page.records.find((row) => row.id === id)?.diskUsage;
    };
    expect(await recordOf(runner.runnerId)).toBeNull();
    await prisma.runner.update({ where: { id: runner.runnerId }, data: { diskUsage: usage } });
    try {
      expect(await recordOf(runner.runnerId)).toEqual(usage);
    } finally {
      await prisma.runner.update({ where: { id: runner.runnerId }, data: { diskUsage: Prisma.DbNull } });
    }
    expect(await recordOf(runner.runnerId)).toBeNull();
  });

  it('reports offline once lastSeenAt is older than FLEET_RUNNER_OFFLINE_SEC, whatever enabled says', async () => {
    await prisma.runner.update({ where: { id: runner.runnerId }, data: { lastSeenAt: new Date(Date.now() - 10 * 60_000) } });
    const r = await adminGet(runner.runnerId);
    expect(r.online).toBe(false);
    expect(r.enabled).toBe(true);
  });
});
