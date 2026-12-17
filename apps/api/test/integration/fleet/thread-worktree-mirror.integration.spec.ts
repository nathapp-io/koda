import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-grow-in-place US-003 — every API writer of a thread's per-worktree state also writes the thread's only
 * `ThreadWorktree` row (PG): the ingest fold (write-path lines, `session_started` stale and its clearing), the
 * rejected live-publish ack, the PR requester in `publish` and `recordPrReview`, while the thread columns keep
 * being written.
 *
 * AC-1..AC-7 and AC-8 enter through the real paths: lines are uploaded as a batch the ingest folds (parsed with
 * `parseThreadLine`), and the rejected publish ack runs through `CommandAckProcessor`. AC-9 calls the publish
 * route on a full-mode REPO thread with a RUNNING SESSION, and AC-10 calls `ThreadsService.recordPrReview`.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/thread-worktree-mirror.integration.spec.ts
 */
import request from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data } from '../../helpers/http-app';
import { enrollRunner, FLEET_CAPS, FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { seedThreadJobFor, ThreadJobSeed } from '../../helpers/thread-fixtures';
import { expectGuardActive, fixtureDb, withTestActor } from '../../helpers/action-context';
import { PrismaThreadIngestRepository } from '../../../src/fleet/threads/ingest/prisma-thread-ingest.repository';
import { isIgnoredLine, parseThreadLine, type ThreadLine } from '../../../src/fleet/threads/ingest/thread-line';
import { CommandAckProcessor } from '../../../src/fleet/sync/command-ack.processor';
import { ThreadsService } from '../../../src/fleet/threads/threads.service';
import { FLEET_CFG, IFleetConfig } from '../../../src/config/fleet.config';
import { FleetCommandType } from '../../../src/common/enums';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const ENV = ['FLEET_ARTIFACT_DIR', 'FLEET_THREADS_ENABLED'] as const;
vi.setConfig({ testTimeout: 30_000 });

const SHA = '1'.repeat(40);
const TIP = 'd'.repeat(40);
const PR_URL = 'https://github.com/acme/app/pull/7';
const PUBLISH_FAILED_AT = '2026-12-06T08:00:00.000Z';

describeIntegration('thread worktree write mirror (PG, US-003)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runner: { runnerId: string; apiKey: string };
  let acks: CommandAckProcessor;
  let threads: ThreadsService;
  let artifactDir: string | undefined;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of ENV) saved[key] = process.env[key];
    process.env.FLEET_THREADS_ENABLED = 'true';
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-thread-worktree-mirror-'));
    process.env.FLEET_ARTIFACT_DIR = artifactDir;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    app.get<IFleetConfig>(FLEET_CFG, { strict: false }).threadsEnabled = true;
    runner = await enrollRunner(server, world.tokens.root, 'thread-worktree-mirror-runner');
    await prisma.runner.update({
      where: { id: runner.runnerId },
      data: {
        protocolVersion: 4, lastSeenAt: new Date(), enabled: true, capacity: 1,
        capabilities: { ...FLEET_CAPS, threadWrite: true, threadPublishPr: true } as object,
      },
    });
    acks = app.get(CommandAckProcessor, { strict: false });
    threads = app.get(ThreadsService, { strict: false });
  }, 120_000);

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      for (const key of ENV) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      if (artifactDir) rmSync(artifactDir, { recursive: true, force: true });
    }
  });

  /** A fresh REPO thread and RUNNING THREAD job held by the suite runner at lease epoch 1, with its worktree. */
  const fresh = (name: string): Promise<ThreadJobSeed> => seedThreadJobFor(prisma, world, runner, { feature: name });
  const ingest = () => app.get(PrismaThreadIngestRepository, { strict: false });
  const parse = (raw: object): ThreadLine => {
    const parsed = parseThreadLine(JSON.stringify(raw));
    if ('bad' in parsed || isIgnoredLine(parsed)) throw new Error(`fixture line did not parse: ${JSON.stringify(raw)}`);
    return parsed;
  };
  /** Folds parsed lines the way the append hook does: as the `thread` system component. */
  const foldLines = (seed: ThreadJobSeed, lines: object[]) =>
    withTestActor({ type: 'SYSTEM', id: 'thread' }, () => ingest().fold({
      jobId: seed.jobId, leaseEpoch: 1, badLines: 0, endOffset: 1024,
      lines: lines.map((line, i) => ({ line: parse(line), endOffset: (i + 1) * 10 })),
    }));
  const worktreeOf = (threadId: string) => prisma.threadWorktree.findFirstOrThrow({ where: { threadId } });
  const writtenPathsOf = async (threadId: string): Promise<string[]> =>
    (await prisma.chatThread.findUniqueOrThrow({ where: { id: threadId }, select: { writtenPaths: true } })).writtenPaths;
  const published = (over: object = {}): object => ({
    type: 'published', sha: SHA, paths: ['docs/a.md'], ignored: [], specPresent: true, ...over,
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('AC-1: ingesting write_doc appends the path to the worktree and the thread row', async () => {
    const seed = await fresh('mirror-ac1');

    await foldLines(seed, [{ type: 'write_doc', path: 'docs/a.md', bytes: 12 }]);

    expect(await worktreeOf(seed.threadId)).toMatchObject({ writtenPaths: ['docs/a.md'] });
    expect(await writtenPathsOf(seed.threadId)).toEqual(['docs/a.md']);
  });

  it('AC-2: ingesting published sets the worktree publishedSha, specPublished and empty writtenPaths', async () => {
    const seed = await fresh('mirror-ac2');
    const wt = await worktreeOf(seed.threadId);
    await prisma.threadWorktree.update({ where: { id: wt.id }, data: { writtenPaths: ['docs/a.md'] } });

    await foldLines(seed, [published({ sha: SHA, specPresent: true })]);

    expect(await worktreeOf(seed.threadId)).toMatchObject({
      publishedSha: SHA, specPublished: true, writtenPaths: [],
    });
  });

  it('AC-3: ingesting published with a PR outcome stores the PR on the worktree and clears prError', async () => {
    const seed = await fresh('mirror-ac3');
    const wt = await worktreeOf(seed.threadId);
    await prisma.threadWorktree.update({ where: { id: wt.id }, data: { prError: 'old_error' } });

    await foldLines(seed, [published({ pr: { url: PR_URL, number: 7, created: true } })]);

    expect(await worktreeOf(seed.threadId)).toMatchObject({ prUrl: PR_URL, prNumber: 7, prError: null });
  });

  it('AC-4: ingesting session_started with stale true marks the worktree stale', async () => {
    const seed = await fresh('mirror-ac4');

    await foldLines(seed, [{ type: 'session_started', at: PUBLISH_FAILED_AT, resumed: true, stale: true }]);

    expect((await worktreeOf(seed.threadId)).stale).toBe(true);
  });

  it('AC-5: a later session_started without stale clears the worktree stale', async () => {
    const seed = await fresh('mirror-ac5');
    await foldLines(seed, [{ type: 'session_started', at: PUBLISH_FAILED_AT, resumed: true, stale: true }]);
    expect((await worktreeOf(seed.threadId)).stale).toBe(true);

    await foldLines(seed, [{ type: 'session_started', at: '2026-12-06T09:00:00.000Z', resumed: true }]);

    expect((await worktreeOf(seed.threadId)).stale).toBe(false);
  });

  it('AC-6: ingesting discarded clears the worktree stale and writtenPaths', async () => {
    const seed = await fresh('mirror-ac6');
    const wt = await worktreeOf(seed.threadId);
    await prisma.threadWorktree.update({ where: { id: wt.id }, data: { writtenPaths: ['docs/a.md'], stale: true } });

    await foldLines(seed, [{ type: 'discarded', tipSha: TIP }]);

    expect(await worktreeOf(seed.threadId)).toMatchObject({ writtenPaths: [], stale: false });
  });

  it('AC-7: ingesting publish_failed sets the worktree lastWrite with the line reason', async () => {
    const seed = await fresh('mirror-ac7');

    await foldLines(seed, [{ type: 'publish_failed', at: PUBLISH_FAILED_AT, reason: 'branch_moved' }]);

    expect((await worktreeOf(seed.threadId)).lastWrite).toEqual({
      kind: 'publish_failed', jobId: seed.jobId, at: PUBLISH_FAILED_AT, reason: 'branch_moved',
    });
  });

  it('AC-8: a rejected THREAD_PUBLISH ack records publish_failed on the worktree', async () => {
    const seed = await fresh('mirror-ac8');
    const command = await prisma.fleetCommand.create({
      data: { runnerId: seed.runnerId, jobId: seed.jobId, type: FleetCommandType.THREAD_PUBLISH, leaseEpoch: 1, payload: {} },
    });

    await withTestActor({ type: 'RUNNER', id: seed.runnerId }, () => acks.process(
      seed.runnerId, 'boot-1', [{ commandId: command.id, leaseEpoch: 1, result: 'rejected', detail: 'branch_moved' }], new Date(),
    ));

    expect((await worktreeOf(seed.threadId)).lastWrite).toMatchObject({
      kind: 'publish_failed', jobId: seed.jobId, reason: 'branch_moved',
    });
  });

  it('AC-9: POST publish with openPr true on a full-mode REPO thread records the caller on its worktree', async () => {
    const seed = await fresh('mirror-ac9');
    await prisma.chatThread.update({ where: { id: seed.threadId }, data: { mode: 'full' } });

    const res = await request(server).post(`/api/projects/web/threads/${seed.threadId}/publish`)
      .set('Authorization', `Bearer ${world.tokens.dev}`).send({ openPr: true }).expect(200);

    expect(data<{ jobId: string | null }>(res).jobId).toBeNull();
    expect(await worktreeOf(seed.threadId)).toMatchObject({
      prRequestedById: world.ids.dev, prRequestedByType: 'USER',
    });
  });

  it('AC-10: recordPrReview with a job id sets prReviewJobId on the worktree and clears prReviewError', async () => {
    const seed = await fresh('mirror-ac10');
    const wt = await worktreeOf(seed.threadId);
    await prisma.threadWorktree.update({ where: { id: wt.id }, data: { prReviewError: 'old_error' } });

    await withTestActor({ type: 'SYSTEM', id: 'thread' }, () => threads.recordPrReview(seed.threadId, { jobId: 'RJ1' }));

    expect(await worktreeOf(seed.threadId)).toMatchObject({ prReviewJobId: 'RJ1', prReviewError: null });
  });
});
