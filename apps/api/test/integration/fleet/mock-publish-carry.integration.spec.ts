import { canRunDbTests } from '../../helpers/test-environment';
/**
 * mock-publish: a publish carries the thread's approved mock set on both paths, and the runner's `published` line is
 * recorded on the worktree. Real HTTP, placement and stream ingest against PostgreSQL.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/mock-publish-carry.integration.spec.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { MockManageService } from '../../../src/fleet/mocks/mock-manage.service';
import { EMPTY_MOCK_SET_SHA256 } from '../../../src/fleet/mocks/mock-set';
import { MocksService } from '../../../src/fleet/mocks/mocks.service';
import { PlacementService } from '../../../src/fleet/jobs/placement.service';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data } from '../../helpers/http-app';
import { enrollRunner, FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { putThreadLines, seedThreadJobFor, ThreadJobSeed } from '../../helpers/thread-fixtures';
import { fixtureDb, withTestActor } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000 });

const ENV = ['FLEET_ARTIFACT_DIR', 'FLEET_THREADS_ENABLED'] as const;
const page = (text: string) => `<!doctype html><html><body><p>${text}</p></body></html>`;

interface WorktreeBody { mocksAhead: boolean; unpublished: boolean; mockSkipReason: string | null }

describeIntegration('fleet mock publish carry (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let svc: MocksService;
  let manage: MockManageService;
  let artifactDir: string;
  let calls = 0;
  let features = 0;
  const saved: Record<string, string | undefined> = {};

  const actor = () => ({ type: 'USER' as const, id: world.ids.dev });
  const asDev = <T>(fn: () => Promise<T>) => withTestActor(actor(), fn);
  const auth = () => ({ Authorization: `Bearer ${world.tokens.dev}` });

  beforeAll(async () => {
    for (const key of ENV) saved[key] = process.env[key];
    process.env.FLEET_THREADS_ENABLED = 'true';
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-mock-carry-'));
    process.env.FLEET_ARTIFACT_DIR = artifactDir;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    svc = app.get(MocksService, { strict: false });
    manage = app.get(MockManageService, { strict: false });
  }, 120_000);

  afterAll(async () => {
    try { await app?.close(); }
    finally {
      for (const key of ENV) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      rmSync(artifactDir, { recursive: true, force: true });
    }
  });

  const enroll = async (capabilities: Record<string, unknown>) => {
    const runner = await enrollRunner(server, world.tokens.root, `mock-carry-${++features}`);
    await prisma.runner.update({
      where: { id: runner.runnerId },
      data: { protocolVersion: 4, lastSeenAt: new Date(), enabled: true, capacity: 4, capabilities: capabilities as never },
    });
    return runner;
  };
  const approvedMock = async (threadId: string, title: string) => {
    const { mockId } = await asDev(() => svc.publish(
      actor(), { threadId, projectId: world.projectId, jobId: 'carry-job', toolCallId: `call-${++calls}` },
      { title, html: page(title) },
    ));
    await asDev(() => manage.approve(actor(), world.projectId, mockId, 1, false));
    return mockId;
  };
  const publish = async (threadId: string): Promise<string | null> => {
    const res = await request(server).post(`/api/projects/web/threads/${threadId}/publish`).set(auth()).expect(200);
    return data<{ jobId: string | null }>(res).jobId;
  };
  const view = async (threadId: string): Promise<WorktreeBody> => {
    const res = await request(server).get(`/api/projects/web/threads/${threadId}`).set(auth()).expect(200);
    return data<{ worktrees: WorktreeBody[] }>(res).worktrees[0];
  };
  const stored = (threadId: string) => prisma.threadWorktree.findFirstOrThrow({
    where: { threadId }, select: { publishedMockSetSha256: true, mockSkipReason: true, mockSkipSetSha256: true },
  });
  const line = (fields: object = {}) =>
    JSON.stringify({ type: 'published', sha: 'a'.repeat(40), paths: [], ignored: [], specPresent: true, ...fields });

  describe('into a live session', () => {
    const live = async (capabilities: Record<string, unknown>) => {
      const runner = await enroll({ threadWrite: true, ...capabilities });
      const seed = await seedThreadJobFor(prisma, world, runner, { feature: `carry-live-${++features}` });
      await prisma.chatThread.update({ where: { id: seed.threadId }, data: { mode: 'full' } });
      let offset = 0;
      const ingest = async (text: string) => {
        offset = await putThreadLines(server, seed.runnerKey, { id: seed.jobId }, [text], offset);
      };
      const command = async () => prisma.fleetCommand.findFirstOrThrow({
        where: { jobId: seed.jobId, type: 'THREAD_PUBLISH' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      return { seed, ingest, command };
    };

    it('sends the set, and the echoed digest leaves the worktree level', async () => {
      const { seed, ingest, command } = await live({ threadMocks: true });
      await approvedMock(seed.threadId, 'Inbox row');
      const { sha256 } = await svc.publishSet(seed.threadId);

      await publish(seed.threadId);
      expect((await command()).payload).toMatchObject({ mocks: { sha256, mocks: [{ slug: 'inbox-row' }] } });

      await ingest(line({ mockSetSha256: sha256 }));
      expect(await view(seed.threadId)).toMatchObject({ mocksAhead: false, unpublished: false, mockSkipReason: null });
      expect(await stored(seed.threadId)).toMatchObject({ publishedMockSetSha256: sha256 });
    });

    it('records a skip against the digest that was sent, until another approval', async () => {
      const { seed, ingest } = await live({ threadMocks: true });
      await approvedMock(seed.threadId, 'Inbox row');
      const { sha256 } = await svc.publishSet(seed.threadId);
      await publish(seed.threadId);
      // An approval between the publish and its line must not be recorded as skipped.
      await approvedMock(seed.threadId, 'Zed panel');

      await ingest(line({ mockSkip: 'fetch_failed' }));

      expect(await stored(seed.threadId))
        .toEqual({ publishedMockSetSha256: null, mockSkipReason: 'fetch_failed', mockSkipSetSha256: sha256 });
      expect(await view(seed.threadId)).toMatchObject({ mocksAhead: true, mockSkipReason: null });
    });

    it('shows the skip reason while the skipped set is current, and an old-style line changes nothing', async () => {
      const { seed, ingest } = await live({ threadMocks: true });
      await approvedMock(seed.threadId, 'Inbox row');
      await publish(seed.threadId);
      await ingest(line({ mockSkip: 'fetch_failed' }));
      expect(await view(seed.threadId)).toMatchObject({ mocksAhead: false, mockSkipReason: 'fetch_failed' });

      const before = await stored(seed.threadId);
      await ingest(line());
      expect(await stored(seed.threadId)).toEqual(before);

      await approvedMock(seed.threadId, 'Zed panel');
      expect(await view(seed.threadId)).toMatchObject({ mocksAhead: true, mockSkipReason: null });
    });

    it('records unsupported for a runner without threadMocks', async () => {
      const { seed, ingest, command } = await live({});
      await approvedMock(seed.threadId, 'Inbox row');
      const { sha256 } = await svc.publishSet(seed.threadId);

      await publish(seed.threadId);
      expect((await command()).payload).toEqual({});

      await ingest(line());
      expect(await stored(seed.threadId))
        .toEqual({ publishedMockSetSha256: null, mockSkipReason: 'unsupported', mockSkipSetSha256: sha256 });
      expect(await view(seed.threadId)).toMatchObject({ mocksAhead: false, mockSkipReason: 'unsupported' });
    });
  });

  describe('through a PUBLISH job', () => {
    const queued = async (capabilities: Record<string, unknown>) => {
      const runner = await enroll({
        threadWrite: true, threadBackends: { native: ['m1'], acp: [] },
        nax: { version: '1', protocols: ['native'] }, sandbox: { available: true, probedAt: new Date().toISOString() },
        profiles: {}, credentials: [], tools: { git: true, gh: true, glab: true }, executors: ['host'], ...capabilities,
      });
      const feature = `carry-job-${++features}`;
      const thread = await prisma.chatThread.create({ data: {
        projectId: world.projectId, repoId: world.repoId, baseRef: 'trunk', feature, specPath: `.nax/features/${feature}/spec.md`,
        title: 'Carry', mode: 'full', createdById: world.ids.dev, runnerId: runner.runnerId,
        backend: { kind: 'native', model: 'm1' }, skills: [],
        worktrees: { create: { repoId: world.repoId, feature, baseRef: 'trunk', specPath: `.nax/features/${feature}/spec.md` } },
      } });
      const seed: Pick<ThreadJobSeed, 'threadId' | 'runnerKey'> = { threadId: thread.id, runnerKey: runner.apiKey };
      return { ...seed, runner };
    };
    const assignOf = async (jobId: string, leaseEpoch: number) => {
      const command = await prisma.fleetCommand.findFirstOrThrow({ where: { jobId, type: 'ASSIGN', leaseEpoch } });
      return (command.payload as { thread: Record<string, unknown> }).thread;
    };
    const epochOf = async (jobId: string) => (await prisma.fleetJob.findUniqueOrThrow({ where: { id: jobId } })).leaseEpoch;

    it('carries the set in the ASSIGN, and the echoed digest leaves the worktree level', async () => {
      const { threadId, runnerKey } = await queued({ threadMocks: true });
      await approvedMock(threadId, 'Inbox row');
      const { sha256 } = await svc.publishSet(threadId);

      const jobId = (await publish(threadId)) as string;
      const leaseEpoch = await epochOf(jobId);
      expect(await assignOf(jobId, leaseEpoch)).toMatchObject({ action: 'PUBLISH', mocks: { sha256 } });
      expect(await prisma.fleetThreadTurn.findUniqueOrThrow({ where: { jobId } }))
        .toMatchObject({ mockSetSha256: sha256, mockSetSent: true, mockSetLeaseEpoch: leaseEpoch });

      await putThreadLines(server, runnerKey, { id: jobId, leaseEpoch }, [line({ mockSetSha256: sha256 })]);
      expect(await view(threadId)).toMatchObject({ mocksAhead: false, unpublished: false });
    });

    it('records unsupported for a runner without threadMocks', async () => {
      const { threadId, runnerKey } = await queued({});
      await approvedMock(threadId, 'Inbox row');
      const { sha256 } = await svc.publishSet(threadId);

      const jobId = (await publish(threadId)) as string;
      const leaseEpoch = await epochOf(jobId);
      expect(await assignOf(jobId, leaseEpoch)).not.toHaveProperty('mocks');

      await putThreadLines(server, runnerKey, { id: jobId, leaseEpoch }, [line()]);
      expect(await stored(threadId))
        .toEqual({ publishedMockSetSha256: null, mockSkipReason: 'unsupported', mockSkipSetSha256: sha256 });
    });

    it('records the set of the newest assignment after a requeue', async () => {
      const { threadId, runnerKey } = await queued({ threadMocks: true });
      await approvedMock(threadId, 'Inbox row');
      const jobId = (await publish(threadId)) as string;
      const first = await epochOf(jobId);
      await approvedMock(threadId, 'Zed panel');
      const { sha256 } = await svc.publishSet(threadId);
      // The state a requeue leaves: queued again under a bumped lease, then placed.
      await prisma.fleetJob.update({ where: { id: jobId }, data: { state: 'QUEUED', runnerId: null, leaseEpoch: { increment: 1 } } });
      await asDev(() => app.get(PlacementService, { strict: false }).placeJob(jobId));
      const leaseEpoch = await epochOf(jobId);
      expect(leaseEpoch).toBeGreaterThan(first);
      expect(await assignOf(jobId, leaseEpoch)).toMatchObject({ mocks: { sha256 } });

      await putThreadLines(server, runnerKey, { id: jobId, leaseEpoch }, [line({ mockSkip: 'checksum_mismatch' })]);

      expect(await stored(threadId)).toMatchObject({ mockSkipReason: 'checksum_mismatch', mockSkipSetSha256: sha256 });
    });

    it('sends the empty set once the worktree has published mocks that are all gone', async () => {
      const { threadId } = await queued({ threadMocks: true });
      await prisma.threadWorktree.updateMany({ where: { threadId }, data: { publishedMockSetSha256: 'b'.repeat(64) } });

      const jobId = (await publish(threadId)) as string;

      expect(await assignOf(jobId, await epochOf(jobId))).toMatchObject({ mocks: { sha256: EMPTY_MOCK_SET_SHA256, mocks: [] } });
    });
  });
});
