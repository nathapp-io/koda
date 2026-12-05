import type { FleetRepoRecord } from '../repos/domain/fleet-repo.domain';

export type ReviewTrigger = 'interval' | 'instant';

export interface FleetReviewSettingValue {
  trigger: ReviewTrigger;
  intervalMinutes: number;
}

export function effectiveReviewTiming(
  repo: Pick<FleetRepoRecord, 'autoReviewTrigger' | 'autoReviewIntervalMinutes'>,
  setting: FleetReviewSettingValue,
): { trigger: ReviewTrigger; backupIntervalMinutes: number } {
  const trigger = repo.autoReviewTrigger === 'instant' || repo.autoReviewTrigger === 'interval'
    ? repo.autoReviewTrigger
    : setting.trigger;
  return {
    trigger,
    backupIntervalMinutes: trigger === 'interval' && repo.autoReviewIntervalMinutes !== null && repo.autoReviewIntervalMinutes !== undefined
      ? repo.autoReviewIntervalMinutes
      : setting.intervalMinutes,
  };
}
