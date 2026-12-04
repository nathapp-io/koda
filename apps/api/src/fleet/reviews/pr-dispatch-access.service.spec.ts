import { createMock } from '@golevelup/ts-vitest';
import type { PermissionService } from '../../permissions/permission.service';
import type { PrincipalRef } from '../../permissions/permissions.types';
import type { IFleetPrReviewRepository } from './domain/fleet-pr-review.domain';
import { PrDispatchAccessService } from './pr-dispatch-access.service';

/**
 * US-005: a thread's PR review is dispatched on the publisher's behalf, so the publisher has to still be a
 * principal that exists, is not disabled, and holds `fleet.job.dispatch` in the thread's project — the same
 * three conditions a schedule's owner and the auto-review enabler are held to.
 */
const REF: PrincipalRef = { type: 'USER', id: 'publisher' };

function build(options: { access?: { exists: boolean; disabled: boolean }; keys?: readonly string[] } = {}) {
  const reviews = createMock<IFleetPrReviewRepository>();
  reviews.findPrincipalAccess.mockResolvedValue(options.access ?? { exists: true, disabled: false });
  const permissions = createMock<PermissionService>();
  permissions.effectiveKeys.mockResolvedValue(new Set(options.keys ?? ['fleet.job.dispatch', 'thread.publish']));
  return { service: new PrDispatchAccessService(reviews, permissions), reviews, permissions };
}

describe('PrDispatchAccessService.mayDispatchOnBehalf', () => {
  it('AC-1: returns true for a principal whose access exists, is not disabled, and whose project keys include fleet.job.dispatch', async () => {
    const { service, reviews, permissions } = build();
    await expect(service.mayDispatchOnBehalf(REF, 'p1')).resolves.toBe(true);
    expect(reviews.findPrincipalAccess).toHaveBeenCalledExactlyOnceWith(REF);
    expect(permissions.effectiveKeys).toHaveBeenCalledExactlyOnceWith(REF, { projectId: 'p1' });
  });

  it('AC-2: returns false when the effective keys lack fleet.job.dispatch', async () => {
    const { service } = build({ keys: ['thread.publish', 'fleet.job.read'] });
    await expect(service.mayDispatchOnBehalf(REF, 'p1')).resolves.toBe(false);
  });

  it('AC-3: returns false when the principal access reports disabled: true', async () => {
    const { service } = build({ access: { exists: true, disabled: true } });
    await expect(service.mayDispatchOnBehalf(REF, 'p1')).resolves.toBe(false);
  });
});
