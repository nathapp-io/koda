/**
 * operator-release-watch US-008: the waiting work and the undeployed releases — the dashboard's read
 * of them, and the operator's two checks that open a finding for each repository and environment
 * until the wait is over.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/release-watch/release-watch-check.integration.spec.ts
 */
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../../src/generated/prisma/client';
import { FleetDashboardService } from '../../../../src/fleet/dashboard/dashboard.service';
import { OperatorTicker } from '../../../../src/fleet/operator/operator.ticker';
import { PrismaReleaseWatchRepository } from '../../../../src/fleet/release-watch/prisma-release-watch.repository';
import { RELEASE_ITEMS_MAX, ReleaseWatchReader } from '../../../../src/fleet/release-watch/release-watch.reader';
import { fixtureDb } from '../../../helpers/action-context';
import { bootHttpApp } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

const describeDb = canRunDbTests() ? describe : describe.skip;

/** The default `FLEET_RELEASE_POLL_SEC`: a watched repository is late after three of these. */
const RELEASE_POLL_SEC = 900;
const DAY_MS = 86_400_000;
const INSTALLATION_ID = 7n;

vi.setConfig({ testTimeout: 60_000 });

describeDb('release watch checks (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let repository: PrismaReleaseWatchRepository;
  let ticker: OperatorTicker;
  let dashboard: FleetDashboardService;
  /** The start of the process: the operator's boot grace is measured from it. */
  let started: Date;
  let seq = 0;

  /** `minutes` after the start of the process. */
  const at = (minutes: number): Date => new Date(started.getTime() + minutes * 60_000);
  const daysBefore = (days: number, from: Date): Date => new Date(from.getTime() - days * DAY_MS);
  const hoursBefore = (hours: number, from: Date): Date => new Date(from.getTime() - hours * 3_600_000);
  const secondsBefore = (seconds: number, from: Date): Date => new Date(from.getTime() - seconds * 1000);

  /** The reader under test, over the store of the running application. */
  const reader = (releasePollSec: number = RELEASE_POLL_SEC) => new ReleaseWatchReader(repository, { releasePollSec });

  /** A project and a GitHub repository the release watch is switched on for. */
  const watchedRepo = async (over: Record<string, unknown> = {}) => {
    const project = await db.project.create({
      data: { name: 'release-watch', slug: `release-watch-${++seq}`, key: `RW${seq}` },
    });
    const repo = await db.fleetRepo.create({
      data: {
        projectId: project.id, provider: 'github', owner: 'acme', name: `web-${seq}`, defaultBranch: 'main',
        githubInstallationId: INSTALLATION_ID, createdById: 'u1',
        releaseWatch: true, releaseWatchDays: 7, releaseWatchEnabledAt: daysBefore(30, at(0)), ...over,
      },
    });
    return { project, repo };
  };

  /** What the watch last stored for a repository: a stable tag and the work its release does not carry. */
  const storedRelease = (repoId: string, over: Record<string, unknown> = {}) => db.fleetRepoRelease.create({
    data: {
      repoId, tag: 'v1.2.0', taggedAt: at(-60), unreleasedCommits: 3,
      oldestUnreleasedAt: daysBefore(7, at(0)), checkedAt: at(0), ...over,
    },
  });

  /** One environment of a watched repository, as the dashboard read sees it. */
  const environment = (repoId: string, over: Record<string, unknown> = {}) => db.fleetEnvironment.create({
    data: {
      repoId, name: 'production', url: 'https://env.example.test/version', versionField: 'version',
      watchedFrom: daysBefore(30, at(0)), version: '1.1.0', readAt: hoursBefore(2, at(0)), behindSince: null, ...over,
    },
  });

  const workKey = (repoId: string): string => `work_unreleased:${repoId}`;
  const environmentKey = (id: string): string => `release_undeployed:${id}`;

  beforeAll(async () => {
    started = new Date();
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    repository = new PrismaReleaseWatchRepository({ client: db } as never);
    ticker = app.get(OperatorTicker);
    dashboard = app.get(FleetDashboardService);
  }, 60_000);

  afterAll(async () => {
    // The projects this file made are its own: every other row it wrote went with the repositories.
    await db?.fleetRepo.deleteMany();
    await db?.project.deleteMany({ where: { slug: { startsWith: 'release-watch-' } } });
    await app?.close();
  });

  beforeEach(async () => {
    await db.operatorFinding.deleteMany();
    await db.operatorCheck.deleteMany();
    await db.fleetRepo.deleteMany();
    await db.runner.deleteMany();
    await db.auditEntry.deleteMany();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('OperatorTicker.run', () => {
    it('AC-1: opens work_unreleased:<repo id> for a repository whose oldest unreleased commit is 7 days old', async () => {
      const { project, repo } = await watchedRepo();
      await storedRelease(repo.id, { oldestUnreleasedAt: daysBefore(7, at(10)), checkedAt: at(0) });

      await expect(ticker.run(at(10))).resolves.toMatchObject({ opened: 1, closed: 0 });

      const finding = await db.operatorFinding.findFirstOrThrow({ where: { key: workKey(repo.id) } });
      expect(finding).toMatchObject({
        checkId: 'work_unreleased', key: workKey(repo.id), closedAt: null, closeReason: null,
      });
      expect(finding.evidence).toMatchObject({
        kind: 'work_unreleased', severity: 'warning', subjectType: 'repo', subjectId: repo.id,
        subjectName: `acme/${repo.name}`, projectSlug: project.slug,
        release: {
          tag: 'v1.2.0', commits: 3,
          url: `https://github.com/acme/${repo.name}/compare/v1.2.0...main`,
        },
      });
    });

    it('AC-2: opens no finding when that commit is 6 days old', async () => {
      const { repo } = await watchedRepo();
      await storedRelease(repo.id, { oldestUnreleasedAt: daysBefore(6, at(10)), checkedAt: at(0) });

      await expect(ticker.run(at(10))).resolves.toEqual({ opened: 0, closed: 0 });
      await expect(db.operatorFinding.count()).resolves.toBe(0);
    });

    it('AC-3: with releaseWatchDays 14 opens no finding when that commit is 13 days old', async () => {
      const { repo } = await watchedRepo({ releaseWatchDays: 14 });
      await storedRelease(repo.id, { oldestUnreleasedAt: daysBefore(13, at(10)), checkedAt: at(0) });

      await expect(ticker.run(at(10))).resolves.toEqual({ opened: 0, closed: 0 });
      await expect(db.operatorFinding.count()).resolves.toBe(0);
    });

    it('AC-4: closes the finding when the repository has no unreleased commits any more', async () => {
      const { repo } = await watchedRepo();
      await storedRelease(repo.id, { oldestUnreleasedAt: daysBefore(7, at(10)), checkedAt: at(0) });
      await expect(ticker.run(at(10))).resolves.toMatchObject({ opened: 1, closed: 0 });
      const opened = await db.operatorFinding.findFirstOrThrow({ where: { key: workKey(repo.id) } });

      await db.fleetRepoRelease.update({
        where: { repoId: repo.id },
        data: { unreleasedCommits: 0, oldestUnreleasedAt: null, checkedAt: at(11) },
      });
      await expect(ticker.run(at(11))).resolves.toMatchObject({ opened: 0, closed: 1 });

      const closed = await db.operatorFinding.findUniqueOrThrow({ where: { id: opened.id } });
      expect(closed).toMatchObject({ closedAt: at(11), closeReason: 'cleared' });
    });

    it('AC-5: opens release_undeployed:<environment id> with the state behind when behindSince is 7 days ago', async () => {
      const { project, repo } = await watchedRepo();
      await storedRelease(repo.id, { unreleasedCommits: 0, oldestUnreleasedAt: null, checkedAt: at(0) });
      const env = await environment(repo.id, { behindSince: daysBefore(7, at(10)), readAt: hoursBefore(2, at(10)) });

      await expect(ticker.run(at(10))).resolves.toMatchObject({ opened: 1, closed: 0 });

      const finding = await db.operatorFinding.findFirstOrThrow({ where: { key: environmentKey(env.id) } });
      expect(finding).toMatchObject({
        checkId: 'release_undeployed', key: environmentKey(env.id), closedAt: null, closeReason: null,
      });
      expect(finding.evidence).toMatchObject({
        kind: 'release_undeployed', severity: 'warning', subjectType: 'environment', subjectId: env.id,
        subjectName: `production of acme/${repo.name}`, projectSlug: project.slug,
        since: daysBefore(7, at(10)).toISOString(),
        environment: { state: 'behind', version: '1.1.0', tag: 'v1.2.0' },
      });
    });

    it('AC-6: reports the state unread for an environment whose last version was read 24 hours ago, also when it is behind for longer than the days', async () => {
      const { repo } = await watchedRepo();
      await storedRelease(repo.id, { unreleasedCommits: 0, oldestUnreleasedAt: null, checkedAt: at(0) });
      const env = await environment(repo.id, {
        readAt: hoursBefore(24, at(10)), behindSince: daysBefore(10, at(10)),
      });

      await expect(ticker.run(at(10))).resolves.toMatchObject({ opened: 1, closed: 0 });

      const finding = await db.operatorFinding.findFirstOrThrow({ where: { key: environmentKey(env.id) } });
      expect(finding.evidence).toMatchObject({
        since: hoursBefore(24, at(10)).toISOString(),
        environment: { state: 'unread', version: '1.1.0', tag: 'v1.2.0' },
      });
    });

    it('AC-7: reports no environment that was never read in the first 24 hours after watchedFrom', async () => {
      const { repo } = await watchedRepo();
      await storedRelease(repo.id, { unreleasedCommits: 0, oldestUnreleasedAt: null, checkedAt: at(0) });
      await environment(repo.id, { readAt: null, watchedFrom: hoursBefore(1, at(10)), behindSince: null });

      await expect(ticker.run(at(10))).resolves.toEqual({ opened: 0, closed: 0 });
      await expect(db.operatorFinding.count()).resolves.toBe(0);
    });

    it('AC-8: reports nothing for a repository with the switch off', async () => {
      const { repo } = await watchedRepo({ releaseWatch: false, releaseWatchEnabledAt: null });
      await storedRelease(repo.id, { oldestUnreleasedAt: daysBefore(9, at(10)), checkedAt: at(0) });
      await environment(repo.id, { behindSince: daysBefore(9, at(10)), readAt: hoursBefore(2, at(10)) });

      await expect(ticker.run(at(10))).resolves.toEqual({ opened: 0, closed: 0 });
      await expect(db.operatorFinding.count()).resolves.toBe(0);
    });

    it('AC-9: keeps the findings open, and both outcomes partial, when a watched repository was not checked for three times releasePollSec', async () => {
      const { repo } = await watchedRepo();
      await storedRelease(repo.id, { oldestUnreleasedAt: daysBefore(7, at(10)), checkedAt: at(0) });
      const env = await environment(repo.id, { behindSince: daysBefore(7, at(10)), readAt: hoursBefore(2, at(10)) });
      await expect(ticker.run(at(10))).resolves.toMatchObject({ opened: 2, closed: 0 });
      const opened = await db.operatorFinding.findMany();
      expect(opened).toHaveLength(2);

      const next = at(11);
      // The wait is over for both, but the read is partial: it proves nothing about what it did not see.
      await db.fleetRepoRelease.update({ where: { repoId: repo.id }, data: { checkedAt: secondsBefore(2701, next) } });
      await db.fleetEnvironment.update({ where: { id: env.id }, data: { readAt: next, behindSince: null } });

      await expect(ticker.run(next)).resolves.toEqual({ opened: 0, closed: 0 });

      const kept = await db.operatorFinding.findMany({ where: { id: { in: opened.map((finding) => finding.id) } } });
      expect(kept).toHaveLength(2);
      expect(kept.every((finding) => finding.closedAt === null && finding.closeReason === null)).toBe(true);
      const checks = await db.operatorCheck.findMany({ where: { id: { in: ['work_unreleased', 'release_undeployed'] } } });
      expect(checks.map((check) => [check.id, check.lastOutcome])).toEqual([
        ['work_unreleased', 'partial'], ['release_undeployed', 'partial'],
      ]);
    });

    it('AC-15: with releaseWatchDays 14 opens no finding with the state behind when behindSince is 13 days ago', async () => {
      const { repo } = await watchedRepo({ releaseWatchDays: 14 });
      await storedRelease(repo.id, { unreleasedCommits: 0, oldestUnreleasedAt: null, checkedAt: at(0) });
      await environment(repo.id, { behindSince: daysBefore(13, at(10)), readAt: hoursBefore(2, at(10)) });

      await expect(ticker.run(at(10))).resolves.toEqual({ opened: 0, closed: 0 });
      await expect(db.operatorFinding.count()).resolves.toBe(0);
    });
  });

  describe('ReleaseWatchReader.read', () => {
    it('AC-13: the dashboard of a project answers only the items of its own repositories', async () => {
      const mine = await watchedRepo();
      const theirs = await watchedRepo({ name: 'api' });
      await storedRelease(mine.repo.id, { checkedAt: at(0) });
      await storedRelease(theirs.repo.id, { checkedAt: at(0) });
      const env = await environment(mine.repo.id, { behindSince: daysBefore(8, at(0)) });
      const theirEnv = await environment(theirs.repo.id, { behindSince: daysBefore(8, at(0)) });

      const view = await dashboard.snapshot({ kind: 'project', projectId: mine.project.id }, at(0), 'u1');
      expect(view.attention.map((item) => item.key).sort()).toEqual([environmentKey(env.id), workKey(mine.repo.id)].sort());

      const read = await reader().read(mine.project.id, at(0));
      expect(read.unreleased.map((one) => one.repoId)).toEqual([mine.repo.id]);
      expect(read.undeployed.map((one) => one.environmentId)).toEqual([env.id]);
      // The global read answers both repositories, so the filter is what left the other one out.
      const all = await reader().read(null, at(0));
      expect(all.unreleased.map((one) => one.repoId).sort()).toEqual([mine.repo.id, theirs.repo.id].sort());
      expect(all.undeployed.map((one) => one.environmentId).sort()).toEqual([env.id, theirEnv.id].sort());
    });

    it('AC-14: answers partial false for a switched-on repository of a deleted project, and for one without a stored row that was switched on less than three intervals ago', async () => {
      const { project } = await watchedRepo({ releaseWatchEnabledAt: at(-600) });
      await db.project.update({ where: { id: project.id }, data: { deletedAt: at(-300) } });
      // The switch was on for ten hours, so a repository of a live project would be late.
      expect((await reader().read(null, at(10))).partial).toBe(false);

      await watchedRepo({ releaseWatchEnabledAt: secondsBefore(2699, at(10)) });
      expect((await reader().read(null, at(10))).partial).toBe(false);

      await expect(ticker.run(at(10))).resolves.toEqual({ opened: 0, closed: 0 });
      const checks = await db.operatorCheck.findMany({ where: { id: { in: ['work_unreleased', 'release_undeployed'] } } });
      expect(checks.map((check) => [check.id, check.lastOutcome])).toEqual([
        ['work_unreleased', 'ok'], ['release_undeployed', 'ok'],
      ]);
    });

    it('answers partial true when a watched repository was not checked for three times releasePollSec, and false 100 seconds earlier', async () => {
      const { repo } = await watchedRepo();
      await storedRelease(repo.id, { unreleasedCommits: 0, oldestUnreleasedAt: null, checkedAt: secondsBefore(2699, at(10)) });

      expect((await reader().read(null, at(10))).partial).toBe(false);

      await db.fleetRepoRelease.update({ where: { repoId: repo.id }, data: { checkedAt: secondsBefore(2701, at(10)) } });

      expect((await reader().read(null, at(10))).partial).toBe(true);
    });

    it('answers partial true at exactly three intervals without a check, with a stored row and without one', async () => {
      const { repo } = await watchedRepo();
      await storedRelease(repo.id, { unreleasedCommits: 0, oldestUnreleasedAt: null, checkedAt: secondsBefore(2700, at(10)) });

      expect((await reader().read(null, at(10))).partial).toBe(true);

      // The same moment, counted from the switch while the repository has no stored row.
      await db.fleetRepoRelease.delete({ where: { repoId: repo.id } });
      await db.fleetRepo.update({
        where: { id: repo.id },
        data: { releaseWatchEnabledAt: secondsBefore(2700, at(10)) },
      });

      expect((await reader().read(null, at(10))).partial).toBe(true);
    });

    it('compares the three waiting thresholds in UTC under a session time zone that is not UTC', async () => {
      // Six days and twenty hours before the read: a session nine hours ahead of UTC would make the
      // naive columns look more than seven days old if the bound were read in the session's zone.
      const almost = new Date(at(0).getTime() - 6 * DAY_MS - 20 * 3_600_000);
      const waiting = await watchedRepo();
      await storedRelease(waiting.repo.id, { oldestUnreleasedAt: almost, checkedAt: at(0) });
      const envAlmost = await environment(waiting.repo.id, {
        behindSince: almost, readAt: hoursBefore(20, at(0)),
      });

      const overdue = await watchedRepo();
      await storedRelease(overdue.repo.id, { oldestUnreleasedAt: daysBefore(7, at(0)), checkedAt: at(0) });
      const envBehind = await environment(overdue.repo.id, {
        name: 'production', behindSince: daysBefore(7, at(0)), readAt: hoursBefore(2, at(0)),
      });
      // Read 23 hours ago: an hour short of the unread rule, and 24 hours ago for the positive control.
      const envRecent = await environment(overdue.repo.id, {
        name: 'staging', behindSince: null, readAt: hoursBefore(23, at(0)),
      });
      const envUnread = await environment(overdue.repo.id, {
        name: 'demo', behindSince: null, readAt: hoursBefore(24, at(0)),
      });

      const inTokyo = await db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE 'Asia/Tokyo'`);
        const zoned = new PrismaReleaseWatchRepository({ client: tx } as never);
        return {
          zone: (await tx.$queryRawUnsafe<Array<{ zone: string }>>('SELECT current_setting(\'TimeZone\') AS zone'))[0]?.zone,
          unreleased: await zoned.listUnreleased(null, at(0), RELEASE_ITEMS_MAX),
          undeployed: await zoned.listUndeployed(null, at(0), RELEASE_ITEMS_MAX),
        };
      });

      // The session really was nine hours ahead of UTC, so neither list can be vacuous.
      expect(inTokyo.zone).toBe('Asia/Tokyo');
      expect(inTokyo.unreleased.map((one) => one.repoId)).toEqual([overdue.repo.id]);
      expect(inTokyo.undeployed.map((one) => one.environmentId).sort())
        .toEqual([envBehind.id, envUnread.id].sort());
      expect(inTokyo.undeployed.find((one) => one.environmentId === envBehind.id)).toMatchObject({ state: 'behind' });
      expect(inTokyo.undeployed.find((one) => one.environmentId === envUnread.id)).toMatchObject({ state: 'unread' });
      expect(inTokyo.undeployed.map((one) => one.environmentId)).not.toContain(envAlmost.id);
      expect(inTokyo.undeployed.map((one) => one.environmentId)).not.toContain(envRecent.id);
    });

    it('answers partial true when a list has 200 entries, oldest first', async () => {
      const project = await db.project.create({
        data: { name: 'release-watch-many', slug: `release-watch-many-${++seq}`, key: `RWM${seq}` },
      });
      const repoIds: string[] = [];
      for (let i = 0; i < RELEASE_ITEMS_MAX; i += 1) {
        const repo = await db.fleetRepo.create({
          data: {
            projectId: project.id, provider: 'github', owner: 'acme', name: `many-${i}`, defaultBranch: 'main',
            githubInstallationId: INSTALLATION_ID, createdById: 'u1',
            releaseWatch: true, releaseWatchDays: 7, releaseWatchEnabledAt: at(-600),
          },
        });
        repoIds.push(repo.id);
      }
      await db.fleetRepoRelease.createMany({
        data: repoIds.map((repoId, i) => ({
          repoId, tag: 'v1.2.0', taggedAt: daysBefore(30, at(0)), unreleasedCommits: 1,
          // Seven days ago and a second apart, so the oldest is the first created and the order is checkable.
          oldestUnreleasedAt: new Date(daysBefore(7, at(0)).getTime() - (RELEASE_ITEMS_MAX - i) * 1000),
          checkedAt: at(0),
        })),
      });

      const read = await reader().read(project.id, at(0));

      expect(read.unreleased).toHaveLength(RELEASE_ITEMS_MAX);
      expect(read.partial).toBe(true);
      expect(read.unreleased.map((one) => one.oldestUnreleasedAt.getTime()))
        .toEqual([...read.unreleased.map((one) => one.oldestUnreleasedAt.getTime())].sort((a, b) => a - b));
    });
  });
});
