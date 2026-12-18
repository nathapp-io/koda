import { canRunDbTests } from '../../helpers/test-environment';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { NathApplication } from '@nathapp/nestjs-app';
import { Prisma, PrismaClient } from '../../../src/generated/prisma/client';
import { FleetJobsService } from '../../../src/fleet/jobs/fleet-jobs.service';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp } from '../../helpers/http-app';
import { enrollRunner, FleetHttpWorld, rosterFleetAgent, seedFleetHttpAgent, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { putThreadLines, seedThreadJobFor, ThreadJobSeed } from '../../helpers/thread-fixtures';
import { fixtureDb } from '../../helpers/action-context';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
const ENV = ['FLEET_ARTIFACT_DIR', 'FLEET_THREADS_ENABLED'] as const;
const URL = 'https://github.com/acme/app/pull/7';
const PR_NUMBER = 7;
const PROFILES = ['fast'];
const MAX_COST_USD = 2.5;

/**
 * thread-publish-pr US-005: the API dispatches one bot review when it records a thread's first draft PR.
 *
 * The ACs below drive the real path — a runner uploads a `published` line to the thread stream, the ingest folds
 * it and emits `THREAD_SPEC_PUBLISHED` after the commit, and `ThreadPrReviewListener` dispatches the `REVIEW` job
 * on the publisher's behalf. `FleetJobsService.dispatch` is spied on (and still runs for real), so the count is
 * the listener's, and the created job is the one the thread links.
 */
describeIntegration('thread first-PR review dispatch (thread-publish-pr US-005)', () => {
  let app: NathApplication;
  let artifactDir: string | undefined;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runner: { runnerId: string; apiKey: string };
  let dispatch: ReturnType<typeof vi.spyOn>;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of ENV) saved[key] = process.env[key];
    process.env.FLEET_THREADS_ENABLED = 'true';
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-thread-pr-review-'));
    process.env.FLEET_ARTIFACT_DIR = artifactDir;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    runner = await enrollRunner(server, world.tokens.root, 'thread-pr-review-runner');
    await prisma.runner.update({ where: { id: runner.runnerId }, data: { protocolVersion: 4, lastSeenAt: new Date(), enabled: true, capacity: 1 } });
    // The repo settings a review runs with, read through the thread's context.
    await prisma.fleetRepo.update({
      where: { id: world.repoId },
      data: { autoReviewProfiles: PROFILES, autoReviewMaxCostUsd: new Prisma.Decimal(String(MAX_COST_USD)) },
    });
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

  beforeEach(() => {
    dispatch = vi.spyOn(app.get(FleetJobsService), 'dispatch');
  });

  afterEach(async () => {
    dispatch.mockRestore();
    // Every test in this file publishes PR 7 on the suite's one repository, and the active-job index allows a
    // single open review for it. Ending the previous test's review keeps each test's dispatch its own.
    await prisma.fleetJob.updateMany({
      where: { repoId: world.repoId, command: 'REVIEW', state: { notIn: ['COMPLETED', 'FAILED', 'CANCELLED', 'CRASHED', 'ESCALATED'] } },
      data: { state: 'COMPLETED', finishedAt: new Date() },
    });
  });

  /** A published line, as one ingest batch at `offset`; returns the stream size for the next batch. */
  const publish = async (seed: ThreadJobSeed, line: object, offset = 0): Promise<number> =>
    putThreadLines(server, seed.runnerKey, { id: seed.jobId }, [JSON.stringify(line)], offset);

  const published = (pr?: object): object => ({
    type: 'published', sha: 'a'.repeat(40), paths: ['docs/spec.md'], ignored: [], specPresent: true, ...(pr ? { pr } : {}),
  });

  /** A REPO thread whose draft PR was requested by `dev`, the principal the review is dispatched for. */
  const freshThread = async (feature: string): Promise<ThreadJobSeed> => {
    const seed = await seedThreadJobFor(prisma, world, runner, { feature });
    await prisma.threadWorktree.updateMany({
      where: { threadId: seed.threadId },
      data: { prRequestedById: world.ids.dev, prRequestedByType: 'USER' },
    });
    return seed;
  };

  const threadRow = (threadId: string) =>
    prisma.threadWorktree.findFirstOrThrow({ where: { threadId }, select: { prNumber: true, prReviewJobId: true, prReviewError: true } });

  /** The job the listener's one dispatch created, as the caller received it (`DispatchResultDto.job`). */
  const dispatchedJob = async () => {
    const result = (await dispatch.mock.results[0]?.value) as { job: { id: string } };
    return prisma.fleetJob.findUniqueOrThrow({ where: { id: result.job.id } });
  };

  it('AC-6: a first published PR dispatches one REVIEW as the publisher with the repo auto-review settings', async () => {
    const seed = await freshThread('thread-pr-review-ac6');
    await publish(seed, published({ url: URL, number: PR_NUMBER, created: true }));

    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledWith(
      world.ids.dev,
      world.projectId,
      { command: 'REVIEW', repoId: world.repoId, prNumber: PR_NUMBER, profiles: PROFILES, maxCostUsd: MAX_COST_USD },
      { auditKey: 'system.thread-pr-review.dispatch' },
    );
    // The dispatch is the API's own audit entry, recorded under the listener's system key for the job it created.
    const dispatched = await dispatchedJob();
    const audited = await prisma.auditEntry.findMany({
      where: { key: 'system.thread-pr-review.dispatch', resourceType: 'fleet-job', resourceId: dispatched.id },
    });
    expect(audited).toHaveLength(1);
  });

  it('AC-7: a second published line for the same thread does not dispatch another review', async () => {
    const seed = await freshThread('thread-pr-review-ac7');
    const size = await publish(seed, published({ url: URL, number: PR_NUMBER, created: true }));
    expect(dispatch).toHaveBeenCalledOnce();
    const reviews = await prisma.fleetJob.count({ where: { repoId: world.repoId, command: 'REVIEW' } });

    await publish(seed, published({ url: URL, number: PR_NUMBER, created: false }), size);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(await prisma.fleetJob.count({ where: { repoId: world.repoId, command: 'REVIEW' } })).toBe(reviews);
  });

  it('B2: an AGENT publisher has its review dispatched as the agent, not as a user', async () => {
    const agent = await seedFleetHttpAgent(server, world.tokens.root);
    await rosterFleetAgent(prisma, agent.id, world.projectId);
    const seed = await seedThreadJobFor(prisma, world, runner, { feature: 'thread-pr-review-agent' });
    await prisma.threadWorktree.updateMany({
      where: { threadId: seed.threadId },
      data: { prRequestedById: agent.id, prRequestedByType: 'AGENT' },
    });

    await publish(seed, published({ url: URL, number: PR_NUMBER, created: true }));

    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0]?.[0]).toBe(agent.id);
    // The listener runs as a system writer with the publisher on behalf of, so the stored job keeps the agent's
    // principal type instead of the USER a behalf-less system context answers with.
    const dispatched = await dispatchedJob();
    expect({ requestedById: dispatched.requestedById, requestedByType: dispatched.requestedByType })
      .toEqual({ requestedById: agent.id, requestedByType: 'AGENT' });
    // The activity entry the dispatch wrote names the agent too, not a user with the agent's id.
    const activity = await prisma.fleetActivity.findFirstOrThrow({ where: { jobId: dispatched.id, action: 'job.dispatched' } });
    expect({ actorId: activity.actorId, actorType: activity.actorType }).toEqual({ actorId: agent.id, actorType: 'AGENT' });
  });

  it('AC-8: the thread links the dispatched job id and reports no review error', async () => {
    const seed = await freshThread('thread-pr-review-ac8');
    await publish(seed, published({ url: URL, number: PR_NUMBER, created: true }));

    const dispatched = await dispatchedJob();
    await expect(threadRow(seed.threadId)).resolves.toEqual({ prNumber: PR_NUMBER, prReviewJobId: dispatched.id, prReviewError: null });
  });

  it('AC-9: a published line reporting a PR failure dispatches no review', async () => {
    const seed = await freshThread('thread-pr-review-ac9');
    await publish(seed, published({ error: 'pr_failed' }));

    expect(dispatch).not.toHaveBeenCalled();
    await expect(threadRow(seed.threadId)).resolves.toMatchObject({ prNumber: null, prReviewJobId: null });
  });

  it('AC-10: a published line with no pr dispatches no review', async () => {
    const seed = await freshThread('thread-pr-review-ac10');
    await publish(seed, published());

    expect(dispatch).not.toHaveBeenCalled();
    await expect(threadRow(seed.threadId)).resolves.toMatchObject({ prNumber: null, prReviewJobId: null });
  });

  it('AC-11: a earlier PR failure does not consume the thread review, so the first successful PR dispatches once', async () => {
    const seed = await freshThread('thread-pr-review-ac11');
    const size = await publish(seed, published({ error: 'push_rejected' }));
    expect(dispatch).not.toHaveBeenCalled();

    await publish(seed, published({ url: URL, number: PR_NUMBER, created: true }), size);
    expect(dispatch).toHaveBeenCalledOnce();
    const dispatched = await dispatchedJob();
    await expect(threadRow(seed.threadId)).resolves.toMatchObject({ prReviewJobId: dispatched.id });
  });
});
