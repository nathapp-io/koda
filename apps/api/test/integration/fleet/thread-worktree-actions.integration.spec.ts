import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { PrismaThreadIngestRepository } from '../../../src/fleet/threads/ingest/prisma-thread-ingest.repository';
import { isIgnoredLine, parseThreadLine } from '../../../src/fleet/threads/ingest/thread-line';
import { THREAD_SPEC_PUBLISHED, type ThreadSpecPublishedEvent } from '../../../src/fleet/threads/ingest/thread-spec-published.event';
import { FleetFlowsService } from '../../../src/fleet/flows/fleet-flows.service';
import { PrismaFleetJobRepository } from '../../../src/fleet/jobs/prisma-fleet-job.repository';
import { ThreadsService } from '../../../src/fleet/threads/threads.service';
import { CommandAckProcessor } from '../../../src/fleet/sync/command-ack.processor';
import { fixtureDb, withTestActor } from '../../helpers/action-context';
import { bootHttpApp, data } from '../../helpers/http-app';
import { FLEET_CAPS, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { seedThreadJobFor, type ThreadJobSeed } from '../../helpers/thread-fixtures';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';

const integration = canRunDbTests() ? describe : describe.skip;
const SHA = 'b'.repeat(40);
const OLD = 'a'.repeat(40);
vi.setConfig({ testTimeout: 30_000 });
const REMOVED_AT = new Date('2026-10-17T00:00:00.000Z');

/** A refusal sentence exactly as `src/i18n/en/<namespace>.json` declares it. */
function sentence(key: string, args: Record<string, unknown> = {}): string {
  const [namespace, ...segments] = key.split('.');
  const catalog = JSON.parse(readFileSync(join(__dirname, '../../../src/i18n/en', `${namespace}.json`), 'utf8')) as Record<string, unknown>;
  const value = segments.reduce<unknown>(
    (node, segment) => (typeof node === 'object' && node !== null ? (node as Record<string, unknown>)[segment] : undefined),
    catalog,
  );
  expect(typeof value).toBe('string');
  return (value as string).replace(/\{(\w+)\}/g, (placeholder, name: string) => (name in args ? String(args[name]) : placeholder));
}

integration('repository-addressed thread worktree actions', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let r2: string;
  let sequence = 0;
  const server = () => app.getHttpServer();
  const auth = () => ({ Authorization: `Bearer ${world.tokens.dev}` });
  const post = (id: string, action: string, body = {}) => request(server()).post(`/api/projects/web/threads/${id}/${action}`).set(auth()).send(body);
  const runner = async () => db.runner.create({ data: {
    name: `worktree-actions-${++sequence}`, apiKeyHash: `worktree-actions-${sequence}`, os: 'linux', arch: 'x64',
    labels: [], capacity: 5, enabled: true, protocolVersion: 4, daemonVersion: '1', bootId: 'boot', lastSeenAt: new Date(),
    capabilities: { ...FLEET_CAPS, threadWrite: true, threadWorktrees: true, threadPublishPr: true, threadBackends: { native: ['m1'], acp: [] } } as object,
    createdById: world.ids.root,
  } });
  const fresh = async (kind: 'PROJECT' | 'REPO' = 'PROJECT', active = false) => {
    const host = await runner();
    const seed = await seedThreadJobFor(db, world, { runnerId: host.id, apiKey: 'unused' }, { kind, feature: `address-${++sequence}` });
    if (!active) await db.fleetJob.update({ where: { id: seed.jobId }, data: { state: 'COMPLETED' } });
    return seed;
  };
  const wt = (seed: ThreadJobSeed, repoId: string, over = {}) => db.threadWorktree.create({ data: {
    threadId: seed.threadId, repoId, feature: seed.feature, baseRef: 'develop', specPath: `.nax/features/${seed.feature}/spec.md`,
    writtenPaths: ['docs/a.md'], ...over,
  } });
  const rows = (id: string) => db.threadWorktree.findMany({ where: { threadId: id }, orderBy: { repoId: 'asc' } });
  const fold = (seed: ThreadJobSeed, lines: object[]) => withTestActor({ type: 'SYSTEM', id: 'thread' }, () =>
    app.get(PrismaThreadIngestRepository).fold({ jobId: seed.jobId, leaseEpoch: 1, badLines: 0, endOffset: 1000,
      lines: lines.map((line, i) => {
        const parsed = parseThreadLine(JSON.stringify(line));
        if ('bad' in parsed || isIgnoredLine(parsed)) throw new Error('invalid fixture line');
        return { line: parsed, endOffset: i + 1 };
      }),
    }));
  const published = (repoId: string) => ({ type: 'published', repoId, sha: SHA, paths: ['docs/a.md'], ignored: [], specPresent: true });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    app.get<IFleetConfig>(FLEET_CFG).threadsEnabled = true;
    const repo = await db.fleetRepo.findUniqueOrThrow({ where: { id: world.repoId } });
    r2 = (await db.fleetRepo.create({ data: {
      projectId: world.projectId, provider: repo.provider, host: repo.host, owner: repo.owner, name: 'second', defaultBranch: 'main', createdById: world.ids.root,
    } })).id;
  }, 60_000);
  afterAll(async () => { await app?.close(); });
  afterEach(() => vi.restoreAllMocks());

  it('AC-3: publishes the PROJECT worktree repository and baseRef and records the PUBLISH target', async () => {
    const seed = await fresh();
    await wt(seed, world.repoId);
    const response = await post(seed.threadId, 'publish', { repoId: world.repoId }).expect(200);
    const { jobId } = data<{ jobId: string }>(response);
    expect(await db.fleetJob.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({ command: 'THREAD', repoId: world.repoId, ref: 'develop' });
    expect(await db.fleetThreadTurn.findUniqueOrThrow({ where: { jobId } })).toMatchObject({ action: 'PUBLISH', repoId: world.repoId });
  });
  it('AC-4: ambiguous publish requires repoId and creates no job', async () => {
    const seed = await fresh(); await wt(seed, world.repoId); await wt(seed, r2);
    const before = await db.fleetJob.count({ where: { threadId: seed.threadId } });
    const response = await post(seed.threadId, 'publish').expect(400);
    expect(response.body.message).toMatch(/repository|worktree/i);
    expect(await db.fleetJob.count({ where: { threadId: seed.threadId } })).toBe(before);
  });
  it('AC-5: discard targets r2 and records the DISCARD repository', async () => {
    const seed = await fresh(); await wt(seed, world.repoId); await wt(seed, r2);
    const response = await post(seed.threadId, 'discard', { repoId: r2 }).expect(200);
    const { jobId } = data<{ jobId: string }>(response);
    expect(await db.fleetJob.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({ repoId: r2, ref: 'develop' });
    expect(await db.fleetThreadTurn.findUniqueOrThrow({ where: { jobId } })).toMatchObject({ action: 'DISCARD', repoId: r2 });
  });
  it('AC-6: plan dispatches the selected PROJECT spec on its feature branch', async () => {
    const seed = await fresh(); await wt(seed, r2); const worktree = await wt(seed, world.repoId, { specPublished: true });
    await post(seed.threadId, 'plan', { repoId: world.repoId }).expect(201);
    expect(await db.fleetJob.findFirstOrThrow({ where: { threadId: seed.threadId, command: 'PLAN' } }))
      .toMatchObject({ repoId: world.repoId, ref: `feat/${seed.feature}`, planFrom: worktree.specPath });
  });
  it('AC-7: REPO live publish keeps the legacy empty payload', async () => {
    const seed = await fresh('REPO', true);
    await post(seed.threadId, 'publish', { repoId: world.repoId }).expect(200);
    expect((await db.fleetCommand.findFirstOrThrow({ where: { jobId: seed.jobId, type: 'THREAD_PUBLISH' } })).payload).toEqual({});
  });
  it('AC-8: run refuses a completed plan belonging to another repository', async () => {
    const seed = await fresh(); await wt(seed, world.repoId); await wt(seed, r2);
    await db.fleetJob.create({ data: { projectId: world.projectId, repoId: world.repoId, threadId: seed.threadId,
      command: 'PLAN', feature: seed.feature, ref: `feat/${seed.feature}`, profiles: [], selectorLabels: [],
      maxCostUsd: '5', requestedById: world.ids.dev, state: 'COMPLETED',
    } });
    const detail = data<{ handoff: { plan: unknown }; worktrees: Array<{ repoId: string; handoff: { plan: { state: string } | null } }> }>(
      await request(server()).get(`/api/projects/web/threads/${seed.threadId}`).set(auth()).expect(200),
    );
    expect(detail.worktrees.find((row) => row.repoId === world.repoId)?.handoff.plan).toMatchObject({ state: 'COMPLETED' });
    expect(detail.worktrees.find((row) => row.repoId === r2)?.handoff.plan).toBeNull();
    expect(detail.handoff.plan).toBeNull();
    const response = await post(seed.threadId, 'run', { repoId: r2 }).expect(409);
    expect(response.body.message).toContain('latest plan has not completed');
    expect(await db.fleetJob.count({ where: { threadId: seed.threadId, command: 'RUN' } })).toBe(0);
  });
  it('AC-9: PROJECT live publish carries the repository in its payload', async () => {
    const seed = await fresh('PROJECT', true); await wt(seed, world.repoId); await wt(seed, r2);
    await post(seed.threadId, 'publish', { repoId: world.repoId }).expect(200);
    expect((await db.fleetCommand.findFirstOrThrow({ where: { jobId: seed.jobId, type: 'THREAD_PUBLISH' } })).payload).toEqual({ repoId: world.repoId });
  });
  it('US-004 AC-1: a PROJECT SESSION assign names only the live worktree, leaving the removed row out', async () => {
    const seed = await fresh('PROJECT');
    await wt(seed, world.repoId, { feature: 'live-feature' });
    await wt(seed, r2, { feature: 'gone-feature', removedAt: REMOVED_AT, removedReason: 'pr_done' });

    const assign = await app.get(PrismaFleetJobRepository, { strict: false }).findThreadAssign(seed.jobId);

    expect(assign?.worktrees?.map((row) => ({ repoId: row.repoId, feature: row.feature })))
      .toEqual([{ repoId: world.repoId, feature: 'live-feature' }]);
  });

  it('US-004 AC-4: publish naming a removed worktree answers 409 threads.noWorktree and creates no job', async () => {
    const seed = await fresh('PROJECT');
    await wt(seed, world.repoId);
    await wt(seed, r2, { feature: 'gone-feature', removedAt: REMOVED_AT, removedReason: 'idle' });
    const before = await db.fleetJob.count({ where: { threadId: seed.threadId } });

    const response = await post(seed.threadId, 'publish', { repoId: r2 }).expect(409);

    expect(response.body.message).toBe(sentence('threads.noWorktree.409'));
    expect(await db.fleetJob.count({ where: { threadId: seed.threadId } })).toBe(before);
  });

  it('US-004: discard naming a removed worktree answers 409 threads.noWorktree and creates no job', async () => {
    const seed = await fresh('PROJECT');
    await wt(seed, world.repoId);
    await wt(seed, r2, { feature: 'gone-feature', removedAt: REMOVED_AT, removedReason: 'pr_done' });
    const before = await db.fleetJob.count({ where: { threadId: seed.threadId } });

    const response = await post(seed.threadId, 'discard', { repoId: r2 }).expect(409);

    expect(response.body.message).toBe(sentence('threads.noWorktree.409'));
    expect(await db.fleetJob.count({ where: { threadId: seed.threadId } })).toBe(before);
  });

  it('US-004: publish still resolves the live worktree beside a removed row', async () => {
    const seed = await fresh('PROJECT');
    await wt(seed, world.repoId);
    await wt(seed, r2, { feature: 'gone-feature', removedAt: REMOVED_AT, removedReason: 'pr_done' });

    await post(seed.threadId, 'publish', { repoId: world.repoId }).expect(200);
  });

  it('AC-10: published updates only the named worktree', async () => {
    const seed = await fresh('PROJECT', true); await wt(seed, world.repoId); const other = await wt(seed, r2);
    await fold(seed, [published(world.repoId)]);
    expect(await db.threadWorktree.findUniqueOrThrow({ where: { id: other.id } })).toEqual(other);
    expect(await db.threadWorktree.findFirstOrThrow({ where: { threadId: seed.threadId, repoId: world.repoId } })).toMatchObject({ publishedSha: SHA });
  });
  it('AC-11: ambiguous and unknown write targets and legacy stale are skipped and logged', async () => {
    const seed = await fresh('PROJECT', true); await wt(seed, world.repoId); await wt(seed, r2, { stale: true });
    const before = await rows(seed.threadId);
    const warn = vi.spyOn(Logger.prototype, 'warn'); warn.mockClear();
    await fold(seed, [{ type: 'write_doc', path: 'new.md', bytes: 1 }, { type: 'write_doc', repoId: 'missing', path: 'new.md', bytes: 1 }, { type: 'session_started', resumed: false, stale: true }]);
    expect(await rows(seed.threadId)).toEqual(before);
    expect(warn.mock.calls.filter(([message]) => String(message).includes('thread ingest: write line has no worktree'))).toHaveLength(2);
    expect(warn.mock.calls.some(([message]) => String(message).includes('thread ingest: stale without worktree'))).toBe(true);
  });
  it('AC-12: staleRepoIds replaces stale flags per repository', async () => {
    const seed = await fresh('PROJECT', true); await wt(seed, world.repoId, { stale: true }); await wt(seed, r2);
    await fold(seed, [{ type: 'session_started', resumed: false, staleRepoIds: [r2] }]);
    expect(await db.threadWorktree.findFirstOrThrow({ where: { threadId: seed.threadId, repoId: world.repoId } })).toMatchObject({ stale: false });
    expect(await db.threadWorktree.findFirstOrThrow({ where: { threadId: seed.threadId, repoId: r2 } })).toMatchObject({ stale: true });
  });
  it('AC-13: publication emits exactly one repository-addressed event', async () => {
    const seed = await fresh('PROJECT', true); await wt(seed, world.repoId); await wt(seed, r2);
    const emitters = [...new Set(app.get(EventEmitter2, { each: true }))];
    const received: ThreadSpecPublishedEvent[] = [];
    const listener = (event: ThreadSpecPublishedEvent) => { received.push(event); };
    for (const emitter of emitters) emitter.on(THREAD_SPEC_PUBLISHED, listener);
    try { await fold(seed, [published(world.repoId)]); }
    finally { for (const emitter of emitters) emitter.off(THREAD_SPEC_PUBLISHED, listener); }
    expect(received).toEqual([expect.objectContaining({ threadId: seed.threadId, repoId: world.repoId, sha: SHA })]);
  });
  it('AC-14: publication from a different repository cannot respec a flow', async () => {
    const seed = await fresh('REPO', true);
    await db.threadWorktree.updateMany({ where: { threadId: seed.threadId }, data: { publishedSha: SHA } });
    const flow = await db.fleetFlow.create({ data: { projectId: world.projectId, repoId: world.repoId, threadId: seed.threadId,
      entry: 'THREAD', createdByType: 'USER', createdById: world.ids.dev, branch: `feat/${seed.feature}`,
      specSha: OLD, setSha: OLD, reviewerRole: 'native:m1', supervisorRole: 'native:m1', costCapUsd: '10', state: 'APPROVED',
    } });
    await withTestActor({ type: 'SYSTEM', id: 'flow' }, () => app.get(FleetFlowsService).respec({
      threadId: seed.threadId, repoId: r2, sha: SHA, paths: [], previousSha: OLD, previousPrNumber: null,
    }));
    expect((await db.fleetFlow.findUniqueOrThrow({ where: { id: flow.id } })).specSha).toBe(OLD);
  });
  it('AC-15: PROJECT flow entry remains REPO-only even with a published worktree', async () => {
    const seed = await fresh(); await wt(seed, world.repoId, { specPublished: true, publishedSha: SHA });
    const response = await post(seed.threadId, 'flows', { features: [{ feature: seed.feature, specPath: `.nax/features/${seed.feature}/spec.md`, dependsOn: [] }], roles: { reviewer: 'native:m1', supervisor: 'native:m1' }, costCapUsd: '10' }).expect(409);
    expect(response.body.message).toContain('repository thread');
  });

  it.each(['PROJECT', 'REPO'] as const)('live openPr keeps the %s payload compatible and requester context repository-scoped', async (kind) => {
    const seed = await fresh(kind, true);
    if (kind === 'PROJECT') await wt(seed, world.repoId);
    const other = kind === 'PROJECT' ? await wt(seed, r2, { prRequestedById: world.ids.root, prRequestedByType: 'USER' }) : null;
    await db.chatThread.update({ where: { id: seed.threadId }, data: { mode: 'full' } });
    await post(seed.threadId, 'publish', { repoId: world.repoId, openPr: true }).expect(200);
    const command = await db.fleetCommand.findFirstOrThrow({ where: { jobId: seed.jobId, type: 'THREAD_PUBLISH' } });
    expect(command.payload).toEqual({ ...(kind === 'PROJECT' ? { repoId: world.repoId } : {}), openPr: true, prBody: expect.any(String) });
    await expect(app.get(ThreadsService).prContext(seed.threadId, world.repoId)).resolves.toMatchObject({
      repoId: world.repoId, requestedBy: { id: world.ids.dev, type: 'USER' },
    });
    if (other) {
      expect(await db.threadWorktree.findUniqueOrThrow({ where: { id: other.id } })).toEqual(other);
      await expect(app.get(ThreadsService).prContext(seed.threadId, r2)).resolves.toMatchObject({ repoId: r2, requestedBy: { id: world.ids.root, type: 'USER' } });
    }
  });

  it('rejected publish ack and PR review bookkeeping address only their repository', async () => {
    const seed = await fresh('PROJECT', true); await wt(seed, world.repoId); const other = await wt(seed, r2);
    const command = await db.fleetCommand.create({ data: { runnerId: seed.runnerId, jobId: seed.jobId, type: 'THREAD_PUBLISH', leaseEpoch: 1, payload: { repoId: world.repoId } } });
    await withTestActor({ type: 'RUNNER', id: seed.runnerId }, () => app.get(CommandAckProcessor).process(seed.runnerId, 'boot', [{ commandId: command.id, leaseEpoch: 1, result: 'rejected', detail: 'branch_moved' }], new Date()));
    await withTestActor({ type: 'SYSTEM', id: 'thread' }, () => app.get(ThreadsService).recordPrReview(seed.threadId, { jobId: 'review-1' }, world.repoId));
    expect(await db.threadWorktree.findFirstOrThrow({ where: { threadId: seed.threadId, repoId: world.repoId } })).toMatchObject({ lastWrite: { reason: 'branch_moved' }, prReviewJobId: 'review-1' });
    expect(await db.threadWorktree.findUniqueOrThrow({ where: { id: other.id } })).toEqual(other);
  });
});
