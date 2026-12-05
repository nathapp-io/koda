import { canRunDbTests } from '../../helpers/test-environment';
import { PrismaFleetRepoRepository } from '../../../src/fleet/repos/prisma-fleet-repo.repository';
import type { FleetReviewSettingValue } from '../../../src/fleet/reviews/review-timing';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp } from '../../helpers/http-app';
import { asTestActor, fixtureDb } from '../../helpers/action-context';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import type { NathApplication } from '@nathapp/nestjs-app';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
describeIntegration('FleetRepo auto-review repository (PG)', () => {
  let app: NathApplication;
  let prisma: PrismaClient;
  let repos: PrismaFleetRepoRepository;
  let seq = 0;
  const project = async (deletedAt: Date | null = null) => {
    const id = ++seq;
    return prisma.project.create({ data: { name: `review ${id}`, slug: `review-${id}`, key: `RV${id}`, deletedAt } });
  };
  const create = async (projectId: string, over: Partial<{ provider: string; githubInstallationId: bigint | null }> & { name: string }) =>
    repos.create({ projectId, provider: over.provider ?? 'github', owner: 'acme', name: over.name, defaultBranch: 'main',
      githubInstallationId: over.githubInstallationId === undefined ? 77n : over.githubInstallationId, createdById: 'actor' });

  /** US-003: the pass time and the instance timing the due rule falls back to. */
  const NOW = new Date('2026-01-01T12:00:00.000Z');
  const SETTING: FleetReviewSettingValue = { trigger: 'interval', intervalMinutes: 5 };
  const minutesBefore = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
  /**
   * US-003: a repo that carries the auto-review flag and its timing, written straight to the row so the
   * fixtures stay about the due rule (the routes have their own integration spec).
   */
  const autoReviewRepo = async (projectId: string, over: {
    name: string; lastPolledAt?: Date | null; trigger?: string | null; intervalMinutes?: number | null;
  }) => {
    const inserted = await create(projectId, { name: over.name });
    await prisma.fleetRepo.update({ where: { id: inserted.id }, data: {
      autoReview: true,
      autoReviewLastPolledAt: over.lastPolledAt ?? null,
      autoReviewTrigger: over.trigger ?? null,
      autoReviewIntervalMinutes: over.intervalMinutes ?? null,
    } });
    return inserted;
  };
  /** Each US-003 test owns the due set: earlier tests leave enabled repos behind. */
  const clearAutoReview = () => prisma.fleetRepo.updateMany({ data: { autoReview: false } });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    prisma = fixtureDb(app);
    repos = asTestActor(app.get(PrismaFleetRepoRepository), { type: 'SYSTEM', id: 'seed' });
  }, 30_000);
  afterAll(async () => { await app?.close(); });

  it('AC-1: registration input without auto-review fields reads default false', async () => {
    const p = await project();
    expect((await create(p.id, { name: 'default-off' })).autoReview).toBe(false);
  });

  it('AC-2: registration input reads the default profiles and cost', async () => {
    const p = await project();
    const inserted = await create(p.id, { name: 'default-values' });
    const row = await repos.findById(inserted.id);
    expect(row).toMatchObject({ autoReviewProfiles: [], autoReviewMaxCostUsd: '1.0000' });
  });

  it('AC-6: returns an enabled GitHub repo with an installation', async () => {
    const p = await project();
    const inserted = await create(p.id, { name: 'eligible' });
    await prisma.fleetRepo.update({ where: { id: inserted.id }, data: { autoReview: true } });
    expect((await repos.findDueAutoReviewPage(NOW, SETTING, 50)).map((r) => r.id)).toContain(inserted.id);
  });

  it('AC-7: excludes enabled repos in soft-deleted projects', async () => {
    const p = await project(new Date());
    const inserted = await create(p.id, { name: 'deleted-project' });
    await prisma.fleetRepo.update({ where: { id: inserted.id }, data: { autoReview: true } });
    expect((await repos.findDueAutoReviewPage(NOW, SETTING, 50)).map((r) => r.id)).not.toContain(inserted.id);
  });

  it('AC-8: excludes repos whose auto-review flag is false', async () => {
    const p = await project();
    const inserted = await create(p.id, { name: 'disabled' });
    expect((await repos.findDueAutoReviewPage(NOW, SETTING, 50)).map((r) => r.id)).not.toContain(inserted.id);
  });

  it('AC-9: excludes enabled repos without a GitHub installation', async () => {
    const p = await project();
    const inserted = await create(p.id, { name: 'no-installation', githubInstallationId: null });
    await prisma.fleetRepo.update({ where: { id: inserted.id }, data: { autoReview: true } });
    expect((await repos.findDueAutoReviewPage(NOW, SETTING, 50)).map((r) => r.id)).not.toContain(inserted.id);
  });

  it('AC-10: includes enabled GitLab repos with credentials', async () => {
    await prisma.fleetRepo.updateMany({ data: { autoReview: false } });
    const p = await project();
    const inserted = await create(p.id, { name: 'gitlab-connected', provider: 'gitlab', githubInstallationId: null });
    await prisma.fleetRepoGitlabCredential.create({ data: { repoId: inserted.id, gitlabProjectId: 42, encryptedReadToken: 'r', encryptedWriteToken: 'w', readTokenUserId: 1, readTokenUsername: 'read', writeTokenUserId: 2, writeTokenUsername: 'write', writeTokenIsBot: false } });
    await prisma.fleetRepo.update({ where: { id: inserted.id }, data: { autoReview: true } });
    expect((await repos.findDueAutoReviewPage(NOW, SETTING, 50)).map((r) => r.id)).toContain(inserted.id);
  });

  it('AC-11: excludes enabled GitLab repos without credentials', async () => {
    await prisma.fleetRepo.updateMany({ data: { autoReview: false } });
    const p = await project();
    const inserted = await create(p.id, { name: 'gitlab-disconnected', provider: 'gitlab', githubInstallationId: null });
    await prisma.fleetRepo.update({ where: { id: inserted.id }, data: { autoReview: true } });
    expect((await repos.findDueAutoReviewPage(NOW, SETTING, 50)).map((r) => r.id)).not.toContain(inserted.id);
  });

  it('AC-10: limits results and orders enabled repos by id', async () => {
    await prisma.fleetRepo.updateMany({ data: { autoReview: false } });
    const p = await project();
    const rows = await Promise.all(['a', 'b', 'c'].map((name) => create(p.id, { name })));
    await prisma.fleetRepo.updateMany({ where: { id: { in: rows.map((r) => r.id) } }, data: { autoReview: true } });
    const page = await repos.findDueAutoReviewPage(NOW, SETTING, 2);
    const expected = rows.map((r) => r.id).sort().slice(0, 2);
    expect(page.map((r) => r.id)).toEqual(expected);
  });

  describe('US-003: the due rule', () => {
    it('US-003 AC-2: returns the repo polled 6 minutes ago and not the one polled 2 minutes ago', async () => {
      await clearAutoReview();
      const p = await project();
      const due = await autoReviewRepo(p.id, { name: 'due-six-minutes', lastPolledAt: minutesBefore(6) });
      const waiting = await autoReviewRepo(p.id, { name: 'polled-two-minutes', lastPolledAt: minutesBefore(2) });

      const page = await repos.findDueAutoReviewPage(NOW, SETTING, 50);

      expect(page.map((r) => r.id)).toEqual([due.id]);
      expect(page.map((r) => r.id)).not.toContain(waiting.id);
    });

    it('US-003 AC-2: a repo polled exactly one instance interval ago is due', async () => {
      await clearAutoReview();
      const p = await project();
      const boundary = await autoReviewRepo(p.id, { name: 'exactly-five', lastPolledAt: minutesBefore(5) });

      expect((await repos.findDueAutoReviewPage(NOW, SETTING, 50)).map((r) => r.id)).toEqual([boundary.id]);
    });

    it('US-003 AC-3: returns a due 1-minute repo hidden behind 60 not-due 1440-minute repos polled earlier', async () => {
      await clearAutoReview();
      const p = await project();
      const slow = await Promise.all(Array.from({ length: 60 }, (_unused, index) =>
        autoReviewRepo(p.id, { name: `slow-${index}`, lastPolledAt: minutesBefore(10), trigger: 'interval', intervalMinutes: 1440 })));
      // Polled last of all: an id-ordered or last-polled-ordered page would show it after the 60 slow repos.
      const recent = await autoReviewRepo(p.id, { name: 'fast-one', lastPolledAt: minutesBefore(2), trigger: 'interval', intervalMinutes: 1 });

      const page = await repos.findDueAutoReviewPage(NOW, SETTING, 50);

      expect(slow).toHaveLength(60);
      expect(page.map((r) => r.id)).toEqual([recent.id]);
    });

    it('US-003 AC-4: returns a never-polled repo before a due repo polled 10 minutes ago', async () => {
      await clearAutoReview();
      const p = await project();
      const tenMinutes = await autoReviewRepo(p.id, { name: 'due-ten-minutes', lastPolledAt: minutesBefore(10) });
      const never = await autoReviewRepo(p.id, { name: 'never-polled', lastPolledAt: null });

      const page = await repos.findDueAutoReviewPage(NOW, SETTING, 50);

      expect(page.map((r) => r.id)).toEqual([never.id, tenMinutes.id]);
    });

    it('US-003 AC-5: omits a due repo whose project is soft-deleted', async () => {
      await clearAutoReview();
      const live = await project();
      const deleted = await project(new Date());
      const hidden = await autoReviewRepo(deleted.id, { name: 'deleted-project-repo', lastPolledAt: minutesBefore(60) });
      const shown = await autoReviewRepo(live.id, { name: 'live-project-repo', lastPolledAt: minutesBefore(60) });

      const page = await repos.findDueAutoReviewPage(NOW, SETTING, 50);

      expect(page.map((r) => r.id)).toEqual([shown.id]);
      expect(page.map((r) => r.id)).not.toContain(hidden.id);
    });

    it('stamping a repo takes it out of the due page until its interval elapses again', async () => {
      await clearAutoReview();
      const p = await project();
      const stamped = await autoReviewRepo(p.id, { name: 'stamped-now', lastPolledAt: minutesBefore(60) });
      expect((await repos.findDueAutoReviewPage(NOW, SETTING, 50)).map((r) => r.id)).toEqual([stamped.id]);

      await repos.markAutoReviewPolled(stamped.id, NOW);

      expect((await repos.findDueAutoReviewPage(NOW, SETTING, 50)).map((r) => r.id)).toEqual([]);
      expect((await repos.findDueAutoReviewPage(minutesBefore(-10), SETTING, 50)).map((r) => r.id)).toEqual([stamped.id]);
    });
  });
});
