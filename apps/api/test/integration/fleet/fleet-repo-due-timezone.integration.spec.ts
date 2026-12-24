import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { PrismaService } from '@nathapp/nestjs-prisma';
import type { NathApplication } from '@nathapp/nestjs-app';
import { canRunDbTests } from '../../helpers/test-environment';
import { PrismaFleetRepoRepository } from '../../../src/fleet/repos/prisma-fleet-repo.repository';
import type { FleetReviewSettingValue } from '../../../src/fleet/reviews/review-timing';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp } from '../../helpers/http-app';
import { asTestActor, fixtureDb, withTestActor } from '../../helpers/action-context';
import type { PrismaClient } from '../../../src/generated/prisma/client';

const NOW = new Date('2026-01-01T12:00:00.000Z');
const SETTING: FleetReviewSettingValue = { trigger: 'interval', intervalMinutes: 5 };
const minutesBefore = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

const describeIntegration = canRunDbTests() ? describe : describe.skip;
describeIntegration('FleetRepo due rule under a non-UTC session timezone (PG)', () => {
  let app: NathApplication;
  let prisma: PrismaClient;
  let repos: PrismaFleetRepoRepository;
  let txManager: ITransactionManager;
  let sessionPrisma: PrismaService<PrismaClient>;
  let seq = 0;

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    prisma = fixtureDb(app);
    repos = asTestActor(app.get(PrismaFleetRepoRepository), { type: 'SYSTEM', id: 'seed' });
    txManager = app.get<ITransactionManager>(TRANSACTION_MANAGER);
    sessionPrisma = app.get<PrismaService<PrismaClient>>(PrismaService);
  }, 30_000);
  afterAll(async () => { await app?.close(); });

  /** An interval-trigger repo with 60 minutes, last polled `polledMinutesAgo` before NOW. */
  const seedRepo = async (polledMinutesAgo: number): Promise<string> => {
    await prisma.fleetRepo.updateMany({ data: { autoReview: false } });
    const id = ++seq;
    const project = await prisma.project.create({ data: { name: `tz ${id}`, slug: `tz-${id}`, key: `TZ${id}` } });
    const repo = await repos.create({
      projectId: project.id, provider: 'github', owner: 'acme', name: `tz-${id}`, defaultBranch: 'main',
      githubInstallationId: 77n, createdById: 'actor',
    });
    await prisma.fleetRepo.update({ where: { id: repo.id }, data: {
      autoReview: true, autoReviewTrigger: 'interval', autoReviewIntervalMinutes: 60,
      autoReviewLastPolledAt: minutesBefore(polledMinutesAgo),
    } });
    return repo.id;
  };

  /** The due page read on the very connection of a transaction whose session timezone is `zone`. */
  const dueIdsIn = (zone: string): Promise<string[]> =>
    txManager.run(async () => {
      await withTestActor({ type: 'SYSTEM', id: 'seed' }, () =>
        sessionPrisma.client.$executeRawUnsafe(`SET LOCAL TIME ZONE '${zone}'`));
      return (await repos.findDueAutoReviewPage(NOW, SETTING, 10)).map((r) => r.id);
    });

  it('AC-7: Asia/Hong_Kong session returns a repo last polled 61 minutes ago', async () => {
    const id = await seedRepo(61);
    expect(await dueIdsIn('Asia/Hong_Kong')).toContain(id);
  });

  it('AC-8: Asia/Hong_Kong session does not return a repo last polled 2 minutes ago', async () => {
    const id = await seedRepo(2);
    expect(await dueIdsIn('Asia/Hong_Kong')).not.toContain(id);
  });

  it('AC-9: America/Los_Angeles session returns a repo last polled 61 minutes ago', async () => {
    const id = await seedRepo(61);
    expect(await dueIdsIn('America/Los_Angeles')).toContain(id);
  });
});
