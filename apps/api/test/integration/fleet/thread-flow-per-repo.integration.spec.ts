import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { PrismaFleetFlowRepository } from '../../../src/fleet/flows/prisma-fleet-flow.repository';
import { ThreadsService } from '../../../src/fleet/threads/threads.service';
import { PrismaThreadIngestRepository } from '../../../src/fleet/threads/ingest/prisma-thread-ingest.repository';
import { isIgnoredLine, parseThreadLine } from '../../../src/fleet/threads/ingest/thread-line';
import { fixtureDb, withTestActor } from '../../helpers/action-context';
import { bootHttpApp } from '../../helpers/http-app';
import { seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { seedThreadJobFor } from '../../helpers/thread-fixtures';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';

const integration = canRunDbTests() ? describe : describe.skip;
const OLD = 'a'.repeat(40);
const NEXT = 'b'.repeat(40);

integration('thread flows scoped by repository', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let secondRepoId: string;
  let sequence = 0;

  const newThread = async (kind: 'PROJECT' | 'REPO' = 'PROJECT') => {
    const runner = await db.runner.create({ data: {
      name: `per-repo-${++sequence}`, apiKeyHash: `per-repo-${sequence}`, os: 'linux', arch: 'x64', labels: [], capacity: 5,
      enabled: true, protocolVersion: 4, daemonVersion: '1', bootId: 'boot', lastSeenAt: new Date(), capabilities: {}, createdById: world.ids.root,
    } });
    const seed = await seedThreadJobFor(db, world, { runnerId: runner.id, apiKey: 'unused' }, { kind, feature: `per-repo-${sequence}` });
    await db.fleetJob.update({ where: { id: seed.jobId }, data: { state: 'COMPLETED' } });
    return { ...seed, runnerId: runner.id };
  };
  const addWorktree = (threadId: string, feature: string, repoId: string, overrides = {}) => db.threadWorktree.create({ data: {
    threadId, repoId, feature, baseRef: 'main', specPath: `.nax/features/${feature}/spec.md`, specPublished: true, publishedSha: OLD, ...overrides,
  } });
  const addFlow = (threadId: string, feature: string, repoId: string, specSha = OLD) => db.fleetFlow.create({ data: {
    projectId: world.projectId, repoId, threadId, entry: 'THREAD', createdByType: 'USER', createdById: world.ids.dev,
    branch: `feat/${feature}`, specSha, setSha: specSha, reviewerRole: 'native:m1', supervisorRole: 'native:m1', costCapUsd: '10', state: 'APPROVED',
    features: { create: { position: 0, feature, specPath: `.nax/features/${feature}/spec.md`, dependsOn: [], state: 'PENDING' } },
  } });
  const foldPublished = async (jobId: string, repoId: string) => withTestActor({ type: 'SYSTEM', id: 'thread' }, () => app.get(PrismaThreadIngestRepository).fold({
    jobId, leaseEpoch: 1, badLines: 0, endOffset: 10,
    lines: [{ line: parseThreadLine(JSON.stringify({ type: 'published', repoId, sha: NEXT, previousSha: OLD, paths: [], ignored: [], specPresent: true })), endOffset: 1 }]
      .flatMap(({ line, endOffset }) => ('bad' in line || isIgnoredLine(line) ? [] : [{ line, endOffset }])),
  }));

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(app.getHttpServer(), db);
    app.get<IFleetConfig>(FLEET_CFG).threadsEnabled = true;
    const repo = await db.fleetRepo.findUniqueOrThrow({ where: { id: world.repoId } });
    secondRepoId = (await db.fleetRepo.create({ data: {
      projectId: world.projectId, provider: repo.provider, host: repo.host, owner: repo.owner, name: 'second-per-repo', defaultBranch: 'main', createdById: world.ids.root,
    } })).id;
  }, 60_000);
  afterAll(async () => { await app?.close(); });

  it('AC-1: repository filtering returns null for a different repository live flow', async () => {
    const seed = await newThread();
    await addWorktree(seed.threadId, seed.feature, world.repoId);
    await addFlow(seed.threadId, seed.feature, world.repoId);
    await expect(app.get(PrismaFleetFlowRepository).findLiveForThread(seed.threadId, secondRepoId)).resolves.toBeNull();
  });
  it('AC-2: matching-repository lookup selects r1 while legacy lookup remains unfiltered', async () => {
    const seed = await newThread();
    await addWorktree(seed.threadId, seed.feature, world.repoId);
    await addWorktree(seed.threadId, `${seed.feature}-second`, secondRepoId);
    const first = await addFlow(seed.threadId, seed.feature, world.repoId);
    const second = await addFlow(seed.threadId, `${seed.feature}-second`, secondRepoId);
    const repository = app.get(PrismaFleetFlowRepository);
    await expect(repository.findLiveForThread(seed.threadId, world.repoId)).resolves.toMatchObject({ id: first.id });
    await expect(repository.findLiveForThread(seed.threadId)).resolves.toMatchObject({ id: second.id });
    const legacySeed = await newThread();
    await addWorktree(legacySeed.threadId, legacySeed.feature, world.repoId);
    const legacyFlow = await addFlow(legacySeed.threadId, legacySeed.feature, world.repoId);
    await expect(repository.findLiveForThread(legacySeed.threadId)).resolves.toMatchObject({ id: legacyFlow.id });
  });
  it('AC-3: PROJECT flow lock returns the selected worktree publish SHA', async () => {
    const seed = await newThread();
    await addWorktree(seed.threadId, seed.feature, world.repoId, { publishedSha: NEXT });
    await withTestActor({ type: 'SYSTEM', id: 'thread' }, async () => {
      await expect(app.get(ThreadsService).lockForFlow(world.projectId, seed.threadId, world.repoId)).resolves.toMatchObject({ publishedSha: NEXT });
    });
  });
  it('AC-4: an unqualified PROJECT flow lock retains the REPO-only refusal', async () => {
    const seed = await newThread();
    await addWorktree(seed.threadId, seed.feature, world.repoId);
    await withTestActor({ type: 'SYSTEM', id: 'thread' }, () => expect(app.get(ThreadsService).lockForFlow(world.projectId, seed.threadId)).rejects.toMatchObject({ prefix: 'threads.notRepoThread' }));
  });
  it('AC-5: a repository without a thread worktree is refused', async () => {
    const seed = await newThread();
    await addWorktree(seed.threadId, seed.feature, world.repoId);
    await withTestActor({ type: 'SYSTEM', id: 'thread' }, () => expect(app.get(ThreadsService).lockForFlow(world.projectId, seed.threadId, secondRepoId)).rejects.toMatchObject({ prefix: 'threads.noWorktree' }));
  });
  it('AC-6: WORKSPACE thread flow lock is refused as an unknown thread', async () => {
    const seed = await newThread();
    await db.chatThread.update({ where: { id: seed.threadId }, data: { kind: 'WORKSPACE' } });
    await withTestActor({ type: 'SYSTEM', id: 'thread' }, () => expect(app.get(ThreadsService).lockForFlow(world.projectId, seed.threadId, world.repoId)).rejects.toMatchObject({ prefix: 'threads.notFound' }));
  });
  it('AC-7: an unpublished selected PROJECT worktree is refused', async () => {
    const seed = await newThread();
    await addWorktree(seed.threadId, seed.feature, world.repoId, { specPublished: false });
    await withTestActor({ type: 'SYSTEM', id: 'thread' }, () => expect(app.get(ThreadsService).lockForFlow(world.projectId, seed.threadId, world.repoId)).rejects.toMatchObject({ prefix: 'threads.notPublished' }));
  });
  it('AC-8: publication of r2 re-specs the r2 live flow without changing the earlier r1 flow', async () => {
    const seed = await newThread();
    await addWorktree(seed.threadId, seed.feature, world.repoId);
    await addWorktree(seed.threadId, `${seed.feature}-second`, secondRepoId);
    const first = await addFlow(seed.threadId, seed.feature, world.repoId);
    const second = await addFlow(seed.threadId, `${seed.feature}-second`, secondRepoId);
    await foldPublished(seed.jobId, secondRepoId);
    expect(await db.fleetFlow.findUniqueOrThrow({ where: { id: second.id } })).toMatchObject({ specSha: NEXT });
    expect(await db.fleetFlow.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({ specSha: OLD });
  });
  it('AC-9: the unchanged REPO flow route still rejects a second live flow', async () => {
    const seed = await newThread('REPO');
    await db.threadWorktree.updateMany({ where: { threadId: seed.threadId }, data: { specPublished: true, publishedSha: OLD } });
    await addFlow(seed.threadId, seed.feature, world.repoId);
    const response = await request(app.getHttpServer()).post(`/api/projects/web/threads/${seed.threadId}/flows`)
      .set({ Authorization: `Bearer ${world.tokens.dev}` }).send({
        features: [{ feature: seed.feature, specPath: `.nax/features/${seed.feature}/spec.md`, dependsOn: [] }],
        roles: { reviewer: 'native:m1', supervisor: 'native:m1' }, costCapUsd: '10',
      }).expect(409);
    expect(response.body.message).toContain('already has a live flow');
  });
});
