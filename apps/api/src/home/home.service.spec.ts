import type { Mocked } from 'vitest';
import { HomeService } from './home.service';
import type { IHomeRepository } from './home.domain';
import { HOME_LIMITS, type HomeApprovalRow, type HomeJobRow, type HomeProjectRow } from './home.types';
import type { PermissionService } from '../permissions/permission.service';

const NOW = new Date('2026-10-06T12:00:00Z');
const SINCE = new Date(NOW.getTime() - 7 * 86_400_000);
const scopes = { everywhere: false, global: [], projects: [] };
const permissions = {
  approvalDecideScopes: vi.fn().mockResolvedValue(scopes),
  canHoldKey: vi.fn().mockResolvedValue(true),
  effectiveKeys: vi.fn().mockResolvedValue(new Set<string>(['fleet.mission.read'])),
} as unknown as PermissionService;
const approvalScope = (id: string) => ({ visibility: { principal: { type: 'USER', id }, scopes } });

const project = (over: Partial<HomeProjectRow> = {}): HomeProjectRow => ({
  id: 'p1', name: 'Web', key: 'WEB', slug: 'web', description: null, ...over,
});

const approval = (over: Partial<HomeApprovalRow> = {}): HomeApprovalRow => ({
  id: 'a1', permissionKey: 'fleet.job.shell.escalate', type: 'nax_bash_escalate', projectId: 'p1', jobId: 'j1', requestedAt: NOW, expiresAt: null, ...over,
});

const job = (over: Partial<HomeJobRow> = {}): HomeJobRow => ({
  id: 'j1', projectId: 'p1', feature: 'f', command: 'RUN', state: 'FAILED', stateReason: null, threadTitle: null, costSpentUsd: '0',
  resultPrUrl: null, queuedAt: NOW, finishedAt: NOW, project: { slug: 'web' }, ...over,
});

function fakeRepo(over: Partial<IHomeRepository> = {}): Mocked<IHomeRepository> {
  return {
    findProjects: vi.fn().mockResolvedValue([project()]),
    findMyTickets: vi.fn().mockResolvedValue([]),
    countMyTickets: vi.fn().mockResolvedValue(0),
    findPendingApprovals: vi.fn().mockResolvedValue([]),
    countPendingApprovals: vi.fn().mockResolvedValue(0),
    findFailedJobs: vi.fn().mockResolvedValue([]),
    countFailedJobs: vi.fn().mockResolvedValue(0),
    findBlockedJobs: vi.fn().mockResolvedValue([]),
    countBlockedJobs: vi.fn().mockResolvedValue(0),
    countOpenTicketsByProject: vi.fn().mockResolvedValue(new Map()),
    countAttentionJobsByProject: vi.fn().mockResolvedValue(new Map()),
    findMissionsNeedingYou: vi.fn().mockResolvedValue([]),
    countMissionsNeedingYou: vi.fn().mockResolvedValue(0),
    findRecentActivity: vi.fn().mockResolvedValue({ ticketEvents: [], agentEvents: [], decisionEvents: [] }),
    ...over,
  } as Mocked<IHomeRepository>;
}

