/**
 * Operator release watch (US-003): the number of days a repository waits for a release before koda
 * reports its unreleased work, and the bounds of the number an operator may set. The catalog's
 * default is 7 days; the switch route accepts a whole number from 1 to 90 and stores it in
 * `FleetRepo.releaseWatchDays`, which holds for both checks of that repository.
 */
export const RELEASE_WATCH_DAYS_DEFAULT = 7;
export const RELEASE_WATCH_DAYS_MIN = 1;
export const RELEASE_WATCH_DAYS_MAX = 90;

/**
 * What one write of the switch stores. `releaseWatchEnabledAt` is null while the switch is off.
 * `forgetRelease` asks the repository to drop everything an earlier watch saw — the stored release
 * and the read version of each environment — which a switch-on does and a plain days change does not.
 */
export interface ReleaseWatchPatch {
  releaseWatch: boolean;
  releaseWatchDays: number;
  releaseWatchEnabledAt: Date | null;
  forgetRelease: boolean;
}
