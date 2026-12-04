/**
 * The singleton review-setting row, against a faked Prisma client so this runs without a database:
 * a missing row reads as null (and never inserts, so a `GET` needs no seeding), a stored row whose
 * columns are not what the enum/range allows reads as the default, and the write is one upsert.
 */
import type { PrismaService } from '@nathapp/nestjs-prisma';
import type { PrismaClient } from '../../generated/prisma/client';
import { FLEET_REVIEW_SETTING_ID } from './domain/fleet-review-setting.domain';
import { PrismaFleetReviewSettingRepository } from './prisma-fleet-review-setting.repository';

interface UpsertArgs {
  where: { id: string };
  create: { id: string; trigger: string; intervalMinutes: number };
  update: { trigger: string; intervalMinutes: number };
}

function build(row: { trigger: string; intervalMinutes: number } | null = null) {
  const findUnique = vi.fn(async () => row);
  const upsert = vi.fn(async (args: UpsertArgs) => args.create);
  const create = vi.fn();
  const repo = new PrismaFleetReviewSettingRepository({
    client: { fleetReviewSetting: { findUnique, upsert, create } },
  } as unknown as PrismaService<PrismaClient>);
  return { repo, findUnique, upsert, create };
}

describe('PrismaFleetReviewSettingRepository', () => {
  it('AC-1: a read of the missing singleton answers null and inserts nothing', async () => {
    const { repo, findUnique, upsert, create } = build(null);

    await expect(repo.find()).resolves.toBeNull();

    expect(findUnique).toHaveBeenCalledExactlyOnceWith({
      where: { id: FLEET_REVIEW_SETTING_ID }, select: { trigger: true, intervalMinutes: true },
    });
    // A read must never seed the row: a GET that wrote would need a migration seed or make the
    // first read a write.
    expect(upsert).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('answers the stored row as the setting value', async () => {
    const { repo } = build({ trigger: 'instant', intervalMinutes: 30 });

    await expect(repo.find()).resolves.toEqual({ trigger: 'instant', intervalMinutes: 30 });
  });

  /**
   * The row is the only source of the value, and koda does not trust a column any writer could have
   * left in another shape: an unknown trigger is the default trigger, and minutes outside 1..1440
   * (or not whole) are the default minutes.
   */
  it.each([
    [{ trigger: 'sometimes', intervalMinutes: 30 }, 'interval'],
    [{ trigger: '', intervalMinutes: 30 }, 'interval'],
  ])('reads the trigger %o as interval', async (row, expected) => {
    const { repo } = build(row);

    await expect(repo.find()).resolves.toMatchObject({ trigger: expected });
  });

  it.each([0, 1441, 5.5, -1])('reads the stored %s minutes as the default 5', async (intervalMinutes) => {
    const { repo } = build({ trigger: 'interval', intervalMinutes });

    await expect(repo.find()).resolves.toEqual({ trigger: 'interval', intervalMinutes: 5 });
  });

  it('writes the singleton with one upsert, creating it on the first write', async () => {
    const { repo, upsert } = build(null);

    await expect(repo.write({ trigger: 'instant', intervalMinutes: 45 }))
      .resolves.toEqual({ trigger: 'instant', intervalMinutes: 45 });

    // An upsert, not an update-or-create: two admins saving at once both find no row and both
    // insert, and the loser would surface a primary-key violation for a write that is not in
    // conflict with anything the caller can see.
    expect(upsert).toHaveBeenCalledExactlyOnceWith({
      where: { id: FLEET_REVIEW_SETTING_ID },
      create: { id: FLEET_REVIEW_SETTING_ID, trigger: 'instant', intervalMinutes: 45 },
      update: { trigger: 'instant', intervalMinutes: 45 },
      select: { trigger: true, intervalMinutes: true },
    });
  });
});
