/**
 * operator-telegram US-009: the digest a person receives — what one tick sends (AC-1), and what its
 * reads count against PostgreSQL: the jobs line (AC-6, AC-7, AC-8), the missions line (AC-9) and the
 * Operator counts (AC-10).
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/telegram/telegram-digest.integration.spec.ts
 */
import { randomUUID } from 'node:crypto';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { Test, TestingModule } from '@nestjs/testing';
import { AppFactory, NathApplication } from '@nathapp/nestjs-app';
import { AppModule } from '../../../src/app.module';
import { Prisma, PrismaClient } from '../../../src/generated/prisma/client';
import type { AttentionItem } from '../../../src/fleet/dashboard/dashboard.types';
import { grantBaseline, grantRole } from '../../../src/permissions/test-helpers/permission-fixtures';
import { TelegramClient } from '../../../src/telegram/telegram-client';
import { TelegramDigestBuilder } from '../../../src/telegram/telegram-digest.builder';
import { PrismaTelegramDigestRepository } from '../../../src/telegram/prisma-telegram-digest.repository';
import { TelegramDispatcher } from '../../../src/telegram/telegram-dispatcher';
import { expectGuardActive, fixtureDb, withTestActor } from '../../helpers/action-context';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const BOT_TOKEN = '123456789:AAbbCCddEEffGGhhIIjjKKllMMnnOOppQQ';
const WEB_URL = 'https://koda.example.test';
const CHAT_ID = '4242';

/** The period every digest of the reads below covers: 2027-03-01 00:00 UTC included, and not its end. */
const START = new Date('2027-03-01T00:00:00Z');
const END = new Date('2027-03-02T00:00:00Z');
const DIGEST_LINK = { timezone: 'UTC', minimalText: false };

/** F1: more missions with a phase job in the period than a digest can list, and more than any read cap. */
const BULK_MISSIONS = 205;
/** The five lines a digest shows. */
const LIST_LIMIT = 5;

/** A project role that reaches one project and holds no fleet key at all. */
const NARROW_ROLE = 'digest-narrow';
/** A project role that reads jobs but not missions. */
const JOBS_ONLY_ROLE = 'digest-jobs-only';

interface Fixture {
  projectId: string;
  repoId: string;
}