describe('HomeService', () => {
  it('scopes reads to the caller: member projects for a user, unscoped approvals only for a global admin', async () => {
    const member = fakeRepo();
    await new HomeService(member, permissions).snapshot({ id: 'u1', globalAdmin: false }, NOW);
    expect(member.findProjects).toHaveBeenCalledWith({ id: 'u1', globalAdmin: false });
    expect(member.findPendingApprovals).toHaveBeenCalledWith(approvalScope('u1'), HOME_LIMITS.pendingScan);
    expect(member.countPendingApprovals).toHaveBeenCalledWith(approvalScope('u1'));
    expect(permissions.approvalDecideScopes).toHaveBeenCalledWith({ type: 'USER', id: 'u1' });
    expect(member.findMyTickets).toHaveBeenCalledWith('u1', ['p1'], HOME_LIMITS.tickets);
    expect(member.findFailedJobs).toHaveBeenCalledWith(['p1'], SINCE, HOME_LIMITS.jobs, 'u1');

    const admin = fakeRepo({ findProjects: vi.fn().mockResolvedValue([]) });
    await new HomeService(admin, permissions).snapshot({ id: 'u1', globalAdmin: true }, NOW);
    expect(admin.findPendingApprovals).toHaveBeenCalledWith(approvalScope('u1'), HOME_LIMITS.pendingScan);
  });

  it('looks up blocked jobs from the pending approvals of the first wave and counts attention per project with them', async () => {
    const repo = fakeRepo({
      findPendingApprovals: vi.fn().mockResolvedValue([approval({ jobId: 'j1' }), approval({ id: 'a2', jobId: 'j1' }), approval({ id: 'a3', jobId: null })]),
      findBlockedJobs: vi.fn().mockResolvedValue([job({ id: 'j1', state: 'QUEUED', finishedAt: null })]),
    });
    const v = await new HomeService(repo, permissions).snapshot({ id: 'u1', globalAdmin: false }, NOW);
    expect(repo.findBlockedJobs).toHaveBeenCalledWith(['j1'], HOME_LIMITS.jobs, 'u1');
    expect(repo.countBlockedJobs).toHaveBeenCalledWith(['j1']);
    expect(repo.countAttentionJobsByProject).toHaveBeenCalledWith(['p1'], SINCE, ['j1']);
    expect(v.needsYou.jobs).toEqual([expect.objectContaining({ id: 'j1', reason: 'blocked', pendingApprovals: 2 })]);
  });

  it('checks fleet.job.dismiss once per distinct project containing failed rows', async () => {
    const repo = fakeRepo({
      findFailedJobs: vi.fn().mockResolvedValue([job(), job({ id: 'j2' }), job({ id: 'j3' })]),
    });
    const canHoldKey = vi.fn().mockResolvedValue(true);
    const service = new HomeService(repo, { approvalDecideScopes: vi.fn().mockResolvedValue(scopes), canHoldKey, effectiveKeys: vi.fn().mockResolvedValue(new Set<string>(['fleet.mission.read'])) } as never);

    const view = await service.snapshot({ id: 'u1', globalAdmin: false }, NOW);

    expect(canHoldKey).toHaveBeenCalledTimes(1);
    expect(canHoldKey).toHaveBeenCalledWith({ type: 'USER', id: 'u1' }, 'fleet.job.dismiss', { projectId: 'p1' });
    expect(view.needsYou.jobs.map(({ canDismiss }) => canDismiss)).toEqual([true, true, true]);
  });

  it('AC-9: reads missions with no permitted project ids when the caller holds no mission-read permission', async () => {
    const repo = fakeRepo();
    const servicePermissions = {
      approvalDecideScopes: vi.fn().mockResolvedValue(scopes),
      canHoldKey: vi.fn().mockResolvedValue(true),
      effectiveKeys: vi.fn().mockResolvedValue(new Set<string>()),
    } as unknown as PermissionService;
    await new HomeService(repo, servicePermissions).snapshot({ id: 'u1', globalAdmin: false }, NOW);
    expect(repo.findMissionsNeedingYou).toHaveBeenCalledWith([], HOME_LIMITS.missions);
    expect(repo.countMissionsNeedingYou).toHaveBeenCalledWith([]);
  });

  it('never issues a blocked-jobs read when nothing is pending', async () => {
    const repo = fakeRepo();
    await new HomeService(repo, permissions).snapshot({ id: 'u1', globalAdmin: false }, NOW);
    expect(repo.findBlockedJobs).toHaveBeenCalledWith([], HOME_LIMITS.jobs, 'u1');
    expect(repo.countAttentionJobsByProject).toHaveBeenCalledWith(['p1'], SINCE, []);
  });
});
