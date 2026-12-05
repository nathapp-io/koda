import { canRunDbTests } from '../../helpers/test-environment';
/**
 * US-002 review finding F1 — the instance review timing is a *merge serialized on the row*.
 *
 * Two partial updates that name different fields must both land. The bug this covers: each update
 * read the stored row, merged its body into the whole value and wrote the whole value back, so an
 * update that read before the other committed overwrote the other's field. The adapter now makes the
 * row exist, locks it, merges over the value it locked and writes inside the caller's transaction.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/fleet-review-setting-repository.integration.spec.ts
 */
import type { NathApplication } from '@nathapp/nestjs-app';
import { PrismaFleetReviewSettingRepository } from '../../../src/fleet/repos/prisma-fleet-review-setting.repository';
import { FleetReviewSettingsService } from '../../../src/fleet/repos/fleet-review-settings.service';
import { fixtureDb, expectGuardActive, withTestActor } from '../../helpers/action-context';
import { bootHttpApp } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

describeIntegration('PrismaFleetReviewSettingRepository (PG)', () => {
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  let repo: PrismaFleetReviewSettingRepository;
  let service: FleetReviewSettingsService;
  let adminId: string;

  // The route runs the write as the requester, which is what the audit entry is attributed to.
  const actor = () => ({ type: 'USER' as const, id: adminId });
  const update = (patch: { trigger?: 'interval' | 'instant'; intervalMinutes?: number }) =>
    withTestActor(actor(), () => service.update({ id: adminId } as never, patch));

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    repo = app.get(PrismaFleetReviewSettingRepository);
    service = app.get(FleetReviewSettingsService);
    adminId = (await db.user.create({ data: { email: 'review-timing@koda.test', passwordHash: 'x' } })).id;
  }, 90_000);

  afterAll(async () => { await app?.close(); });

  beforeEach(async () => {
    // Every case starts from "nothing was ever written", so a first write is exercised too.
    await db.fleetReviewSetting.deleteMany();
  });

  const stored = () => db.fleetReviewSetting.findUnique({ where: { id: 'default' } });

  it('writes through the guarded client, so no write escapes the action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  /** F1: a write names only the field it changes; the other column keeps what the row holds. */
  it('F1: two sequential partial updates keep both fields', async () => {
    await update({ trigger: 'instant' });
    await update({ intervalMinutes: 45 });

    expect(await stored()).toMatchObject({ trigger: 'instant', intervalMinutes: 45 });
  });

  /** F1: the lock serializes the two transactions, so neither merge sees a value the other replaced. */
  it('F1: two concurrent partial updates keep both fields', async () => {
    await update({ intervalMinutes: 5 });

    await Promise.all([
      update({ trigger: 'instant' }),
      update({ intervalMinutes: 45 }),
    ]);

    expect(await stored()).toMatchObject({ trigger: 'instant', intervalMinutes: 45 });
  });

  /** F1: from no row at all, the two first writes still create one row and keep both fields. */
  it('F1: two concurrent first writes create one row and keep both fields', async () => {
    await Promise.all([
      update({ trigger: 'instant' }),
      update({ intervalMinutes: 30 }),
    ]);

    expect(await db.fleetReviewSetting.count()).toBe(1);
    expect(await stored()).toMatchObject({ trigger: 'instant', intervalMinutes: 30 });
  });

  /** F1: the row lock only lives to the commit, so an update with no transaction around it is refused. */
  it('F1: refuses an update outside a transaction', async () => {
    await expect(withTestActor(actor(), () => repo.update({ trigger: 'instant' })))
      .rejects.toThrow(/inside a transaction/);
    expect(await stored()).toBeNull();
  });

  /** A read still never inserts: the default is the service's answer, not a row a GET creates. */
  it('AC-1: reading the missing row answers null and creates nothing', async () => {
    await expect(repo.find()).resolves.toBeNull();
    expect(await stored()).toBeNull();
  });
});
