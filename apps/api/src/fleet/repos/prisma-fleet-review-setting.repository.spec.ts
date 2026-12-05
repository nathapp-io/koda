/**
 * The singleton review-setting row, against a faked Prisma client so this runs without a database.
 *
 * Two properties matter here. A read answers the stored row or null and never inserts, so a `GET`
 * needs no seed. A write is a *merge serialized on the row*: it makes the row exist, locks it, merges
 * the patch over the value it locked, and writes the whole row — so two partial updates that name
 * different fields both land instead of the later one winning with a value it read before the other
 * committed (review finding F1). The lock only means anything inside the caller's transaction, so an
 * update outside one is refused rather than silently un-serialized.
 */
import type { PrismaService } from '@nathapp/nestjs-prisma';
import type { ITransactionManager } from '@nathapp/nestjs-data';
import type { PrismaClient } from '../../generated/prisma/client';
import { DEFAULT_FLEET_REVIEW_SETTING, FLEET_REVIEW_SETTING_ID } from './domain/fleet-review-setting.domain';
import { PrismaFleetReviewSettingRepository } from './prisma-fleet-review-setting.repository';

/** A rendered `Prisma.Sql`: the SQL fragments and the parameters that sit between them. */
interface SqlLike {
  strings: readonly string[];
  values: readonly unknown[];
}

const SELECT = { trigger: true, intervalMinutes: true } as const;

interface UpdateArgs {
  where: { id: string };
  data: { trigger: string; intervalMinutes: number };
  select: typeof SELECT;
}

/**
 * The faked client. `locked` is what the row holds when the `SELECT … FOR UPDATE` runs, and `update`
 * answers the row as Postgres would after writing it — so the merge the repository computes is what
 * the test observes.
 */
function build(
  options: { stored?: { trigger: string; intervalMinutes: number } | null; locked?: { trigger: string; intervalMinutes: number }; inTransaction?: boolean } = {},
) {
  const findUnique = vi.fn(async () => options.stored ?? null);
  const createMany = vi.fn(async (_args: unknown) => ({ count: 1 }));
  const queryRaw = vi.fn(async (_query: SqlLike) => [options.locked ?? DEFAULT_FLEET_REVIEW_SETTING]);
  const update = vi.fn(async (args: UpdateArgs) => args.data);
  const txManager = { isInTransaction: vi.fn(() => options.inTransaction ?? true) };

  const repo = new PrismaFleetReviewSettingRepository(
    { client: { fleetReviewSetting: { findUnique, createMany, update }, $queryRaw: queryRaw } } as unknown as PrismaService<PrismaClient>,
    txManager as unknown as ITransactionManager,
  );
  return { repo, findUnique, createMany, queryRaw, update, txManager };
}

describe('PrismaFleetReviewSettingRepository', () => {
  it('AC-1: a read of the missing singleton answers null and inserts nothing', async () => {
    const { repo, findUnique, createMany, update } = build({ stored: null });

    await expect(repo.find()).resolves.toBeNull();

    expect(findUnique).toHaveBeenCalledExactlyOnceWith({ where: { id: FLEET_REVIEW_SETTING_ID }, select: SELECT });
    // A read must never seed the row: a GET that wrote would need a migration seed or make the
    // first read a write.
    expect(createMany).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('answers the stored row as the setting value', async () => {
    const { repo } = build({ stored: { trigger: 'instant', intervalMinutes: 30 } });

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
    const { repo } = build({ stored: row });

    await expect(repo.find()).resolves.toMatchObject({ trigger: expected });
  });

  it.each([0, 1441, 5.5, -1])('reads the stored %s minutes as the default 5', async (intervalMinutes) => {
    const { repo } = build({ stored: { trigger: 'interval', intervalMinutes } });

    await expect(repo.find()).resolves.toEqual({ trigger: 'interval', intervalMinutes: 5 });
  });

  /** F1: the missing row is created from the default so it can be locked — never from the patch. */
  it('F1: an update makes the singleton exist from the default before it locks it', async () => {
    const { repo, createMany } = build({ stored: null, locked: DEFAULT_FLEET_REVIEW_SETTING });

    await repo.update({ trigger: 'instant' });

    // One statement, and it cannot fail on a row a concurrent write just created: the row has to
    // exist before it can be locked.
    expect(createMany).toHaveBeenCalledExactlyOnceWith({
      data: [{ id: FLEET_REVIEW_SETTING_ID, ...DEFAULT_FLEET_REVIEW_SETTING }],
      skipDuplicates: true,
    });
  });

  /** F1: the untouched column comes from the locked row, not from anything the caller read earlier. */
  it('F1: merges the patch over the value it locked and writes the whole row', async () => {
    const { repo, queryRaw, update } = build({
      stored: { trigger: 'interval', intervalMinutes: 5 }, locked: { trigger: 'instant', intervalMinutes: 15 },
    });

    await expect(repo.update({ intervalMinutes: 45 })).resolves.toEqual({ trigger: 'instant', intervalMinutes: 45 });

    const sql = sqlText(queryRaw.mock.calls[0][0] as SqlLike);
    expect(sql).toContain('FOR UPDATE');
    expect(sql).toContain('"FleetReviewSetting"');
    expect((queryRaw.mock.calls[0][0] as SqlLike).values).toEqual([FLEET_REVIEW_SETTING_ID]);
    // The trigger the patch does not name is the one the lock handed back, and the whole row is
    // written inside that lock.
    expect(update).toHaveBeenCalledExactlyOnceWith({
      where: { id: FLEET_REVIEW_SETTING_ID },
      data: { trigger: 'instant', intervalMinutes: 45 },
      select: SELECT,
    });
  });

  it('F1: a patch that names the trigger keeps the locked minutes', async () => {
    const { repo, update } = build({ locked: { trigger: 'interval', intervalMinutes: 30 } });

    await repo.update({ trigger: 'instant' });

    expect(update.mock.calls[0][0].data).toEqual({ trigger: 'instant', intervalMinutes: 30 });
  });

  it('F1: a patch that names nothing keeps both locked values', async () => {
    const { repo, update } = build({ locked: { trigger: 'instant', intervalMinutes: 30 } });

    await repo.update({});

    expect(update.mock.calls[0][0].data).toEqual({ trigger: 'instant', intervalMinutes: 30 });
  });

  /**
   * F1: the lock has to live until the commit, so an update with no transaction around it cannot be
   * serialized — it is refused here rather than silently keeping the window this finding closed.
   */
  it('F1: refuses an update outside a transaction, before touching the table', async () => {
    const { repo, createMany, queryRaw, update } = build({ inTransaction: false });

    await expect(repo.update({ trigger: 'instant' })).rejects.toThrow(/inside a transaction/);
    expect(createMany).not.toHaveBeenCalled();
    expect(queryRaw).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
});

/** The rendered SQL with every parameter replaced by a placeholder. */
const sqlText = (query: SqlLike): string => query.strings.join('?');
