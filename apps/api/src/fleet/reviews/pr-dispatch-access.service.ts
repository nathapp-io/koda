import { Inject, Injectable } from '@nestjs/common';
import { PermissionService } from '../../permissions/permission.service';
import type { PrincipalRef } from '../../permissions/permissions.types';
import { mayDispatch } from '../schedules/schedule-access';
import { FLEET_PR_REVIEW_REPOSITORY, type IFleetPrReviewRepository } from './domain/fleet-pr-review.domain';

/**
 * thread-publish-pr US-005: who may dispatch a review on a thread publisher's behalf.
 *
 * A thread's first draft PR starts one bot review, and that review is dispatched as the principal that asked
 * for the PR (`ChatThread.prRequestedById`/`prRequestedByType`), not as the ingest's system actor. So before the
 * dispatch the publisher is rechecked exactly as a schedule's owner and the auto-review enabler are: it must
 * still exist, not be disabled, and hold `fleet.job.dispatch` in the thread's project — the authority to spend
 * on a job. The eligibility rules are `mayDispatch`, the one function all three paths share; this service only
 * supplies the two inputs.
 */
@Injectable()
export class PrDispatchAccessService {
  constructor(
    @Inject(FLEET_PR_REVIEW_REPOSITORY) private readonly reviews: IFleetPrReviewRepository,
    private readonly permissions: PermissionService,
  ) {}

  /** Whether `ref` may have a job dispatched on its behalf in `projectId`. Nothing is cached: a revoked key or a disabled account answers at once. */
  async mayDispatchOnBehalf(ref: PrincipalRef, projectId: string): Promise<boolean> {
    const [access, keys] = await Promise.all([
      this.reviews.findPrincipalAccess(ref),
      this.permissions.effectiveKeys(ref, { projectId }),
    ]);
    return mayDispatch(access, keys);
  }
}
