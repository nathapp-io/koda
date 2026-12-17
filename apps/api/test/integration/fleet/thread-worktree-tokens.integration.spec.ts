import { canRunDbTests } from '../../helpers/test-environment';
import request from 'supertest';
import { generateKeyPairSync } from 'crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { enrollRunner, FLEET_CAPS, type FleetHttpWorld, seedFleetHttpWorld, syncBody } from '../../helpers/fleet-fixtures';
import { type FakeForge, startFakeForge } from '../../helpers/fake-forge';
import type { AssignPayload, RunnerCapabilities, SyncRequest, SyncResponse } from '../../../src/fleet/common/protocol';

const describeDb = canRunDbTests() ? describe : describe.skip;
const CAPS: RunnerCapabilities = { ...FLEET_CAPS, projectThreads: true, threadWrite: true, threadModes: true, threadWorktrees: true, threadBackends: { native: ['m1'], acp: [] } };
const ENV = ['GITHUB_API_URL', 'GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY_FILE', 'GITHUB_APP_SLUG', 'FLEET_SYNC_WAIT_MS', 'FLEET_THREADS_ENABLED'] as const;

describeDb('thread worktree placement and token grants (PG + HTTP)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let forge: FakeForge;
  let dir: string;
  let libId: string;
  let seq = 0;
  const saved: Record<string, string | undefined> = {};
  let mints: Array<{ repositories: string[]; permissions?: { contents?: string } }> = [];
  const sync = async (apiKey: string, over: Partial<SyncRequest> = {}) => data<SyncResponse>(await request(server)
    .post('/api/fleet/runner/sync').set({ Authorization: `Bearer ${apiKey}` })
    .send(syncBody({ protocolVersion: 4, bootId: 'boot-1', freeSlots: 0, ...over })).expect(200));
  const seed = async (action: 'SESSION' | 'PUBLISH' | 'DISCARD', kind: 'PROJECT' | 'REPO' = 'PROJECT', capable = true, state = 'RUNNING') => {
    const runner = await enrollRunner(server, world.tokens.root, `wt-${++seq}`, { capabilities: { ...CAPS, threadWorktrees: capable ? true : undefined } });
    const thread = await prisma.chatThread.create({ data: {
      projectId: world.projectId, kind, title: 'Worktrees', createdById: world.ids.dev,
      repoId: kind === 'REPO' ? world.repoId : null, feature: kind === 'REPO' ? `f-${seq}` : null,
      baseRef: kind === 'REPO' ? 'trunk' : null, specPath: kind === 'REPO' ? `.nax/features/f-${seq}/spec.md` : null,
      backend: { kind: 'native', model: 'm1' }, skills: [], runnerId: runner.runnerId,
    } });
    const job = await prisma.fleetJob.create({ data: {
      projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'THREAD', feature: `thread-${thread.id}`,
      profiles: [], selectorLabels: [], maxCostUsd: '5', requestedById: world.ids.dev, state,
      runnerId: state === 'QUEUED' ? null : runner.runnerId, pinnedRunnerId: runner.runnerId, leaseEpoch: state === 'QUEUED' ? 0 : 1,
      threadId: thread.id, ...(state === 'RUNNING' ? { firstStartedAt: new Date() } : {}),
    } });
    await prisma.fleetThreadTurn.create({ data: {
      jobId: job.id, threadId: thread.id, action, ...(action !== 'SESSION' ? { repoId: world.repoId } : {}),
      instructions: 'go', backend: { kind: 'native', model: 'm1' }, skills: [], resume: false,
    } });
    return { job, thread, runner };
  };
  const worktree = (threadId: string, repoId: string, feature: string, createdAt = new Date()) => prisma.threadWorktree.create({ data: {
    threadId, repoId, feature, baseRef: repoId === libId ? 'develop' : 'trunk', specPath: `.nax/features/${feature}/spec.md`, createdAt,
  } });
  const assignedThread = (res: SyncResponse, jobId: string) => {
    const command = res.commands.find(c => c.type === 'ASSIGN' && c.jobId === jobId);
    expect(command).toBeDefined();
    if (!command) throw new Error('expected ASSIGN command');
    const thread = (command.payload as AssignPayload).thread;
    if (!thread) throw new Error('expected thread assign');
    return thread;
  };
  beforeAll(async () => {
    for (const key of ENV) saved[key] = process.env[key];
    forge = await startFakeForge();
    dir = mkdtempSync(join(tmpdir(), 'thread-wt-'));
    const keyFile = join(dir, 'app.pem');
    writeFileSync(keyFile, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }));
    Object.assign(process.env, { GITHUB_API_URL: forge.url, GITHUB_APP_ID: '4242', GITHUB_APP_PRIVATE_KEY_FILE: keyFile,
      GITHUB_APP_SLUG: 'koda-fleet', FLEET_SYNC_WAIT_MS: '0', FLEET_THREADS_ENABLED: 'true' });
    forge.routes.set('POST /app/installations/77/access_tokens', req => {
      const body = req.body as (typeof mints)[number];
      mints.push(body);
      return { status: 201, body: { token: `ghs_${body.repositories[0]}_${body.permissions?.contents ?? 'write'}`, expires_at: new Date(Date.now() + 3600_000).toISOString() } };
    });
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    libId = (await prisma.fleetRepo.create({ data: { projectId: world.projectId, provider: 'github', owner: 'acme', name: 'lib', defaultBranch: 'develop', githubInstallationId: 77, createdById: world.ids.root } })).id;
  }, 30_000);
  beforeEach(() => { mints = []; resetThrottle(app); });
  afterAll(async () => {
    await app?.close();
    await forge?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
    for (const key of ENV) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
  });

  it('AC-6: assigns all PROJECT worktrees oldest first with repository clone URLs', async () => {
    const { thread, job, runner } = await seed('SESSION', 'PROJECT', true, 'QUEUED');
    // Insert the newer row first so insertion order cannot satisfy the assertion.
    await worktree(thread.id, libId, 'lib-f', new Date('2026-02-01'));
    await worktree(thread.id, world.repoId, 'app-f', new Date('2026-01-01'));
    const res = await sync(runner.apiKey, { capabilities: CAPS });
    expect(assignedThread(res, job.id).worktrees).toEqual([
      { repoId: world.repoId, owner: 'acme', name: 'app', defaultBranch: 'trunk', cloneUrl: `${forge.url}/acme/app.git`, feature: 'app-f', baseRef: 'trunk', provider: 'github', host: 'https://github.com' },
      { repoId: libId, owner: 'acme', name: 'lib', defaultBranch: 'develop', cloneUrl: `${forge.url}/acme/lib.git`, feature: 'lib-f', baseRef: 'develop', provider: 'github', host: 'https://github.com' },
    ]);
  });
  it.each(['PUBLISH', 'DISCARD'] as const)('AC-7: assigns %s targetRepoId from the turn', async action => {
    const { job, thread, runner } = await seed(action, 'PROJECT', true, 'QUEUED');
    // US-013 (F1): the addressed worktree row rides along, so the runner publishes and discards on its own feature
    // (a PROJECT thread's `feature` on the ASSIGN is the `thread-<id>` placeholder).
    await worktree(thread.id, world.repoId, 'app-f');
    const assigned = assignedThread(await sync(runner.apiKey, { capabilities: CAPS }), job.id);
    expect(assigned.targetRepoId).toBe(world.repoId);
    expect(assigned.worktrees).toEqual([expect.objectContaining({
      repoId: world.repoId, owner: 'acme', name: 'app', feature: 'app-f', baseRef: 'trunk',
    })]);
  });
  it('AC-8: legacy REPO PUBLISH assign has neither new key', async () => {
    const { job, runner } = await seed('PUBLISH', 'REPO', false, 'QUEUED');
    const assigned = assignedThread(await sync(runner.apiKey, { capabilities: { ...CAPS, threadWorktrees: undefined } }), job.id);
    expect(assigned).not.toHaveProperty('targetRepoId');
    expect(assigned).not.toHaveProperty('worktrees');
    // A capable REPO action follows the new target path as well.
    const next = await seed('PUBLISH', 'REPO', true, 'QUEUED');
    expect(assignedThread(await sync(next.runner.apiKey, { capabilities: CAPS }), next.job.id).targetRepoId).toBe(world.repoId);
  });
  it('legacy read PROJECT SESSION omits even an empty worktrees array', async () => {
    const { job, runner } = await seed('SESSION', 'PROJECT', false, 'QUEUED');
    const assigned = assignedThread(await sync(runner.apiKey, { capabilities: { ...CAPS, threadWorktrees: undefined } }), job.id);
    expect(assigned).not.toHaveProperty('worktrees');
    expect(assigned).not.toHaveProperty('targetRepoId');
  });
  it('placement refuses PROJECT worktrees on an incapable runner', async () => {
    const { job, thread, runner } = await seed('SESSION', 'PROJECT', false, 'QUEUED');
    await worktree(thread.id, world.repoId, 'app-f');
    const res = await sync(runner.apiKey, { capabilities: { ...CAPS, threadWorktrees: undefined } });
    expect(res.commands.some(c => c.type === 'ASSIGN' && c.jobId === job.id)).toBe(false);
    expect(await prisma.fleetJob.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ state: 'QUEUED' });
  });
  it('AC-10: named worktree repositories receive distinct write tokens, not read-only mints', async () => {
    const { job, thread, runner } = await seed('SESSION');
    await worktree(thread.id, world.repoId, 'app-f');
    await worktree(thread.id, libId, 'lib-f');
    const res = await sync(runner.apiKey, { tokenRequests: [world.repoId, libId].map(repoId => ({ jobId: job.id, leaseEpoch: 1, repoId })) });
    expect(res.gitTokenErrors).toEqual([]);
    expect(res.gitTokens).toEqual([
      expect.objectContaining({ jobId: job.id, repoId: world.repoId, token: 'ghs_app_write' }),
      expect.objectContaining({ jobId: job.id, repoId: libId, token: 'ghs_lib_write' }),
    ]);
    expect(mints).toEqual([
      expect.objectContaining({ repositories: ['app'] }), expect.objectContaining({ repositories: ['lib'] }),
    ]);
    expect(mints.every(m => m.permissions?.contents !== 'read')).toBe(true);
  });
  it('AC-11: a fetchable repository with no worktree still receives a read-only mint', async () => {
    const { job, thread, runner } = await seed('SESSION');
    await worktree(thread.id, world.repoId, 'app-f');
    const res = await sync(runner.apiKey, { tokenRequests: [{ jobId: job.id, leaseEpoch: 1, repoId: libId }] });
    expect(res.gitTokenErrors).toEqual([]);
    expect(res.gitTokens).toEqual([expect.objectContaining({ repoId: libId, token: 'ghs_lib_read' })]);
    expect(mints[0].permissions?.contents).toBe('read');
    // The neighboring worktree takes the new write path without widening this mirror grant.
    const writable = await sync(runner.apiKey, { tokenRequests: [{ jobId: job.id, leaseEpoch: 1, repoId: world.repoId }] });
    expect(writable.gitTokens).toEqual([expect.objectContaining({ repoId: world.repoId, token: 'ghs_app_write' })]);
  });
  it.each(['PUBLISH', 'DISCARD'] as const)('AC-12: PROJECT %s receives its own default repository token', async action => {
    const { job, runner } = await seed(action);
    const res = await sync(runner.apiKey, { tokenRequests: [{ jobId: job.id, leaseEpoch: 1 }] });
    expect(res.gitTokenErrors).toEqual([]);
    expect(res.gitTokens).toEqual([expect.objectContaining({ jobId: job.id, token: 'ghs_app_write' })]);
    expect(res.gitTokens[0]).not.toHaveProperty('repoId');
  });
  it('AC-13: PROJECT SESSION still refuses default tokens, even with worktrees', async () => {
    const { job, thread, runner } = await seed('SESSION');
    await worktree(thread.id, libId, 'lib-f');
    const res = await sync(runner.apiKey, { tokenRequests: [{ jobId: job.id, leaseEpoch: 1 }] });
    expect(res.gitTokens).toEqual([]);
    expect(res.gitTokenErrors).toEqual([{ jobId: job.id, reason: 'repo_not_assigned' }]);
    expect(mints).toEqual([]);
    // Named worktree credentials remain available on that same session.
    const named = await sync(runner.apiKey, { tokenRequests: [{ jobId: job.id, leaseEpoch: 1, repoId: libId }] });
    expect(named.gitTokens).toEqual([expect.objectContaining({ repoId: libId, token: 'ghs_lib_write' })]);
  });
});
