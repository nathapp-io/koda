import { Inject, Injectable } from '@nestjs/common';
import { FLEET_CFG, type IFleetConfig } from '../../config/fleet.config';
import {
  RELEASE_WATCH_REPOSITORY,
  type IReleaseWatchRepository,
  type UndeployedRelease,
  type UnreleasedWork,
} from './release-watch.domain';

/** At most this many items of either list are reported; a full list means there may be more. */
export const RELEASE_ITEMS_MAX = 200;

/**
 * A watched repository is late once three poll intervals went by without a pass looking at it. While
 * the repository has no stored row the clock starts at the moment the switch was turned on.
 */
const STALE_INTERVALS = 3;

/** US-008: what one read of the dashboard's waiting work answered, and whether it could not check everything. */
export interface ReleaseWatchRead {
  /** The repositories whose unreleased work waited their `releaseWatchDays`, oldest first. */
  unreleased: UnreleasedWork[];
  /** The environments that are behind or whose version was not read, oldest first. */
  undeployed: UndeployedRelease[];
  /**
   * True when the read was cut short: a full page of `RELEASE_ITEMS_MAX` came back, or a watched
   * repository has not been checked for three poll intervals. A partial read closes no finding of
   * either check.
   */
  partial: boolean;
}

type ReaderConfig = Pick<IFleetConfig, 'releasePollSec'>;

/**
 * US-008: the waiting work of the watched repositories, as the dashboard's two checks read them. It
 * reads the store only — no forge client and no timer — and `DashboardModule` imports its module.
 */
@Injectable()
export class ReleaseWatchReader {
  constructor(
    @Inject(RELEASE_WATCH_REPOSITORY) private readonly repo: IReleaseWatchRepository,
    @Inject(FLEET_CFG) private readonly cfg: ReaderConfig,
  ) {}

  /** `projectId: null` is the global dashboard. */
  async read(projectId: string | null, now: Date): Promise<ReleaseWatchRead> {
    // A watched repository is late once three intervals went by without a pass looking at it; the store
    // answers that with the project predicate in the query, so a project read never loads the whole fleet.
    const staleBefore = new Date(now.getTime() - STALE_INTERVALS * this.cfg.releasePollSec * 1000);
    const [unreleased, undeployed, stale] = await Promise.all([
      this.repo.listUnreleased(projectId, now, RELEASE_ITEMS_MAX),
      this.repo.listUndeployed(projectId, now, RELEASE_ITEMS_MAX),
      this.repo.staleWatchedRepoExists(projectId, staleBefore),
    ]);
    return {
      unreleased,
      undeployed,
      partial: unreleased.length >= RELEASE_ITEMS_MAX || undeployed.length >= RELEASE_ITEMS_MAX || stale,
    };
  }
}
