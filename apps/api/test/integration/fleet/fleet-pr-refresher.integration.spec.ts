import { canRunDbTests } from '../../helpers/test-environment';
import type { MockInstance } from 'vitest';
/**
 * Fleet C9 slice 1b — fleet PR-state refresher (PG), spec §3.4, §3.5, §6.
 * The forge is stubbed on the app's GitHubAppClient instance; DB, VCS repository and merge step are real.
 * Run: cd apps/api && KODA_DB_TESTS=1 bun run test:scoped test/integration/fleet/fleet-pr-refresher.integration.spec.ts
 */
import { NathApplication } from '@nathapp/nestjs-app';
import { Prisma, PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp } from '../../helpers/http-app';
import { FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { GitHubAppClient } from '../../../src/fleet/git-broker/github-app-client';
import { FleetPrStateRefresher } from '../../../src/fleet/tickets/fleet-pr-state.refresher';
import { VcsPrSyncService } from '../../../src/vcs/vcs-pr-sync.service';
import { TicketLinksService } from '../../../src/ticket-links/ticket-links.service';
import type { TicketLinkData } from '../../../src/vcs/domain/vcs.repository';
import type { VcsPrStatus } from '../../../src/vcs/types';
import { expectGuardActive, fixtureDb, withTestActor } from '../../helpers/action-context';
import { createTestPrismaClient } from '../../helpers/test-prisma';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

describeIntegration('fleet PR-state refresher (PG)', () => {
  let app: NathApplication;
  let prisma: PrismaClient;
  /** A second, unguarded connection standing in for another request's write that lands mid-read. */
  let publisher: PrismaClient;
  let world: FleetHttpWorld;
  let refresher: FleetPrStateRefresher;
  let getPullRequest: MockInstance;
  let n = 0;

  const status = (over: Partial<VcsPrStatus> = {}): VcsPrStatus => ({
    number: 1, state: 'open', draft: false, merged: false, mergedAt: null, mergedBy: null, mergeSha: null, url: 'u', title: 't', ...over,
  });
  const fleetLink = async (prNumber: number) => {
    n += 1;
    const ticket = await prisma.ticket.create({ data: { projectId: world.projectId, number: n, type: 'TASK', title: `T${n}`, status: 'IN_PROGRESS' } });
    const job = await prisma.fleetJob.create({
      data: {
        projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'RUN', feature: `f${n}`, profiles: [],
        maxCostUsd: new Prisma.Decimal('1'), selectorLabels: [], requestedById: world.ids.dev, state: 'COMPLETED', leaseEpoch: 1,
      },
    });
    const link = await prisma.ticketLink.create({
      data: {
        ticketId: ticket.id, url: `https://github.com/acme/app/pull/${prNumber}`, provider: 'github', linkType: 'pr',
        source: 'fleet', jobId: job.id, prNumber, externalRef: `acme/app#${prNumber}`, prState: 'open', prUpdatedAt: new Date(0),
      },
    });
    return { ticket, link };
  };
  const linkState = async (id: string) => (await prisma.ticketLink.findUniqueOrThrow({ where: { id } })).prState;
  const fixReports = (ticketId: string) => prisma.comment.count({ where: { ticketId, type: 'FIX_REPORT' } });

  /** One thread worktree on `repoId` with the PR columns the refresher reads. */
  const worktreeRow = async (
    repoId: string,
    over: { prNumber?: number | null; prState?: string | null; prHeadSha?: string | null; removedAt?: Date | null } = {},
  ) => {
    n += 1;
    const thread = await prisma.chatThread.create({
      data: { projectId: world.projectId, kind: 'PROJECT', title: `WT ${n}`, createdById: world.ids.dev, backend: { kind: 'native', model: 'm1' }, skills: [] },
    });
    return prisma.threadWorktree.create({
      data: { threadId: thread.id, repoId, feature: `wt-${n}`, baseRef: 'main', specPath: `.nax/features/wt-${n}/spec.md`, ...over },
    });
  };
  const prStateOf = (id: string) => prisma.threadWorktree.findUniqueOrThrow({
    where: { id }, select: { prState: true, prHeadSha: true },
  });

  it('a closed PR that is opened again and merged moves its ticket; one closed long ago is not read', async () => {
    const { ticket, link } = await fleetLink(301);
    const old = await fleetLink(302);
    const closedAt = new Date(Date.now() - 86_400_000);
    await prisma.ticketLink.update({ where: { id: link.id }, data: { prState: 'closed', prUpdatedAt: closedAt } });
    await prisma.ticketLink.update({ where: { id: old.link.id }, data: { prState: 'closed', prUpdatedAt: new Date(Date.now() - 31 * 86_400_000) } });
    getPullRequest.mockResolvedValue(status({ number: 301, state: 'closed' }));
    await refresher.refresh();
    expect(getPullRequest.mock.calls.map((call) => call[3])).toEqual([301]);
    expect((await prisma.ticketLink.findUniqueOrThrow({ where: { id: link.id } })).prUpdatedAt).toEqual(closedAt);

    getPullRequest.mockResolvedValue(status({ number: 301, state: 'closed', merged: true, mergedAt: new Date(), mergedBy: 'dev' }));
    await refresher.refresh();
    expect(await linkState(link.id)).toBe('merged');
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).status).toBe('VERIFY_FIX');
  });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    prisma = fixtureDb(app);
    publisher = createTestPrismaClient();
    world = await seedFleetHttpWorld(app.getHttpServer(), prisma);
    refresher = app.get(FleetPrStateRefresher);
    const github = app.get(GitHubAppClient);
    vi.spyOn(github, 'mintInstallationToken').mockResolvedValue({ token: 'ghs_test', expiresAt: new Date(Date.now() + 3_600_000) });
    getPullRequest = vi.spyOn(github, 'getPullRequest');
  });
  beforeEach(async () => {
    getPullRequest.mockReset();
    await prisma.ticketLink.updateMany({ where: { source: 'fleet' }, data: { prState: 'closed', prUpdatedAt: new Date(0) } }); // isolate each test's links
    await prisma.threadWorktree.updateMany({ data: { removedAt: new Date(0) } }); // isolate each test's worktrees
  });
  afterAll(async () => {
    await publisher?.$disconnect();
    await app.close();
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('a merged PR moves the ticket to VERIFY_FIX once; the next pass no longer reads it', async () => {
    const { ticket, link } = await fleetLink(21);
    getPullRequest.mockResolvedValue(status({ number: 21, state: 'closed', merged: true, mergedBy: 'dev', mergeSha: 'abc', url: link.url }));
    await expect(refresher.refresh()).resolves.toEqual(expect.objectContaining({ checked: 1, changed: 1 }));
    expect(await linkState(link.id)).toBe('merged');
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).status).toBe('VERIFY_FIX');
    expect(await fixReports(ticket.id)).toBe(1);
    getPullRequest.mockClear();
    await refresher.refresh();
    expect(getPullRequest).not.toHaveBeenCalled();
  });

  it('#849: a PR linked by hand is followed, also when it was merged before it was linked', async () => {
    n += 1;
    const ticket = await prisma.ticket.create({ data: { projectId: world.projectId, number: n, type: 'BUG', title: `T${n}`, status: 'IN_PROGRESS' } });
    const project = await prisma.project.findUniqueOrThrow({ where: { id: world.projectId } });
    const add = (url: string) => withTestActor({ type: 'USER', id: world.ids.dev }, () =>
      app.get(TicketLinksService).create(project.slug, `${project.key}-${n}`, { url }));
    const { link } = await add('https://github.com/acme/app/pull/41');
    const foreign = await add('https://github.com/acme/elsewhere/pull/41');
    getPullRequest.mockResolvedValue(status({ number: 41, state: 'closed', merged: true }));

    await refresher.refresh();
    await refresher.refresh();

    expect(await linkState(link.id)).toBe('merged');
    expect(await linkState(foreign.link.id)).toBeNull();
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).status).toBe('VERIFY_FIX');
    expect(await fixReports(ticket.id)).toBe(1);
  });

  it('a deleted PR (404) closes the link without a transition', async () => {
    const { ticket, link } = await fleetLink(22);
    getPullRequest.mockResolvedValue(null);
    await refresher.refresh();
    expect(await linkState(link.id)).toBe('closed');
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).status).toBe('IN_PROGRESS');
  });

  it('the VCS path and the refresher seeing one merge yield one transition and one comment', async () => {
    const { ticket, link } = await fleetLink(23);
    const merged = status({ number: 23, state: 'closed', merged: true, mergedBy: 'dev', mergeSha: 'abc', url: link.url });
    getPullRequest.mockResolvedValue(merged);
    const vcsView = (await prisma.ticketLink.findUniqueOrThrow({
      where: { id: link.id },
      include: { ticket: { select: { id: true, status: true, projectId: true, number: true, externalVcsId: true } } },
    })) as TicketLinkData;
    await Promise.all([
      refresher.refresh(),
      // The VCS webhook/poll is the entry that applies a merge; it runs as the vcs system component.
      withTestActor({ type: 'SYSTEM', id: 'vcs' }, () => app.get(VcsPrSyncService).applyMergedPr(vcsView, merged)),
    ]);
    expect(await linkState(link.id)).toBe('merged');
    expect(await fixReports(ticket.id)).toBe(1);
    expect(await prisma.ticketActivity.count({ where: { ticketId: ticket.id, action: 'VCS_PR_MERGED' } })).toBe(1);
  });

  // worktree-cleanup US-002: the worktree-PR phase of the same pass, through the same per-repository reader.
  it('AC-2: a merged worktree PR sets prState merged and prHeadSha on its worktree', async () => {
    const wt = await worktreeRow(world.repoId, { prNumber: 7 });
    getPullRequest.mockResolvedValue(status({ number: 7, state: 'closed', merged: true, headSha: 'abc' }));

    await expect(refresher.refresh()).resolves.toEqual(expect.objectContaining({ failedRepos: 0 }));

    expect(getPullRequest).toHaveBeenCalledWith('ghs_test', 'acme', 'app', 7);
    expect(await prStateOf(wt.id)).toEqual({ prState: 'merged', prHeadSha: 'abc' });
  });

  it('AC-3: a closed, unmerged worktree PR sets prState closed', async () => {
    const wt = await worktreeRow(world.repoId, { prNumber: 7 });
    getPullRequest.mockResolvedValue(status({ number: 7, state: 'closed', merged: false }));

    await refresher.refresh();

    expect(await prStateOf(wt.id)).toEqual({ prState: 'closed', prHeadSha: null });
  });

  it('AC-4: an open draft worktree PR sets draft and the next pass reads it again', async () => {
    const wt = await worktreeRow(world.repoId, { prNumber: 7 });
    getPullRequest.mockResolvedValue(status({ number: 7, state: 'open', draft: true }));

    await refresher.refresh();
    expect(await prStateOf(wt.id)).toEqual({ prState: 'draft', prHeadSha: null });

    getPullRequest.mockClear();
    await refresher.refresh();
    expect(getPullRequest.mock.calls.map((call) => call[3])).toEqual([7]);
  });

  it('AC-5: a worktree with no PR number is never read', async () => {
    await worktreeRow(world.repoId, { prNumber: null });
    const open = await worktreeRow(world.repoId, { prNumber: 8, prState: 'open', prHeadSha: null });
    getPullRequest.mockResolvedValue(status({ number: 8, state: 'open' }));

    await refresher.refresh();

    expect(getPullRequest.mock.calls.map((call) => call[3])).toEqual([8]);
    expect(await prStateOf(open.id)).toEqual({ prState: 'open', prHeadSha: null });
  });

  it('AC-6: a worktree whose PR is already merged is not read again', async () => {
    await worktreeRow(world.repoId, { prNumber: 7, prState: 'merged', prHeadSha: 'abc' });
    const open = await worktreeRow(world.repoId, { prNumber: 8 });
    getPullRequest.mockResolvedValue(status({ number: 8, state: 'open' }));

    await refresher.refresh();

    expect(getPullRequest.mock.calls.map((call) => call[3])).toEqual([8]);
    expect(await prStateOf(open.id)).toEqual({ prState: 'open', prHeadSha: null });
  });

  it('AC-7: a removed worktree is not read', async () => {
    const removed = await worktreeRow(world.repoId, { prNumber: 7, prState: 'open', removedAt: new Date() });
    const live = await worktreeRow(world.repoId, { prNumber: 8 });
    getPullRequest.mockResolvedValue(status({ number: 8, state: 'open' }));

    await refresher.refresh();

    expect(getPullRequest.mock.calls.map((call) => call[3])).toEqual([8]);
    expect(await prStateOf(removed.id)).toEqual({ prState: 'open', prHeadSha: null });
    expect(await prStateOf(live.id)).toEqual({ prState: 'open', prHeadSha: null });
  });

  it('AC-8: in the same pass a ticket link on PR 9 is refreshed to merged as before', async () => {
    const { ticket, link } = await fleetLink(9);
    const wt = await worktreeRow(world.repoId, { prNumber: 7 });
    getPullRequest.mockImplementation(async (_token: string, _owner: string, _name: string, number: number) =>
      number === 9
        ? status({ number: 9, state: 'closed', merged: true, mergedBy: 'dev', mergeSha: 'abc', url: link.url })
        : status({ number, state: 'open' }));

    await refresher.refresh();

    expect(await linkState(link.id)).toBe('merged');
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).status).toBe('VERIFY_FIX');
    expect(await prStateOf(wt.id)).toEqual({ prState: 'open', prHeadSha: null });
  });

  it('AC-9: an unbuildable reader counts its repo in failedRepos and leaves the worktree prState', async () => {
    n += 1;
    const repo = await prisma.fleetRepo.create({ data: {
      projectId: world.projectId, provider: 'github', owner: 'acme', name: `noapp${n}`, defaultBranch: 'main',
      githubInstallationId: null, createdById: world.ids.root,
    } });
    const wt = await worktreeRow(repo.id, { prNumber: 7, prState: 'open' });

    await expect(refresher.refresh()).resolves.toEqual(expect.objectContaining({ failedRepos: 1, changed: 0 }));

    expect(await prStateOf(wt.id)).toEqual({ prState: 'open', prHeadSha: null });
  });

  // Branch fix B1: the refresh stores its answer only while the row still names the PR that was read. A publish that
  // lands while the forge read is in flight moves the row to a new PR (and resets its state); the delayed answer must
  // not put the old PR's `merged` on the new one, which would make the sync declare the new PR done.
  it('B1: a delayed read that raced a publish onto a new PR stores nothing', async () => {
    const wt = await worktreeRow(world.repoId, { prNumber: 7, prState: 'open' });
    getPullRequest.mockImplementation(async () => {
      // A separate connection stands in for the publish request that lands while the forge read is in flight: its
      // write must not count toward the refresher's own audit scope.
      await publisher.threadWorktree.updateMany({
        where: { id: wt.id }, data: { prNumber: 9, prState: null, prHeadSha: null, prRefreshedAt: null },
      });
      return status({ number: 7, state: 'closed', merged: true, headSha: 'abc' });
    });

    await expect(refresher.refresh()).resolves.toEqual(expect.objectContaining({ changed: 0 }));

    expect(await prStateOf(wt.id)).toEqual({ prState: null, prHeadSha: null });
    expect((await prisma.threadWorktree.findUniqueOrThrow({ where: { id: wt.id } })).prNumber).toBe(9);
  });

  // Branch fix B3: a full batch of stable open PRs must not hold the queue forever. The first pass reads a batch and
  // records the attempt on every row; the merged PR behind it is reached by the next pass.
  it('B3: a merged PR behind a whole batch of stable open PRs is reached by the next pass', async () => {
    const batch = FleetPrStateRefresher.BATCH;
    const rows = Array.from({ length: batch + 1 }, (_, i) => ({
      worktreeId: `b3-wt-${String(i).padStart(4, '0')}`,
      threadId: `b3-t-${String(i).padStart(4, '0')}`,
      prNumber: 1000 + i,
    }));
    await prisma.chatThread.createMany({ data: rows.map(({ threadId }, i) => ({
      id: threadId, projectId: world.projectId, kind: 'PROJECT', title: `B3 ${i}`, createdById: world.ids.dev,
      backend: { kind: 'native', model: 'm1' }, skills: [],
    })) });
    await prisma.threadWorktree.createMany({ data: rows.map(({ worktreeId, threadId, prNumber }, i) => ({
      id: worktreeId, threadId, repoId: world.repoId, feature: `b3-${i}`, baseRef: 'main',
      specPath: `.nax/features/b3-${i}/spec.md`, prNumber, prState: 'open',
    })) });
    const mergedPr = rows[batch].prNumber;
    getPullRequest.mockImplementation(async (_token: string, _owner: string, _name: string, number: number) =>
      (number === mergedPr
        ? status({ number, state: 'closed', merged: true, headSha: 'abc' })
        : status({ number, state: 'open' })));

    // First pass: the ids sort the merged PR last, so the batch of 500 stops before it.
    await expect(refresher.refresh()).resolves.toEqual(expect.objectContaining({ checked: batch, changed: 0 }));
    expect(await prStateOf(rows[batch].worktreeId)).toEqual({ prState: 'open', prHeadSha: null });

    // Second pass: the rows read above now sort behind the merged PR, which is read and stored.
    await expect(refresher.refresh()).resolves.toEqual(expect.objectContaining({ changed: 1 }));
    expect(await prStateOf(rows[batch].worktreeId)).toEqual({ prState: 'merged', prHeadSha: 'abc' });
  }, 60_000);
});
