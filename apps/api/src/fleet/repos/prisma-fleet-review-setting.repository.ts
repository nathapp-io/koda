import { Inject, Injectable } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { Prisma, PrismaClient } from '../../generated/prisma/client';
import type { FleetReviewSettingValue } from '../reviews/review-timing';
import {
  DEFAULT_FLEET_REVIEW_SETTING,
  FLEET_REVIEW_SETTING_ID,
  IFleetReviewSettingRepository,
  REVIEW_INTERVAL_MAX_MINUTES,
  REVIEW_INTERVAL_MIN_MINUTES,
  type FleetReviewSettingPatch,
} from './domain/fleet-review-setting.domain';

/** The two columns the setting row carries. */
const SETTING_SELECT = { trigger: true, intervalMinutes: true } as const;

/** The table an update locks. Named here because Prisma has no typed select-for-update. */
const SETTING_TABLE = 'FleetReviewSetting';

/**
 * US-002: the only reader and writer of `FleetReviewSetting` — the instance-wide review timing.
 *
 * A missing row is not an error and not something a read repairs: it answers null, and the service
 * applies {@link DEFAULT_FLEET_REVIEW_SETTING}. A read therefore never inserts.
 *
 * An update is a *merge serialized on the row* (review finding F1). Reading the row, merging in
 * memory and writing the whole value leaves a window: an update that read before another commit
 * replaces the other's field with what it read. So the write makes the row exist, locks it, merges
 * over the value the lock handed back, and writes the row — all inside the caller's transaction, so
 * the lock lives until the commit and the second writer merges over the first writer's value. The
 * row is created from the default first because a row that does not exist cannot be locked.
 *
 * A stored value is narrowed on the way out. koda does not trust a column any writer could have left
 * in another shape, and the setting decides when auto-review runs: an unknown trigger is the default
 * trigger, and minutes outside 1..1440 are the default minutes.
 */
@Injectable()
export class PrismaFleetReviewSettingRepository implements IFleetReviewSettingRepository {
  constructor(
    private readonly prisma: PrismaService<PrismaClient>,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
  ) {}

  private get db() {
    return this.prisma.client;
  }

  async find(): Promise<FleetReviewSettingValue | null> {
    const row = await this.db.fleetReviewSetting.findUnique({
      where: { id: FLEET_REVIEW_SETTING_ID },
      select: SETTING_SELECT,
    });
    return row === null ? null : toSetting(row);
  }

  async update(patch: FleetReviewSettingPatch): Promise<FleetReviewSettingValue> {
    // The lock has to live until the commit, so an update outside a transaction would serialize
    // nothing: the lost update this contract prevents is exactly what it would reintroduce.
    if (!this.txManager.isInTransaction()) {
      throw new Error(`${SETTING_TABLE} must be updated inside a transaction: the row lock has to live until the commit`);
    }

    // One statement, and it cannot fail on a row a concurrent write just created: the row has to
    // exist before it can be locked. It names only the defaults — never the patch — so a concurrent
    // first write cannot carry one caller's value into the other's row.
    await this.db.fleetReviewSetting.createMany({
      data: [{ id: FLEET_REVIEW_SETTING_ID, ...DEFAULT_FLEET_REVIEW_SETTING }],
      skipDuplicates: true,
    });

    const current = await this.lockAndRead();
    // Merged over the locked value, not over anything the caller read earlier.
    const row = await this.db.fleetReviewSetting.update({
      where: { id: FLEET_REVIEW_SETTING_ID },
      data: {
        trigger: patch.trigger ?? current.trigger,
        intervalMinutes: patch.intervalMinutes ?? current.intervalMinutes,
      },
      select: SETTING_SELECT,
    });
    return toSetting(row);
  }

  /**
   * The stored row, locked until the caller's transaction ends. Another update of the singleton waits
   * here and then merges over this writer's committed value. The row was created just above, so the
   * default only answers a row deleted in between — which no route can do.
   */
  private async lockAndRead(): Promise<FleetReviewSettingValue> {
    const rows = await this.db.$queryRaw<Array<{ trigger: string; intervalMinutes: number }>>(Prisma.sql`
      SELECT "trigger", "intervalMinutes" FROM "FleetReviewSetting"
      WHERE "id" = ${FLEET_REVIEW_SETTING_ID}
      FOR UPDATE
    `);
    return rows.length === 0 ? DEFAULT_FLEET_REVIEW_SETTING : toSetting(rows[0]);
  }
}

/** The stored columns as the setting value, narrowed to what the setting may actually mean. */
function toSetting(row: { trigger: string; intervalMinutes: number }): FleetReviewSettingValue {
  return {
    trigger: row.trigger === 'instant' ? 'instant' : 'interval',
    intervalMinutes: inRange(row.intervalMinutes) ? row.intervalMinutes : DEFAULT_FLEET_REVIEW_SETTING.intervalMinutes,
  };
}

function inRange(minutes: number): boolean {
  return Number.isInteger(minutes) && minutes >= REVIEW_INTERVAL_MIN_MINUTES && minutes <= REVIEW_INTERVAL_MAX_MINUTES;
}
