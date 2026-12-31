import { Inject, Injectable } from '@nestjs/common';
import { FLEET_CFG, type IFleetConfig } from '../../config/fleet.config';
import { CI_RUN_REPOSITORY, type CiTimeout, type ICiRunRepository } from './ci-run.domain';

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
    // A watched repository is late once three intervals went by without a pass looking at it; the store
    // answers that with the project predicate in the query, so a project read never loads the whole fleet.
    const staleBefore = new Date(now.getTime() - STALE_INTERVALS * this.cfg.ciPollSec * 1000);
    const [timeouts, stale] = await Promise.all([
      this.repo.listTimeouts(projectId, CI_TIMEOUTS_MAX),
      this.repo.staleWatchedRepoExists(projectId, staleBefore),
    ]);
    return { timeouts, partial: timeouts.length >= CI_TIMEOUTS_MAX || stale };
  }
}
