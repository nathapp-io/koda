import { ApprovalRequestQueries } from './approval-request.queries';
import type { ApprovalRequestRecord } from './domain/approval.domain';
import type { KodaPrincipal } from '../auth/principal/koda-principal.types';

const request: ApprovalRequestRecord = {
  id: 'request-1', permissionKey: 'ticket.update', projectId: 'project-1', actor: { type: 'AGENT', id: 'agent-1' },
  onBehalfOf: null, origin: 'rest', correlationId: 'correlation', variant: 'rest:tickets.update',
  input: { slug: 'project', ref: 'KOD-42', patch: { priority: 'HIGH' } }, inputHash: 'hash', requiredMode: 'human',
  policyId: null, onTimeout: 'reject', approverMustHoldAction: true, requireDistinctApprover: false,
  status: 'pending', satisfiedBy: null, approverType: null, approverId: null, expiresAt: new Date(),
  decidedAt: null, settledAt: null, result: null, createdAt: new Date(),
};
const viewer = { actorType: 'user', id: 'viewer-1' } as KodaPrincipal;
const ref = { type: 'USER' as const, id: viewer.id };
function setup() {
  const requests = {
    findById: vi.fn().mockResolvedValue(request), findDecisions: vi.fn().mockResolvedValue([]),
    readTicketBefore: vi.fn().mockResolvedValue({ projectId: 'project-1', before: { priority: 'MEDIUM' } }),
  };
  const permissions = {
    approvalDecideScopes: vi.fn().mockResolvedValue({ everywhere: true }),
    can: vi.fn().mockResolvedValue({ allowed: true, reason: 'granted' }),
  };
  const access = { assertProjectMembership: vi.fn().mockResolvedValue(undefined) };
  const registry = { get: vi.fn().mockReturnValue({ details: vi.fn().mockResolvedValue({ kind: 'ticket', commandField: true }) }) };
  const query = new ApprovalRequestQueries(requests as never, permissions as never, registry as never, access as never);
  return { query, requests, permissions, access };
}

describe('approval historical ticket detail authorization', () => {
  it('AC-11: two-argument detail remains compatible and does not load history', async () => {
    const { query, requests } = setup();
    const detail = await query.getDetail(ref, request.id);
    expect(detail.details).toEqual({ kind: 'ticket', commandField: true });
    expect(requests.readTicketBefore).not.toHaveBeenCalled();
  });

  it('authorized viewer receives matching sparse opening values and preserved command details', async () => {
    const { query, requests, permissions, access } = setup();
    const detail = await query.getDetail(ref, request.id, viewer);
    expect(access.assertProjectMembership).toHaveBeenCalledWith('project-1', viewer);
    expect(permissions.can).toHaveBeenCalledWith(viewer, 'ticket.read', { projectId: 'project-1' });
    expect(requests.readTicketBefore).toHaveBeenCalledWith(request.id, 'project-1');
    expect(detail.details).toEqual({ kind: 'ticket', commandField: true, ticketBefore: { priority: 'MEDIUM' } });
  });

  it.each(['membership', 'permission'] as const)('omits history when %s authorization fails', async (failure) => {
    const { query, requests, permissions, access } = setup();
    if (failure === 'membership') access.assertProjectMembership.mockRejectedValue(new Error('denied'));
    else permissions.can.mockResolvedValue({ allowed: false, reason: 'not-granted' });
    const detail = await query.getDetail(ref, request.id, viewer);
    expect(detail.details).toEqual({ kind: 'ticket', commandField: true });
    expect(requests.readTicketBefore).not.toHaveBeenCalled();
  });

  it('omits history on mismatched project, unavailable snapshot or read failure', async () => {
    const { query, requests } = setup();
    requests.readTicketBefore.mockResolvedValueOnce({ projectId: 'other-project', before: { priority: 'LOW' } });
    expect((await query.getDetail(ref, request.id, viewer)).details).toEqual({ kind: 'ticket', commandField: true });
    requests.readTicketBefore.mockResolvedValueOnce(null);
    expect((await query.getDetail(ref, request.id, viewer)).details).toEqual({ kind: 'ticket', commandField: true });
    requests.readTicketBefore.mockRejectedValueOnce(new Error('unavailable'));
    expect((await query.getDetail(ref, request.id, viewer)).details).toEqual({ kind: 'ticket', commandField: true });
  });

  it('does not expose a snapshot for unsupported legacy edit input', async () => {
    const { query, requests } = setup();
    requests.findById.mockResolvedValue({ ...request, input: { slug: 'project', ref: 'KOD-42', patch: {} } });
    expect((await query.getDetail(ref, request.id, viewer)).details).toEqual({ kind: 'ticket', commandField: true });
    expect(requests.readTicketBefore).not.toHaveBeenCalled();
  });
});