describeIntegration('telegram digest (PG) (operator-telegram US-009)', () => {
  let nest: TestingModule;
  let app: NathApplication;
  let db: PrismaClient;
  let builder: TelegramDigestBuilder;
  let dispatcher: TelegramDispatcher;
  let client: TelegramClient;
  const ids = { developer: '', jobsy: '', operator: '', digester: '', quietDev: '', bulkDev: '', reminderOwner: '', reminderOther: '' };
  let acme: Fixture;
  let other: Fixture;
  let gone: Fixture;
  let narrow: Fixture;
  let quiet: Fixture;
  const previous = {
    TELEGRAM_BOT_TOKEN: process.env['TELEGRAM_BOT_TOKEN'],
    WEB_PUBLIC_URL: process.env['WEB_PUBLIC_URL'],
    FLEET_SWEEP_ENABLED: process.env['FLEET_SWEEP_ENABLED'],
  };

  let featureSeq = 0;
  const feature = (tag: string): string => `${tag}-${++featureSeq}-${randomUUID().slice(0, 8)}`;

  /** A finished job of a project, finished in the middle of the period unless a case says otherwise. */
  const job = (
    fixture: Fixture,
    over: Partial<Prisma.FleetJobUncheckedCreateInput> = {},
  ): Promise<{ id: string }> => db.fleetJob.create({
    data: {
      projectId: fixture.projectId,
      repoId: fixture.repoId,
      ref: 'main',
      command: 'RUN',
      feature: feature('job'),
      profiles: [],
      selectorLabels: [],
      maxCostUsd: new Prisma.Decimal(10),
      requestedById: ids.developer,
      state: 'COMPLETED',
      finishedAt: new Date(START.getTime() + 10 * 3_600_000),
      costSpentUsd: new Prisma.Decimal(0),
      costCarriedUsd: new Prisma.Decimal(0),
      ...over,
    },
    select: { id: true },
  });

  const user = async (tag: string): Promise<string> => {
    const row = await db.user.create({
      data: { email: `${tag}-${randomUUID()}@digest.test`, name: tag, passwordHash: 'x' },
    });
    await grantBaseline(db, { type: 'USER', id: row.id });
    return row.id;
  };

  const userWithProjectRole = async (tag: string, roleKey: string, fixture: Fixture): Promise<string> => {
    const userId = await user(tag);
    await grantRole(db, { type: 'USER', id: userId }, roleKey, fixture.projectId);
    return userId;
  };

  const project = async (slug: string, deletedAt: Date | null = null): Promise<Fixture> => {
    const row = await db.project.create({
      data: { name: slug, slug, key: slug.toUpperCase(), deletedAt },
    });
    const repo = await db.fleetRepo.create({
      data: {
        projectId: row.id,
        provider: 'github',
        owner: 'acme',
        name: slug,
        defaultBranch: 'main',
        createdById: ids.developer,
      },
      select: { id: true },
    });
    return { projectId: row.id, repoId: repo.id };
  };

  const mission = (fixture: Fixture, name: string, spentUsd: string, costCapUsd: string) =>
    db.fleetMission.create({
      data: {
        projectId: fixture.projectId,
        repoId: fixture.repoId,
        name,
        branch: `mission/${name}`,
        planPath: `docs/${name}.md`,
        model: 'claude',
        costCapUsd: new Prisma.Decimal(costCapUsd),
        spentUsd: new Prisma.Decimal(spentUsd),
        state: 'RUNNING',
        createdByType: 'USER',
        createdById: ids.developer,
      },
      select: { id: true },
    });

  /** A phase row and the job that builds it, finished at `finishedAt`. */
  const phaseJob = async (fixture: Fixture, missionId: string, number: number, finishedAt: Date): Promise<void> => {
    const phase = await db.fleetMissionPhase.create({
      data: { missionId, number, attempt: 1 },
      select: { id: true },
    });
    await job(fixture, {
      command: 'PHASE',
      missionId,
      missionPhaseId: phase.id,
      finishedAt,
    });
  };

  interface FindingSeed {
    checkId: string;
    severity: 'error' | 'warning';
    projectId: string | null;
    subjectName: string;
    openedAt: Date;
    closedAt?: Date | null;
    /** US-009: what the finding's evidence says beyond its name — the release, or the environment. */
    evidence?: Partial<AttentionItem>;
  }

  const finding = (seed: FindingSeed) => {
    const evidence: Partial<AttentionItem> = {
      key: `finding-${randomUUID()}`,
      kind: seed.checkId as AttentionItem['kind'],
      severity: seed.severity,
      subjectName: seed.subjectName,
      ...seed.evidence,
    };
    return db.operatorFinding.create({
      data: {
        checkId: seed.checkId,
        key: evidence.key as string,
        severity: seed.severity,
        projectId: seed.projectId,
        evidence: evidence as Prisma.InputJsonValue,
        openedAt: seed.openedAt,
        lastSeenAt: seed.openedAt,
        closedAt: seed.closedAt ?? null,
        closeReason: seed.closedAt ? 'cleared' : null,
      },
    });
  };

  /** The digest of a user over the period every case below counts. */
  const digestOf = (userId: string): Promise<string> =>
    builder.build({ userId, ...DIGEST_LINK }, { start: START, end: END });

  /** The section of a digest that starts with `title`, up to the next blank line. */
  const section = (text: string, title: string): string =>
    text.split('\n\n').find((block) => block === title || block.startsWith(`${title}\n`)) ?? '';

  beforeAll(async () => {
    process.env['TELEGRAM_BOT_TOKEN'] = BOT_TOKEN;
    process.env['WEB_PUBLIC_URL'] = WEB_URL;
    // No scheduled tick while the test drives its own: the timer would claim the same rows.
    process.env['FLEET_SWEEP_ENABLED'] = 'false';
    await resetDb();
    nest = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = AppFactory.useApp(nest.createNestApplication(new FastifyAdapter()));
    await app.init();
    db = fixtureDb(app);
    builder = app.get(TelegramDigestBuilder);
    dispatcher = app.get(TelegramDispatcher);
    client = app.get(TelegramClient);

    ids.developer = await user('developer');
    ids.jobsy = await user('jobsy');
    ids.operator = await user('operator');
    ids.digester = await user('digester');
    ids.quietDev = await user('quiet');
    ids.bulkDev = await user('bulk');
    ids.reminderOwner = await user('reminders');
    ids.reminderOther = await user('reminders-other');

    // AC-1, AC-2: one due reminder for two users, and for the owner two reminders that are not due: one
    // done already and one whose date has not come.
    await db.reminder.create({
      data: {
        userId: ids.reminderOwner,
        text: 'Renew the passport',
        date: '2027-03-01',
        time: '09:00',
        timezone: 'UTC',
        repeat: 'none',
        nextAt: null,
        dueAt: new Date('2027-03-01T09:00:00Z'),
      },
    });
    await db.reminder.create({
      data: {
        userId: ids.reminderOther,
        text: 'Another user reminder',
        date: '2027-03-01',
        time: '10:00',
        timezone: 'UTC',
        repeat: 'none',
        nextAt: null,
        dueAt: new Date('2027-03-01T10:00:00Z'),
      },
    });
    await db.reminder.create({
      data: {
        userId: ids.reminderOwner,
        text: 'Already acknowledged',
        date: '2027-02-01',
        time: '09:00',
        timezone: 'UTC',
        repeat: 'none',
        nextAt: null,
        dueAt: new Date('2027-02-01T09:00:00Z'),
        doneAt: new Date('2027-02-01T10:00:00Z'),
      },
    });
    await db.reminder.create({
      data: {
        userId: ids.reminderOwner,
        text: 'Not due yet',
        date: '2027-04-01',
        time: '09:00',
        timezone: 'UTC',
        repeat: 'none',
        nextAt: new Date('2027-04-01T09:00:00Z'),
      },
    });

    await db.role.create({
      data: { key: NARROW_ROLE, name: 'Digest narrow', scope: 'PROJECT', permissions: ['project.read'] },
    });
    await db.role.create({
      data: {
        key: JOBS_ONLY_ROLE,
        name: 'Digest jobs only',
        scope: 'PROJECT',
        permissions: ['project.read', 'fleet.job.read'],
      },
    });

    acme = await project('acme');
    other = await project('other');
    gone = await project('gone', new Date('2027-02-01T00:00:00Z'));
    narrow = await project('narrow');
    quiet = await project('quiet');

    // The developer reaches acme, the deleted project and the narrow one; jobsy reaches acme without
    // fleet.mission.read; the operator holds every key through the global admin role.
    await grantRole(db, { type: 'USER', id: ids.developer }, 'developer', acme.projectId);
    await grantRole(db, { type: 'USER', id: ids.developer }, 'developer', gone.projectId);
    await grantRole(db, { type: 'USER', id: ids.developer }, NARROW_ROLE, narrow.projectId);
    await grantRole(db, { type: 'USER', id: ids.jobsy }, JOBS_ONLY_ROLE, acme.projectId);
    await grantRole(db, { type: 'USER', id: ids.operator }, 'admin', null);
    await grantRole(db, { type: 'USER', id: ids.digester }, 'developer', acme.projectId);
    await grantRole(db, { type: 'USER', id: ids.quietDev }, 'developer', quiet.projectId);

    const inPeriod = new Date(START.getTime() + 10 * 3_600_000);

    // AC-6: a completed job (0.40 spent and 0.10 carried) and a failed one (0.70 spent and 0.05
    // carried): two jobs of 1.25 in all, which is neither job's own spend.
    await job(acme, {
      state: 'COMPLETED',
      finishedAt: inPeriod,
      costSpentUsd: new Prisma.Decimal('0.4000'),
      costCarriedUsd: new Prisma.Decimal('0.1000'),
    });
    await job(acme, {
      state: 'FAILED',
      finishedAt: new Date(inPeriod.getTime() + 3_600_000),
      costSpentUsd: new Prisma.Decimal('0.7000'),
      costCarriedUsd: new Prisma.Decimal('0.0500'),
    });

    // AC-7: a chat turn, a job of a mission and a job that finished exactly at periodEnd are left out.
    await job(acme, { command: 'THREAD', finishedAt: inPeriod, costSpentUsd: new Prisma.Decimal('9.0000') });
    const search = await mission(acme, 'search', '1.2000', '5.0000');
    await phaseJob(acme, search.id, 1, new Date(START.getTime() + 11 * 3_600_000));
    await phaseJob(acme, search.id, 2, new Date(START.getTime() + 12 * 3_600_000));
    await job(acme, { state: 'COMPLETED', finishedAt: END, costSpentUsd: new Prisma.Decimal('8.0000') });

    // ... and the same three kinds of job alone in one project: its jobs line adds up to nothing at all.
    await job(quiet, { command: 'THREAD', finishedAt: inPeriod, costSpentUsd: new Prisma.Decimal('6.0000') });
    await job(quiet, { state: 'COMPLETED', finishedAt: END, costSpentUsd: new Prisma.Decimal('7.0000') });
    const quietMission = await mission(quiet, 'quiet-run', '0.1000', '1.0000');
    await phaseJob(quiet, quietMission.id, 1, inPeriod);

    // AC-8: a job of a deleted project and one of a project where the user has no fleet.job.read.
    await job(gone, { state: 'COMPLETED', finishedAt: inPeriod, costSpentUsd: new Prisma.Decimal('4.0000') });
    await job(narrow, { state: 'COMPLETED', finishedAt: inPeriod, costSpentUsd: new Prisma.Decimal('3.0000') });
    // ... and one of a project the user has no access to at all.
    await job(other, { state: 'COMPLETED', finishedAt: inPeriod, costSpentUsd: new Prisma.Decimal('2.0000') });

    // F1: more missions with a phase job than any read cap, so the "- and <n> more" of a digest that
    // shows five of them has to be an exact total and not the size of a capped read.
    const bulk = await project('bulk');
    await grantRole(db, { type: 'USER', id: ids.bulkDev }, 'developer', bulk.projectId);
    const bulkIds = Array.from({ length: BULK_MISSIONS }, (_, index) => ({
      missionId: `bulk-m-${index + 1}`,
      phaseId: `bulk-p-${index + 1}`,
      name: `bulk-${String(index + 1).padStart(3, '0')}`,
    }));
    await db.fleetMission.createMany({
      data: bulkIds.map((one) => ({
        id: one.missionId,
        projectId: bulk.projectId,
        repoId: bulk.repoId,
        name: one.name,
        branch: `mission/${one.name}`,
        planPath: `docs/${one.name}.md`,
        model: 'claude',
        costCapUsd: new Prisma.Decimal('1.0000'),
        spentUsd: new Prisma.Decimal('0.0000'),
        state: 'COMPLETED',
        createdByType: 'USER',
        createdById: ids.bulkDev,
      })),
    });
    await db.fleetMissionPhase.createMany({
      data: bulkIds.map((one) => ({ id: one.phaseId, missionId: one.missionId, number: 1, attempt: 1 })),
    });
    await db.fleetJob.createMany({
      data: bulkIds.map((one) => ({
        projectId: bulk.projectId,
        repoId: bulk.repoId,
        ref: 'main',
        command: 'PHASE',
        feature: `bulk-${one.name}`,
        profiles: [],
        selectorLabels: [],
        maxCostUsd: new Prisma.Decimal(1),
        requestedById: ids.bulkDev,
        state: 'COMPLETED',
        missionId: one.missionId,
        missionPhaseId: one.phaseId,
        finishedAt: inPeriod,
        costSpentUsd: new Prisma.Decimal(0),
        costCarriedUsd: new Prisma.Decimal(0),
      })),
    });

    // AC-10: two open findings (one of them an error), three opened in the period and two closed in it.
    await finding({
      checkId: 'job_silent', severity: 'error', projectId: acme.projectId, subjectName: 'fleet-42',
      openedAt: new Date(START.getTime() + 3_600_000),
    });
    await finding({
      checkId: 'runner_unhealthy', severity: 'warning', projectId: null, subjectName: 'wk-mac',
      openedAt: new Date(START.getTime() + 2 * 3_600_000),
    });
    await finding({
      checkId: 'secret_store_unavailable', severity: 'warning', projectId: acme.projectId, subjectName: 'vault',
      openedAt: new Date(START.getTime() + 3 * 3_600_000), closedAt: new Date(START.getTime() + 4 * 3_600_000),
    });
    await finding({
      checkId: 'ci_sync_failed', severity: 'error', projectId: acme.projectId, subjectName: 'acme/app',
      openedAt: new Date(START.getTime() - 5 * 86_400_000), closedAt: new Date(START.getTime() + 5 * 3_600_000),
    });
    // A finding of a deleted project is left out of every count.
    await finding({
      checkId: 'job_unplaceable', severity: 'error', projectId: gone.projectId, subjectName: 'fleet-99',
      openedAt: new Date(START.getTime() + 3_600_000),
    });

    // US-009: the two checks the section `Waiting on you` owns — an unreleased repository, an
    // environment that is behind and one whose version was not read — and one of the deleted project,
    // opened before them all, that neither the section nor the Operator counts may show.
    await finding({
      checkId: 'work_unreleased', severity: 'warning', projectId: gone.projectId, subjectName: 'acme/gone-web',
      openedAt: new Date(START.getTime() + 3_600_000),
      evidence: {
        since: new Date(END.getTime() - 9 * 86_400_000).toISOString(),
        release: { tag: 'v1.0.0', commits: 3, url: 'https://github.com/acme/gone-web/compare/v1.0.0...main' },
      },
    });
    await finding({
      checkId: 'release_undeployed', severity: 'warning', projectId: acme.projectId,
      subjectName: 'production of acme/web', openedAt: new Date(START.getTime() + 4 * 3_600_000),
      evidence: {
        since: new Date(START.getTime() - 4 * 86_400_000).toISOString(),
        environment: { state: 'behind', version: '0.6.0', tag: 'v0.7.0' },
      },
    });
    await finding({
      checkId: 'work_unreleased', severity: 'warning', projectId: acme.projectId, subjectName: 'acme/web',
      openedAt: new Date(START.getTime() + 5 * 3_600_000),
      evidence: {
        since: new Date(END.getTime() - 9 * 86_400_000).toISOString(),
        release: { tag: 'v0.7.0', commits: 14, url: 'https://github.com/acme/web/compare/v0.7.0...main' },
      },
    });
    await finding({
      checkId: 'release_undeployed', severity: 'warning', projectId: acme.projectId,
      subjectName: 'staging of acme/web', openedAt: new Date(START.getTime() + 6 * 3_600_000),
      evidence: {
        since: new Date(START.getTime() - 2 * 86_400_000).toISOString(),
        environment: { state: 'unread', version: null, tag: 'v0.7.0' },
      },
    });

    // AC-1: a link whose digest time has passed, checked out at the period end.
    await db.telegramLink.create({
      data: {
        userId: ids.digester,
        chatId: CHAT_ID,
        chatName: '@ann',
        digestEnabled: true,
        digestTime: '08:00',
        timezone: 'Asia/Singapore',
        digestNextAt: new Date(END.getTime() - 3_600_000),
        digestLastAt: START,
        linkedAt: new Date('2027-01-01T00:00:00Z'),
      },
    });
  });

  afterAll(async () => {
    await app?.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('AC-1/AC-2: actionCounts includes only finished counted outcomes in the period for live projects', async () => {
    const repository = app.get(PrismaTelegramDigestRepository);
    const record = async (
      kind: string,
      outcome: string,
      finishedAt: Date | null,
      projectId: string | null,
      key: string,
    ) => db.operatorAction.create({
      data: {
        kind,
        key,
        subjectId: key,
        subjectName: key,
        projectId,
        evidence: {},
        outcome,
        startedAt: START,
        finishedAt,
      },
    });
    const inPeriod = new Date(START.getTime() + 1_000);
    await record('stop_job', 'stopped', inPeriod, acme.projectId, `action-${randomUUID()}`);
    await record('stop_job', 'stopped', inPeriod, acme.projectId, `action-${randomUUID()}`);
    await record('stop_leftovers', 'cleaned', inPeriod, acme.projectId, `action-${randomUUID()}`);
    await record('stop_leftovers', 'not_cleaned', inPeriod, acme.projectId, `action-${randomUUID()}`);
    await record('restart_runner', 'restarted', inPeriod, null, `action-${randomUUID()}`);
    await record('stop_job', 'not_stopped', inPeriod, acme.projectId, `action-${randomUUID()}`);
    await record('restart_runner', 'not_restarted', inPeriod, null, `action-${randomUUID()}`);
    await record('stop_job', 'ended', inPeriod, acme.projectId, `action-${randomUUID()}`);
    await record('stop_job', 'pending', null, acme.projectId, `action-${randomUUID()}`);
    await record('stop_job', 'stopped', new Date(START.getTime() - 1), acme.projectId, `action-${randomUUID()}`);
    await record('stop_job', 'stopped', inPeriod, gone.projectId, `action-${randomUUID()}`);
    await record('rerun_ci', 'passed', inPeriod, acme.projectId, `action-${randomUUID()}`);
    await record('rerun_ci', 'failed_again', inPeriod, acme.projectId, `action-${randomUUID()}`);
    await record('rerun_ci', 'not_rerun', inPeriod, acme.projectId, `action-${randomUUID()}`);
    await record('rerun_ci', 'superseded', inPeriod, acme.projectId, `action-${randomUUID()}`);

    await expect(repository.actionCounts(START, END)).resolves.toEqual({ stopped: 2, restarted: 1, ciPassed: 1, cleaned: 1, failed: 5 });
  });

  it('US-016 AC-6: ended actions are excluded from every action count', async () => {
    const repository = app.get(PrismaTelegramDigestRepository);
    const periodStart = new Date('2027-04-01T00:00:00Z');
    const periodEnd = new Date('2027-04-02T00:00:00Z');
    await db.operatorAction.create({
      data: {
        kind: 'stop_leftovers',
        key: `ended-${randomUUID()}`,
        subjectId: 'ended-only',
        subjectName: 'ended-only',
        projectId: acme.projectId,
        evidence: {},
        outcome: 'ended',
        startedAt: periodStart,
        finishedAt: new Date(periodStart.getTime() + 1_000),
      },
    });

    await expect(repository.actionCounts(periodStart, periodEnd)).resolves.toEqual({
      stopped: 0, restarted: 0, ciPassed: 0, cleaned: 0, failed: 0,
    });
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('AC-1: one tick for a link whose digestNextAt has passed sends one message that starts with "koda digest, "', async () => {
    const send = vi.spyOn(client, 'sendMessage').mockResolvedValue(undefined);

    await withTestActor({ type: 'SYSTEM', id: 'telegram' }, () => dispatcher.tick(END));

    expect(send).toHaveBeenCalledTimes(1);
    const [chatId, text] = send.mock.calls[0];
    expect(chatId).toBe(CHAT_ID);
    expect(text.startsWith('koda digest, ')).toBe(true);
    expect(text.split('\n')[0]).toBe('koda digest, 2027-03-02');
    expect(text.endsWith(`\n${WEB_URL}/`)).toBe(true);
    const row = await db.telegramDelivery.findFirstOrThrow({
      where: { userId: ids.digester, kind: 'DIGEST' },
      orderBy: { dueAt: 'desc' },
    });
    expect(row).toMatchObject({ status: 'SENT', periodStart: START, periodEnd: END });
  });

  it('AC-6: the jobs line counts the completed and the failed job with costSpentUsd plus costCarriedUsd', async () => {
    const text = await digestOf(ids.developer);

    expect(text).toContain('- Jobs: 2, 1 completed, 1 failed, $1.25');
  });

  it('AC-7: the jobs line leaves out a THREAD job, a job of a mission and a job finished at periodEnd', async () => {
    // The quiet project holds one chat turn, one job of a mission and one job finished at periodEnd, and
    // nothing else: the jobs line of its digest has no jobs to count.
    const text = await digestOf(ids.quietDev);

    expect(text).not.toContain('- Jobs:');
    // The phase job of that mission is still a phase of its mission's line.
    expect(text).toContain('- Mission quiet-run (quiet): 1 phase, $0.10 of $1.00');
  });

  it('AC-8: the jobs line leaves out a job of a deleted project, of a project without fleet.job.read and of an unreachable one', async () => {
    const developer = await digestOf(ids.developer);
    const jobsy = await digestOf(ids.jobsy);

    expect(developer).toContain('- Jobs: 2, 1 completed, 1 failed, $1.25');
    expect(jobsy).toContain('- Jobs: 2, 1 completed, 1 failed, $1.25');

    // The same period for the operator, who reads every project: the deleted project's job is still out,
    // and every live project's job is in.
    const operator = await digestOf(ids.operator);
    expect(operator).toContain('- Jobs: 4, 3 completed, 1 failed, $6.25');
  });

  it('AC-9: a mission with two phase jobs has a line with 2 phases, spentUsd of costCapUsd, and none without fleet.mission.read', async () => {
    const developer = await digestOf(ids.developer);
    const jobsy = await digestOf(ids.jobsy);

    expect(developer).toContain('- Mission search (acme): 2 phases, $1.20 of $5.00');
    // jobsy holds fleet.job.read in acme but not fleet.mission.read: no missions line at all.
    expect(jobsy).not.toContain('2 phases');
    expect(jobsy).not.toContain('Mission search');
  });

  it('F1 (AC-9): more missions than a digest shows answer the exact "- and <n> more"', async () => {
    const text = await digestOf(ids.bulkDev);

    const missions = text.split('\n').filter((line) => line.startsWith('- Mission bulk-'));
    expect(missions).toHaveLength(LIST_LIMIT);
    // 205 missions with a phase job in the period, five of them listed.
    expect(text).toContain(`- and ${BULK_MISSIONS - LIST_LIMIT} more`);
  });

  it('AC-10: the Operator section counts the open findings, the errors among them, and the opened and closed ones', async () => {
    const text = await digestOf(ids.operator);

    expect(text).toContain('- Open findings: 2, 1 error. Opened: 3, closed: 2');
    // Errors first, then the oldest: the open findings themselves are one line each.
    expect(text).toContain('- Silent jobs: fleet-42');
    expect(text).toContain('- Runner health: wk-mac');
    expect(text.indexOf('- Silent jobs: fleet-42')).toBeLessThan(text.indexOf('- Runner health: wk-mac'));
  });

  it('US-009: a user without fleet.operator.read gets no Operator section of a digest built from the database', async () => {
    const text = await digestOf(ids.developer);

    expect(text).not.toContain('Operator');
    expect(text).not.toContain('Open findings');
  });

  it('US-009 AC-9: a digest built from the database words the open findings of the two checks, the oldest first, without a deleted project', async () => {
    const repository = app.get(PrismaTelegramDigestRepository);

    // The read the section is built from: three open findings of live projects, the oldest first, and
    // no finding of the one deleted project, whose own was opened before any of them.
    await expect(repository.waitingFindings(LIST_LIMIT)).resolves.toEqual({
      total: 3,
      findings: [
        {
          checkId: 'release_undeployed',
          subjectName: 'production of acme/web',
          since: '2027-02-25T00:00:00.000Z',
          environment: { state: 'behind', version: '0.6.0', tag: 'v0.7.0' },
        },
        {
          checkId: 'work_unreleased',
          subjectName: 'acme/web',
          since: '2027-02-21T00:00:00.000Z',
          release: { tag: 'v0.7.0', commits: 14 },
        },
        {
          checkId: 'release_undeployed',
          subjectName: 'staging of acme/web',
          since: '2027-02-27T00:00:00.000Z',
          environment: { state: 'unread', version: null, tag: 'v0.7.0' },
        },
      ],
    });

    const text = await digestOf(ids.operator);

    expect(section(text, 'Waiting on you').split('\n')).toEqual([
      'Waiting on you',
      '- Not deployed: production of acme/web runs 0.6.0, latest is v0.7.0',
      '- Unreleased: acme/web, 14 commits since v0.7.0, waiting 9 days',
      '- No version: staging of acme/web could not be read',
    ]);
    expect(text).not.toContain('gone-web');
  });

  it('US-009 AC-10: findingCounts counts no finding of the two checks', async () => {
    const repository = app.get(PrismaTelegramDigestRepository);
    // The rows are there — three of a live project and one of the deleted one: the counts below are
    // what they are because the two checks are left out, not because nothing was stored.
    const stored = await db.operatorFinding.count({
      where: { closedAt: null, checkId: { in: ['work_unreleased', 'release_undeployed'] } },
    });
    expect(stored).toBe(4);

    await expect(repository.findingCounts(START, END)).resolves.toEqual({
      open: 2,
      errors: 1,
      opened: 3,
      closed: 2,
    });
  });

  it('US-009 AC-11: openFindings answers no finding of the two checks', async () => {
    const repository = app.get(PrismaTelegramDigestRepository);
    const stored = await db.operatorFinding.count({
      where: { closedAt: null, checkId: { in: ['work_unreleased', 'release_undeployed'] } },
    });
    expect(stored).toBe(4);

    const findings = await repository.openFindings(10);

    expect(findings.map((one) => one.checkId)).toEqual(['job_silent', 'runner_unhealthy']);
  });

  it('AC-1: a digest for a user with one due reminder has the section Reminders due with the line - <text>', async () => {
    const text = await digestOf(ids.reminderOwner);

    expect(text).toContain('Reminders due\n- Renew the passport');
    // The reminders that are done, or not due yet, are left out of the section.
    expect(text).not.toContain('Already acknowledged');
    expect(text).not.toContain('Not due yet');
  });

  it('AC-2: that digest holds no due reminder of another user', async () => {
    const owner = await digestOf(ids.reminderOwner);
    const other = await digestOf(ids.reminderOther);

    expect(owner).not.toContain('Another user reminder');
    // ... and the other user's reminder is due and does show in that user's own digest.
    expect(other).toContain('Reminders due\n- Another user reminder');
  });
});
