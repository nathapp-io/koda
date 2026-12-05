import type { FleetReviewSettingValue, ReviewTrigger } from '../../reviews/review-timing';

/** The repository token of the instance-wide review setting (a module-private provider). */
export const FLEET_REVIEW_SETTING_REPOSITORY = Symbol('FLEET_REVIEW_SETTING_REPOSITORY');

/** The singleton row's primary key. Also the `resourceId` its audit entry names. */
export const FLEET_REVIEW_SETTING_ID = 'default';

/** The bound of the configurable interval, in minutes. */
export const REVIEW_INTERVAL_MIN_MINUTES = 1;
export const REVIEW_INTERVAL_MAX_MINUTES = 1440;

/**
 * What the instance answers before anything was written: auto-review's timing is interval-based and
 * checked every 5 minutes until an admin says otherwise. Neither migration inserts the row, so a
 * fresh installation reads this and a `GET` never has to seed it.
 */
export const DEFAULT_FLEET_REVIEW_SETTING: FleetReviewSettingValue = { trigger: 'interval', intervalMinutes: 5 };

/** The triggers the setting and a repo override may name. */
export const REVIEW_TRIGGERS: readonly ReviewTrigger[] = ['interval', 'instant'];

/**
 * One change to the instance timing. A field the caller omits keeps the stored value, which is what
 * makes two partial updates composable: neither has to read the other's field to avoid clobbering it.
 */
export interface FleetReviewSettingPatch {
  trigger?: ReviewTrigger;
  intervalMinutes?: number;
}

/**
 * US-002: the instance-wide review timing — the default a repo without an override follows.
 *
 * The row is a singleton, so the contract is two calls and no keys: the read answers null when
 * nothing was ever written (the caller applies {@link DEFAULT_FLEET_REVIEW_SETTING}), and the update
 * creates or replaces the one row. Nothing here decides the default or validates the value; that is
 * the service's job.
 */
export interface IFleetReviewSettingRepository {
  /** The stored singleton row, or null when it does not exist. A read never inserts one. */
  find(): Promise<FleetReviewSettingValue | null>;
  /**
   * Merges `patch` into the singleton, creating the row from the default on the first write, and
   * answers what it stored.
   *
   * The merge is serialized on the row: the adapter makes the row exist, locks it, merges over the
   * value it locked and writes the whole row inside the caller's transaction. Two partial updates
   * that name different fields therefore both land — a read-then-write outside the lock would let the
   * later write replace the earlier one with a value it read before the earlier committed.
   *
   * Must run inside a transaction: a lock released at the end of its own statement protects nothing.
   */
  update(patch: FleetReviewSettingPatch): Promise<FleetReviewSettingValue>;
}
