import { Inject, Injectable } from '@nestjs/common';
import { FLEET_CFG, type IFleetConfig } from '../../config/fleet.config';
import { CI_RUN_REPOSITORY, type CiTimeout, type ICiRunRepository, type WatchedCiRepo } from './ci-run.domain';

/** At most this many timeouts are reported; a full answer means there may be more. */
export const CI_TIMEOUTS_MAX = 200;

/**
 * A watched repository is late once three poll intervals went by without a pass looking at it. While
 * `ciCheckedAt` is null the clock starts at the moment the switch was turned on.
 */
const STALE_INTERVALS = 3;

/** US-006: what one read of the dashboard's timeouts answered, and whether it could not check everything. */
export interface CiTimeoutRead {
  timeouts: CiTimeout[];
  /**
   * True when the read was cut short: a full page of `CI_TIMEOUTS_MAX` came back, or a watched repository
   * has not been looked at for three poll intervals. A partial read closes no finding of the check.
   */
  partial: boolean;
}

type ReaderConfig = Pick<IFleetConfig, 'ciPollSec'>;

/**
 * US-006: the stored CI runs that ran out of time, as the dashboard's check reads them. It reads the
 * store only — no forge client and no timer — and `DashboardModule` imports its module for it.
 */
@Injectable()
export class CiTimeoutReader {
  constructor(
    @Inject(CI_RUN_REPOSITORY) private readonly repo: ICiRunRepository,
    @Inject(FLEET_CFG) private readonly cfg: ReaderConfig,
  ) {}

  /** `projectId: null` is the global dashboard. */
  async read(projectId: string | null, now: Date): Promise<CiTimeoutRead> {
    const [timeouts, watched] = await Promise.all([
      this.repo.listTimeouts(projectId, CI_TIMEOUTS_MAX),
      this.repo.listWatchedRepos(),
    ]);
    const inScope = projectId === null ? watched : watched.filter((repo) => repo.projectId === projectId);
    const stale = inScope.some((repo) => this.isStale(repo, now));
    return { timeouts, partial: timeouts.length >= CI_TIMEOUTS_MAX || stale };
  }

  /** A repository the watch has not looked at for three intervals; nothing to count from is not late. */
  private isStale(repo: WatchedCiRepo, now: Date): boolean {
    const lookedAt = repo.checkedAt ?? repo.enabledAt;
    if (lookedAt === null) return false;
    return now.getTime() - lookedAt.getTime() > STALE_INTERVALS * this.cfg.ciPollSec * 1000;
  }
}
