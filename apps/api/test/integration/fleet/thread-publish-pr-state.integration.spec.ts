import { canRunDbTests } from '../../helpers/test-environment';
import request from 'supertest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data } from '../../helpers/http-app';
import { enrollRunner, FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { putThreadLines, seedThreadJobFor, ThreadJobSeed } from '../../helpers/thread-fixtures';
import { fixtureDb } from '../../helpers/action-context';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
const ENV = ['FLEET_ARTIFACT_DIR', 'FLEET_THREADS_ENABLED'] as const;
const URL = 'https://github.com/o/r/pull/7';

describeIntegration('thread publish PR persistence and detail (US-002)', () => {
  let app: NathApplication;
  let artifactDir: string | undefined;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runner: { runnerId: string; apiKey: string };
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of ENV) saved[key] = process.env[key];
    process.env.FLEET_THREADS_ENABLED = 'true';
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-thread-pr-'));
    process.env.FLEET_ARTIFACT_DIR = artifactDir;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    runner = await enrollRunner(server, world.tokens.root, 'thread-pr-runner');
    await prisma.runner.update({ where: { id: runner.runnerId }, data: { protocolVersion: 4, lastSeenAt: new Date(), enabled: true, capacity: 1 } });
  });

  afterAll(async () => {
    try { await app?.close(); }
    finally {
      for (const key of ENV) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      if (artifactDir) rmSync(artifactDir, { recursive: true, force: true });
    }
  });

  const fresh = (feature: string): Promise<ThreadJobSeed> => seedThreadJobFor(prisma, world, runner, { feature });
  const ingest = async (seed: ThreadJobSeed, line: object): Promise<void> => {
    await putThreadLines(server, seed.runnerKey, { id: seed.jobId }, [JSON.stringify(line)]);
  };
  const published = (pr?: object): object => ({ type: 'published', sha: 'a'.repeat(40), paths: ['docs/spec.md'], ignored: [], specPresent: true, ...(pr ? { pr } : {}) });
  const getDetail = async (threadId: string) => {
    const response = await request(server).get(`/api/projects/web/threads/${threadId}`).set('Authorization', `Bearer ${world.tokens.dev}`).expect(200);
    return data<Record<string, unknown>>(response);
  };

  // thread-grow-in-place US-016: the thread's PR and review state lives on its worktree row, which is what the
  // thread detail publishes under `worktrees` (the thread record carries none of the eleven fields).
  const worktreeOf = (threadId: string) => prisma.threadWorktree.findFirstOrThrow({ where: { threadId } });

  it('AC-4: ingest persists PR URL and number on the thread worktree', async () => {
    const seed = await fresh('thread-pr-ac4');
    await ingest(seed, published({ url: URL, number: 7, created: true }));
    expect(await worktreeOf(seed.threadId)).toMatchObject({ prUrl: URL, prNumber: 7, prError: null });
  });

  it('AC-5: a PR error keeps the current PR identity and sets prError', async () => {
    const seed = await fresh('thread-pr-ac5');
    await prisma.threadWorktree.updateMany({ where: { threadId: seed.threadId }, data: { prUrl: URL, prNumber: 7 } });
    await ingest(seed, published({ error: 'push_failed' }));
    expect(await prisma.threadWorktree.findFirstOrThrow({ where: { threadId: seed.threadId }, select: { prUrl: true, prNumber: true, prError: true } }))
      .toEqual({ prUrl: URL, prNumber: 7, prError: 'push_failed' });
  });

  it('AC-6: ingest persists PR metadata carried on the published line', async () => {
    const seed = await fresh('thread-pr-ac6');
    await ingest(seed, published({ url: URL, number: 7, created: true }));
    expect(await prisma.threadWorktree.findFirstOrThrow({ where: { threadId: seed.threadId }, select: { prUrl: true, prNumber: true } }))
      .toEqual({ prUrl: URL, prNumber: 7 });
  });

  it('AC-7: a worktree with a previous PR number can ingest a later published line', async () => {
    const seed = await fresh('thread-pr-ac7');
    await prisma.threadWorktree.updateMany({ where: { threadId: seed.threadId }, data: { prUrl: URL, prNumber: 7 } });
    await ingest(seed, published());
    expect(await prisma.threadWorktree.findFirstOrThrow({ where: { threadId: seed.threadId }, select: { prUrl: true, prNumber: true } }))
      .toEqual({ prUrl: URL, prNumber: 7 });
  });

  it('AC-8: FleetThreadTurn defaults openPr to false and prBody to null', async () => {
    const seed = await fresh('thread-pr-ac8');
    const turn = await prisma.fleetThreadTurn.findUniqueOrThrow({ where: { jobId: seed.jobId } });
    expect(turn).toMatchObject({ openPr: false, prBody: null });
  });

  it('AC-9: thread detail returns the stored PR values on its worktree', async () => {
    const seed = await fresh('thread-pr-ac9');
    await prisma.threadWorktree.updateMany({ where: { threadId: seed.threadId }, data: { prUrl: URL, prNumber: 7, prReviewJobId: 'J1' } });
    expect((await getDetail(seed.threadId)).worktrees).toEqual([
      expect.objectContaining({ prUrl: URL, prNumber: 7, prReviewJobId: 'J1' }),
    ]);
  });

  it('AC-10: thread detail returns null PR fields when no PR is stored', async () => {
    const seed = await fresh('thread-pr-ac10');
    expect((await getDetail(seed.threadId)).worktrees).toEqual([
      expect.objectContaining({ prUrl: null, prNumber: null, prError: null, prReviewJobId: null, prReviewError: null }),
    ]);
  });

  // worktree-cleanup US-002 AC-10: a new PR on a worktree is never judged by the previous PR's state.
  it('AC-10: a published line for a different PR number resets prState and prHeadSha', async () => {
    const seed = await fresh('thread-pr-cleanup-ac10');
    await prisma.threadWorktree.updateMany({
      where: { threadId: seed.threadId }, data: { prUrl: URL, prNumber: 7, prState: 'merged', prHeadSha: 'abc' },
    });

    await ingest(seed, published({ url: 'https://github.com/o/r/pull/9', number: 9, created: true }));

    expect(await prisma.threadWorktree.findFirstOrThrow({
      where: { threadId: seed.threadId }, select: { prNumber: true, prState: true, prHeadSha: true },
    })).toEqual({ prNumber: 9, prState: null, prHeadSha: null });
  });
});
