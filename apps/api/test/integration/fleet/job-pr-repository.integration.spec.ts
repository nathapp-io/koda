import { canRunDbTests } from '../../helpers/test-environment';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { resetDb } from '../../helpers/reset-db';
import { createTestPrismaClient } from '../../helpers/test-prisma';
import { PrismaFleetJobRepository } from '../../../src/fleet/jobs/prisma-fleet-job.repository';
import type { NewFleetJob } from '../../../src/fleet/jobs/domain/fleet-job.domain';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
const bind = (client: unknown) => new PrismaFleetJobRepository({ client } as unknown as PrismaService<PrismaClient>);

describeIntegration('PrismaFleetJobRepository PR refresh (PG)', () => {
  const prisma = createTestPrismaClient();
  const repo = bind(prisma);
  let userId: string;
  let projectId: string;
  let repoId: string;
  let base: Omit<NewFleetJob, 'feature'>;

  beforeEach(async () => {
    await resetDb();
    const user = await prisma.user.create({ data: { email: 'job-pr-refresh@koda.test', passwordHash: 'x' } });
    userId = user.id;
    const project = await prisma.project.create({ data: { name: 'PR refresh', slug: 'job-pr-refresh', key: 'JPR' } });
    projectId = project.id;
    const repository = await prisma.fleetRepo.create({ data: { projectId, provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', createdById: userId } });
    repoId = repository.id;
    base = { projectId, repoId, ref: 'main', command: 'RUN', planFrom: null, profiles: ['fast'], maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600, selectorLabels: [], pinnedRunnerId: null, requestedById: userId };
  });
  afterAll(async () => { await prisma.$disconnect(); });

  async function job(feature: string, command: 'RUN' | 'FIX' = 'RUN', resultPrUrl: string | null = null, project = projectId, repository = repoId) {
    const row = await repo.createJob({ ...base, projectId: project, repoId: repository, command, feature });
    await repo.update(row.id, { state: command === 'RUN' ? 'ESCALATED' : 'FAILED', finishedAt: new Date(), resultPrUrl });
    return row.id;
  }
  const attempt = (id: string, leaseEpoch = 0) => ({ id, leaseEpoch });

  it('AC-1: attributes an escalated RUN result URL to its repository PR', async () => {
    const id = await job('ac1', 'RUN', 'https://github.com/acme/app/pull/12');
    expect(await repo.findRefreshableJobPrs(10)).toEqual(expect.arrayContaining([expect.objectContaining({ id, prNumber: 12 })]));
  });

  it('AC-2: derives review PR number from feature without result URL', async () => {
    const id = await job('review-pr-8', 'FIX');
    expect(await repo.findRefreshableJobPrs(10)).toEqual(expect.arrayContaining([expect.objectContaining({ id, prNumber: 8 })]));
  });

  it('AC-3: resolves PR numbers before applying the limit', async () => {
    await job('older-no-pr', 'RUN', 'https://github.com/other/repo/pull/2');
    const id = await job('candidate-pr', 'RUN', 'https://github.com/acme/app/pull/3');
    expect(await repo.findRefreshableJobPrs(1)).toEqual([expect.objectContaining({ id, prNumber: 3 })]);
  });

  it('AC-4: omits a failed attempt superseded by a completed attempt', async () => {
    const failed = await job('same-pr-attempt', 'FIX', 'https://github.com/acme/app/pull/4');
    const completed = await repo.createJob({ ...base, command: 'FIX', feature: 'same-pr-attempt' });
    await repo.update(completed.id, { state: 'COMPLETED', finishedAt: new Date(Date.now() + 1000), resultPrUrl: 'https://github.com/acme/app/pull/4' });
    expect((await repo.findRefreshableJobPrs(10)).map((row) => row.id)).not.toContain(failed);
  });

  it('AC-5: orders never-refreshed then oldest refreshed candidates', async () => {
    const never = await job('order-never', 'RUN', 'https://github.com/acme/app/pull/5');
    const oldest = await job('order-oldest', 'RUN', 'https://github.com/acme/app/pull/6');
    const newest = await job('order-newest', 'RUN', 'https://github.com/acme/app/pull/7');
    await prisma.fleetJob.update({ where: { id: oldest }, data: { prRefreshedAt: new Date('2026-01-01T00:00:00Z') } });
    await prisma.fleetJob.update({ where: { id: newest }, data: { prRefreshedAt: new Date('2026-02-01T00:00:00Z') } });
    expect((await repo.findRefreshableJobPrs(2)).map((row) => row.id)).toEqual([never, oldest]);
  });

  it('AC-6: omits jobs from soft-deleted projects', async () => {
    const project = await prisma.project.create({ data: { name: 'Deleted PR refresh', slug: 'deleted-pr-refresh', key: 'DPR' } });
    const repository = await prisma.fleetRepo.create({ data: { projectId: project.id, provider: 'github', owner: 'acme', name: 'gone', defaultBranch: 'main', createdById: userId } });
    const id = await job('deleted-pr', 'RUN', 'https://github.com/acme/gone/pull/9', project.id, repository.id);
    await prisma.project.update({ where: { id: project.id }, data: { deletedAt: new Date() } });
    expect((await repo.findRefreshableJobPrs(10)).map((row) => row.id)).not.toContain(id);
  });

  it('AC-7: stores PR state and refresh timestamp on a failed job', async () => {
    const id = await job('write-open');
    expect(await repo.setJobPrState([attempt(id)], 'open')).toBe(1);
    expect(await prisma.fleetJob.findUniqueOrThrow({ where: { id }, select: { prState: true, prRefreshedAt: true } })).toEqual(expect.objectContaining({ prState: 'open', prRefreshedAt: expect.any(Date) }));
  });

  it('AC-8: does not store state after the job is queued again', async () => {
    const row = await repo.createJob({ ...base, feature: 'write-queued' });
    expect(await repo.setJobPrState([attempt(row.id)], 'merged')).toBe(0);
    expect(await prisma.fleetJob.findUniqueOrThrow({ where: { id: row.id }, select: { prState: true } })).toEqual({ prState: null });
  });

  it('AC-9: touches refresh timestamp without changing PR state', async () => {
    const id = await job('touch-failed');
    await repo.touchJobPrRefresh([attempt(id)]);
    expect(await prisma.fleetJob.findUniqueOrThrow({ where: { id }, select: { prState: true, prRefreshedAt: true } })).toEqual({ prState: null, prRefreshedAt: expect.any(Date) });
  });

  it('AC-10: does not touch refresh timestamp after the job is queued again', async () => {
    const row = await repo.createJob({ ...base, feature: 'touch-queued' });
    await repo.touchJobPrRefresh([attempt(row.id)]);
    expect(await prisma.fleetJob.findUniqueOrThrow({ where: { id: row.id }, select: { prRefreshedAt: true } })).toEqual({ prRefreshedAt: null });
  });

  // Branch fix B2: the write fence is the attempt identity (leaseEpoch), not state alone. Requiring a requeue
  // bumps the epoch, so a stale read from before it cannot write onto the new attempt even after it fails again.
  it('B2: writes nothing for a candidate whose leaseEpoch was requeued before the answer, and writes for the current attempt', async () => {
    const id = await job('epoch-fenced', 'RUN', 'https://github.com/acme/app/pull/21');
    await prisma.fleetJob.update({
      where: { id }, data: { state: 'QUEUED', finishedAt: null, leaseEpoch: { increment: 1 } },
    });
    await prisma.fleetJob.update({ where: { id }, data: { state: 'FAILED', finishedAt: new Date() } });
    const current = await prisma.fleetJob.findUniqueOrThrow({ where: { id }, select: { leaseEpoch: true } });

    expect(await repo.findRefreshableJobPrs(10)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id, leaseEpoch: current.leaseEpoch }),
    ]));
    expect(await repo.setJobPrState([attempt(id, current.leaseEpoch - 1)], 'merged')).toBe(0);
    await repo.touchJobPrRefresh([attempt(id, current.leaseEpoch - 1)]);
    expect(await prisma.fleetJob.findUniqueOrThrow({ where: { id }, select: { prState: true, prRefreshedAt: true } }))
      .toEqual({ prState: null, prRefreshedAt: null });

    expect(await repo.setJobPrState([attempt(id, current.leaseEpoch)], 'open')).toBe(1);
    expect(await prisma.fleetJob.findUniqueOrThrow({ where: { id }, select: { prState: true } })).toEqual({ prState: 'open' });
  });
});
