/**
 * operator-ci-rerun US-006: the CI runs that ran out of time — the dashboard's read of them, and the
 * operator's check that opens a finding for each one until it is cleared.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/ci-runs/ci-timeout-check.integration.spec.ts
 */
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../../src/generated/prisma/client';
import { CiTimeoutReader } from '../../../../src/fleet/ci-runs/ci-timeout.reader';
import { PrismaCiRunRepository } from '../../../../src/fleet/ci-runs/prisma-ci-run.repository';
import { OperatorTicker } from '../../../../src/fleet/operator/operator.ticker';
import { fixtureDb } from '../../../helpers/action-context';
import { bootHttpApp } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

const describeDb = canRunDbTests() ? describe : describe.skip;

/** Every read of this spec is measured against this moment; `minutes` and `secondsBefore` move from it. */
const NOW = new Date('2027-03-02T12:00:00.000Z');
const minutes = (n: number): Date => new Date(NOW.getTime() + n * 60_000);
const secondsBefore = (sec: number): Date => new Date(NOW.getTime() - sec * 1000);
const CI_POLL_SEC = 300;
const INSTALLATION_ID = 7n;

vi.setConfig({ testTimeout: 60_000 });

describeDb('ci timeout check (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let repository: PrismaCiRunRepository;
  let ticker: OperatorTicker;
  /** The start of the process: the operator's boot grace is measured from it. */
  let started: Date;
  let seq = 0;

  /** `minutes` after the start of the process. */
  const at = (n: number): Date => new Date(started.getTime() + n * 60_000);

  /** The reader under test, over the store of the running application. */
  const reader = (ciPollSec: number = CI_POLL_SEC) => new CiTimeoutReader(repository, { ciPollSec });

  /** A project and a GitHub repository whose CI rerun switch is on and which the watch looked at just now. */
  const watchedRepo = async (over: Record<string, unknown> = {}) => {
    const project = await db.project.create({
      data: { name: 'ci-timeout', slug: `ci-timeout-${++seq}`, key: `CIT${seq}` },
    });
    const repo = await db.fleetRepo.create({
      data: {
        projectId: project.id, provider: 'github', owner: 'acme', name: 'web', defaultBranch: 'main',
        githubInstallationId: INSTALLATION_ID, createdById: 'u1',
        ciRerun: true, ciRerunEnabledAt: minutes(-90), ciCheckedAt: NOW, ...over,
      },
    });
    return { project, repo };
  };

  /** An open row as the watch stored it when a run of an open pull request ran out of time. */
  const timeoutRow = (repoId: string, over: Record<string, unknown> = {}) => db.fleetCiRun.create({
    data: {
      repoId,
      runId: '1001',
      workflow: 'CI',
      prNumber: 12,
      headSha: 'sha-12',
      url: 'https://github.com/acme/web/actions/runs/1001',
      timedOutJobs: ['test'],
      blockedBy: null,
      endedAt: minutes(-30),
      attempt: 1,
      status: 'completed',
      conclusion: 'cancelled',
      ...over,
    },
  });

  beforeAll(async () => {
    started = new Date();
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    repository = new PrismaCiRunRepository({ client: db } as never);
    ticker = app.get(OperatorTicker);
  }, 60_000);

  afterAll(async () => {
    // The projects this file made are its own: every other row it wrote went with the repositories.
    await db?.fleetCiRun.deleteMany();
    await db?.fleetRepo.deleteMany();
    await db?.project.deleteMany({ where: { slug: { startsWith: 'ci-timeout-' } } });
    await app?.close();
  });

  beforeEach(async () => {
    await db.operatorFinding.deleteMany();
    await db.operatorCheck.deleteMany();
    await db.fleetCiRun.deleteMany();
    await db.fleetRepo.deleteMany();
    await db.runner.deleteMany();
    await db.auditEntry.deleteMany();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('CiTimeoutReader.read', () => {
    it('AC-4: leaves out a row with an empty timedOutJobs', async () => {
      const { repo } = await watchedRepo();
      await timeoutRow(repo.id, { runId: 'empty', timedOutJobs: [] });
      const kept = await timeoutRow(repo.id, { runId: 'kept' });

      const read = await reader().read(null, NOW);

      expect(read.timeouts.map((timeout) => timeout.id)).toEqual([kept.id]);
      expect(read.partial).toBe(false);
    });

    it('AC-5: leaves out a row whose repository has the switch off', async () => {
      const { repo } = await watchedRepo({ ciRerun: false });
      await timeoutRow(repo.id);

      const read = await reader().read(null, NOW);

      expect(read.timeouts).toEqual([]);
    });

    it('AC-6: leaves out a row whose endedAt is before the repository\'s ciRerunEnabledAt', async () => {
      const { repo } = await watchedRepo();
      await timeoutRow(repo.id, { runId: 'before', endedAt: minutes(-120) });
      const after = await timeoutRow(repo.id, { runId: 'after', endedAt: minutes(-30) });

      const read = await reader().read(null, NOW);

      expect(read.timeouts.map((timeout) => timeout.id)).toEqual([after.id]);
    });

    it('AC-7: with a project id answers only the rows of that project\'s repositories', async () => {
      const mine = await watchedRepo();
      const theirs = await watchedRepo({ name: 'api' });
      const mineRow = await timeoutRow(mine.repo.id, { runId: 'mine' });
      await timeoutRow(theirs.repo.id, { runId: 'theirs' });

      const read = await reader().read(mine.project.id, NOW);

      expect(read.timeouts.map((timeout) => timeout.id)).toEqual([mineRow.id]);
      expect(read.timeouts[0]).toMatchObject({ projectId: mine.project.id, projectSlug: mine.project.slug, repo: 'acme/web' });
    });

    it('AC-8: answers the 200 oldest of 201 rows with partial true', async () => {
      const { repo } = await watchedRepo();
      await db.fleetCiRun.createMany({
        data: Array.from({ length: 201 }, (_, i) => ({
          repoId: repo.id,
          runId: `run-${i}`,
          workflow: 'CI',
          prNumber: i + 1,
          headSha: `sha-${i + 1}`,
          url: `https://github.com/acme/web/actions/runs/${i}`,
          timedOutJobs: ['test'],
          blockedBy: null,
          endedAt: new Date(NOW.getTime() - (201 - i) * 1000),
          attempt: 1,
          status: 'completed',
          conclusion: 'cancelled',
        })),
      });

      const read = await reader().read(null, NOW);

      expect(read.timeouts).toHaveLength(200);
      expect(read.partial).toBe(true);
      expect(read.timeouts.map((timeout) => timeout.prNumber)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
    });

    it('AC-9: answers partial true when a watched repository was last checked 901 seconds ago, and false for 899', async () => {
      const { repo } = await watchedRepo({ ciCheckedAt: secondsBefore(901) });

      expect((await reader().read(null, NOW)).partial).toBe(true);

      await db.fleetRepo.update({ where: { id: repo.id }, data: { ciCheckedAt: secondsBefore(899) } });

      expect((await reader().read(null, NOW)).partial).toBe(false);
    });

    it('AC-10: answers partial false for a watched repository without ciCheckedAt that was enabled 899 seconds ago', async () => {
      await watchedRepo({ ciCheckedAt: null, ciRerunEnabledAt: secondsBefore(899) });

      expect((await reader().read(null, NOW)).partial).toBe(false);
    });
  });

  describe('OperatorTicker.run', () => {
    const keyOf = (id: string): string => `ci_timed_out:${id}`;

    /** A watched repository whose switch was turned on before the process started, and a timeout row of it. */
    const stored = async () => {
      const { repo } = await watchedRepo({
        ciRerunEnabledAt: new Date(started.getTime() - 90 * 60_000),
        ciCheckedAt: started,
      });
      const row = await timeoutRow(repo.id, { endedAt: started });
      return { repo, row };
    };

    it('AC-11: a run opens one finding of the check ci_timed_out for a stored timeout', async () => {
      const { row } = await stored();

      await expect(ticker.run(at(10))).resolves.toMatchObject({ opened: 1, closed: 0 });

      const finding = await db.operatorFinding.findFirstOrThrow({ where: { key: keyOf(row.id) } });
      expect(finding).toMatchObject({ checkId: 'ci_timed_out', key: keyOf(row.id), closedAt: null, closeReason: null });
      expect(finding.evidence).toMatchObject({
        kind: 'ci_timed_out', subjectType: 'ci_run', subjectId: row.id, subjectName: 'CI on #12',
        ciRun: { repo: 'acme/web', prNumber: 12, jobs: ['test'], blockedBy: null, state: 'timed_out' },
      });
    });

    it('AC-12: closes that finding after the row was cleared', async () => {
      const { repo, row } = await stored();
      await expect(ticker.run(at(10))).resolves.toMatchObject({ opened: 1, closed: 0 });
      const opened = await db.operatorFinding.findFirstOrThrow({ where: { key: keyOf(row.id) } });

      await db.fleetCiRun.update({ where: { id: row.id }, data: { clearedAt: at(10) } });
      await db.fleetRepo.update({ where: { id: repo.id }, data: { ciCheckedAt: at(11) } });
      await expect(ticker.run(at(11))).resolves.toMatchObject({ opened: 0, closed: 1 });

      const closed = await db.operatorFinding.findUniqueOrThrow({ where: { id: opened.id } });
      expect(closed.closedAt).toEqual(at(11));
      expect(closed.closeReason).toBe('cleared');
    });

    it('AC-13: keeps that finding open while the repository was not checked for 901 seconds, also after the row was cleared', async () => {
      const { repo, row } = await stored();
      await expect(ticker.run(at(10))).resolves.toMatchObject({ opened: 1, closed: 0 });
      const opened = await db.operatorFinding.findFirstOrThrow({ where: { key: keyOf(row.id) } });

      const next = at(11);
      await db.fleetCiRun.update({ where: { id: row.id }, data: { clearedAt: at(10) } });
      await db.fleetRepo.update({
        where: { id: repo.id },
        data: { ciCheckedAt: new Date(next.getTime() - 901_000) },
      });

      await expect(ticker.run(next)).resolves.toEqual({ opened: 0, closed: 0 });

      const kept = await db.operatorFinding.findUniqueOrThrow({ where: { id: opened.id } });
      expect(kept).toMatchObject({ closedAt: null, closeReason: null });
      // The run was partial: the check says it could not check every repository, and closes nothing.
      const check = await db.operatorCheck.findUniqueOrThrow({ where: { id: 'ci_timed_out' } });
      expect(check).toMatchObject({ lastRunAt: next, lastOutcome: 'partial' });
    });
  });
});
