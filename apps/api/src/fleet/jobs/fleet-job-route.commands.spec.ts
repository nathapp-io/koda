import { ValidationAppException } from '@nathapp/nestjs-common';
import { ApprovalCommandRegistry } from '../../approvals/approval-command.registry';
import type { ActorPrincipalLoader } from '../../auth/principal/actor-principal.loader';
import type { AgentPrincipal } from '../../auth/principal/koda-principal.types';
import type { PermissionService } from '../../permissions/permission.service';
import type { FleetJobsService } from './fleet-jobs.service';
import { FleetJobRouteCommands, FLEET_JOB_ROUTE_VARIANTS } from './fleet-job-route.commands';

const dto = { repoId: 'r1', command: 'RUN', feature: 'gated', maxCostUsd: 5 };
function build() {
  const registry = new ApprovalCommandRegistry();
  const principal = { id: 'a1', actorType: 'agent', slug: 'agent', status: 'ACTIVE', capabilities: [], name: 'Test', blacklisted: false, revoked: false, authorities: [] } satisfies AgentPrincipal;
  const loader = { forContext: vi.fn().mockResolvedValue(principal) };
  const result = { job: { id: 'j1' }, placement: {} };
  const permissions = { can: vi.fn().mockResolvedValue({ allowed: false }) };
  const jobs = { cancel: vi.fn().mockResolvedValue({ state: 'CANCELLED' }), dispatch: vi.fn().mockResolvedValue(result), requeue: vi.fn().mockResolvedValue(result), dismiss: vi.fn().mockResolvedValue({ id: 'j1', attentionDismissedAt: '2026-12-01T10:00:00.000Z' }), undismiss: vi.fn().mockResolvedValue({ id: 'j1', attentionDismissedAt: null }) };
  new FleetJobRouteCommands(registry, jobs as unknown as FleetJobsService, loader as unknown as ActorPrincipalLoader, permissions as unknown as PermissionService).onModuleInit();
  const dispatch = registry.get('fleet.job.dispatch', FLEET_JOB_ROUTE_VARIANTS.dispatch);
  const requeue = registry.get('fleet.job.requeue', FLEET_JOB_ROUTE_VARIANTS.requeue);
  if (!dispatch?.toResult || !requeue?.toResult) throw new Error('Missing fleet route command or result mapper');
  return { registry, dispatch, requeue, principal, loader, jobs, result, permissions };
}
describe('FleetJobRouteCommands', () => {
  it('US-003 AC-12/13: cancel rechecks authority as the requester and skips the engine key recheck', async () => {
    const { registry, jobs, permissions, principal } = build();
    const command = registry.get('fleet.job.cancel', 'rest:fleet-jobs.cancel');
    expect(command).toMatchObject({ key: 'fleet.job.cancel', skipKeyRecheck: true });
    if (!command) throw new Error('Missing cancel command');
    const input = command.parse({ slug: 'web', projectId: 'p1', id: 'j1' });
    expect(await command.execute(input)).toEqual({ state: 'CANCELLED' });
    expect(permissions.can).toHaveBeenCalledWith(principal, 'fleet.job.cancel', { projectId: 'p1' });
    expect(jobs.cancel).toHaveBeenCalledExactlyOnceWith('a1', 'p1', 'j1', false);
    expect(command.toResult?.({ state: 'CANCELLED' })).toEqual({ state: 'CANCELLED' });
    permissions.can.mockResolvedValue({ allowed: true });
    await command.execute(input);
    expect(jobs.cancel).toHaveBeenLastCalledWith('a1', 'p1', 'j1', true);
    expect(() => command.parse({ slug: 'web', projectId: 'p1', id: '' })).toThrow(ValidationAppException);
  });
  it('AC-10: registers both REST variants', () => {
    const { dispatch, requeue } = build();
    expect(dispatch).toMatchObject({ key: 'fleet.job.dispatch', variant: 'rest:fleet-jobs.dispatch' });
    expect(requeue).toMatchObject({ key: 'fleet.job.requeue', variant: 'rest:fleet-jobs.requeue' });
  });
  it('AC-11: dispatches as the reloaded requester with the frozen ticket actor and slug', async () => {
    const { dispatch, principal, loader, jobs, result } = build();
    const input = dispatch.parse({ slug: 'web', projectId: 'p1', dispatch: dto, ignored: true });
    expect(input).toEqual({ slug: 'web', projectId: 'p1', dispatch: dto });
    expect(await dispatch.execute(input)).toBe(result);
    expect(loader.forContext).toHaveBeenCalledOnce();
    expect(jobs.dispatch).toHaveBeenCalledExactlyOnceWith('a1', 'p1', dto, { ticketActor: { principal, projectSlug: 'web' } });
    expect(dispatch.toResult?.(result)).toBe(result);
  });
  it('AC-12: requeues as the reloaded requester', async () => {
    const { requeue, jobs, result } = build();
    const input = requeue.parse({ slug: 'web', projectId: 'p1', id: 'j1' });
    expect(await requeue.execute(input)).toBe(result);
    expect(jobs.requeue).toHaveBeenCalledExactlyOnceWith('a1', 'p1', 'j1');
    expect(requeue.toResult?.(result)).toBe(result);
  });
  it('US-005: registers the dismiss route command under fleet.job.dismiss', async () => {
    const { registry, jobs } = build();
    const command = registry.get('fleet.job.dismiss', FLEET_JOB_ROUTE_VARIANTS.dismiss);
    expect(command).toMatchObject({ key: 'fleet.job.dismiss', variant: 'rest:fleet-jobs.dismiss' });
    if (!command?.toResult) throw new Error('Missing dismiss route command or result mapper');
    const input = command.parse({ slug: 'web', projectId: 'p1', id: 'j1' });
    expect(input).toEqual({ slug: 'web', projectId: 'p1', id: 'j1' });
    expect(await command.execute(input)).toEqual({ id: 'j1', attentionDismissedAt: '2026-12-01T10:00:00.000Z' });
    expect(jobs.dismiss).toHaveBeenCalledExactlyOnceWith('a1', 'p1', 'j1');
    expect(command.toResult({ id: 'j1', attentionDismissedAt: '2026-12-01T10:00:00.000Z' })).toEqual({ id: 'j1', attentionDismissedAt: '2026-12-01T10:00:00.000Z' });
    expect(() => command.parse({ slug: 'web', projectId: 'p1', id: '' })).toThrow(ValidationAppException);
  });
  it('US-006: registers the undismiss route command under fleet.job.dismiss with its own variant', async () => {
    const { registry, jobs } = build();
    const command = registry.get('fleet.job.dismiss', FLEET_JOB_ROUTE_VARIANTS.undismiss);
    expect(command).toMatchObject({ key: 'fleet.job.dismiss', variant: 'rest:fleet-jobs.undismiss' });
    if (!command?.toResult) throw new Error('Missing undismiss route command or result mapper');
    const input = command.parse({ slug: 'web', projectId: 'p1', id: 'j1' });
    expect(input).toEqual({ slug: 'web', projectId: 'p1', id: 'j1' });
    expect(await command.execute(input)).toEqual({ id: 'j1', attentionDismissedAt: null });
    expect(jobs.undismiss).toHaveBeenCalledExactlyOnceWith('a1', 'p1', 'j1');
    expect(command.toResult({ id: 'j1', attentionDismissedAt: null })).toEqual({ id: 'j1', attentionDismissedAt: null });
    expect(() => command.parse({ slug: 'web', projectId: 'p1', id: '' })).toThrow(ValidationAppException);
  });
  it('rejects malformed identifiers and missing or invalid dispatch bodies', () => {
    const { dispatch, requeue } = build();
    for (const input of [null, [], {}, { slug: '', projectId: 'p1', dispatch: dto }, { slug: 'web', projectId: 2, dispatch: dto }, { slug: 'web', projectId: 'p1' }, { slug: 'web', projectId: 'p1', dispatch: { ...dto, maxCostUsd: -1 } }]) {
      expect(() => dispatch.parse(input)).toThrow(ValidationAppException);
    }
    expect(() => requeue.parse({ slug: 'web', projectId: 'p1', id: '' })).toThrow(ValidationAppException);
  });
});
