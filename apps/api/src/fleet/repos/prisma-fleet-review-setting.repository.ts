import { Injectable } from '@nestjs/common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { PrismaClient } from '../../generated/prisma/client';
import type { FleetReviewSettingValue } from '../reviews/review-timing';
import {
  DEFAULT_FLEET_REVIEW_SETTING,
  FLEET_REVIEW_SETTING_ID,
  IFleetReviewSettingRepository,
  REVIEW_INTERVAL_MAX_MINUTES,
  REVIEW_INTERVAL_MIN_MINUTES,
} from './domain/fleet-review-setting.domain';

/** The two columns the setting row carries. */
const SETTING_SELECT = { trigger: true, intervalMinutes: true } as const;

/**
 * US-002: the only reader and writer of `FleetReviewSetting` — the instance-wide review timing.
 *
 * A missing row is not an error and not something a read repairs: it answers null, and the service
 * applies {@link DEFAULT_FLEET_REVIEW_SETTING}. The write is an upsert, so the first write creates
 * the row and two admins saving at once cannot make the loser answer a primary-key violation.
 *
 * A stored value is narrowed on the way out. koda does not trust a column any writer could have left
 * in another shape, and the setting decides when auto-review runs: an unknown trigger is the default
 * trigger, and minutes outside 1..1440 are the default minutes.
 */
@Injectable()
export class PrismaFleetReviewSettingRepository implements IFleetReviewSettingRepository {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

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

  async write(setting: FleetReviewSettingValue): Promise<FleetReviewSettingValue> {
    const row = await this.db.fleetReviewSetting.upsert({
      where: { id: FLEET_REVIEW_SETTING_ID },
      create: { id: FLEET_REVIEW_SETTING_ID, trigger: setting.trigger, intervalMinutes: setting.intervalMinutes },
      update: { trigger: setting.trigger, intervalMinutes: setting.intervalMinutes },
      select: SETTING_SELECT,
    });
    return toSetting(row);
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
