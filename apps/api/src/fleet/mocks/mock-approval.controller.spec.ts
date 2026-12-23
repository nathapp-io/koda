import { JsonResponse } from '@nathapp/nestjs-common';
import { ApprovalPending } from '../../approvals/route/approval-pending';
import type { ApprovalRouteGate } from '../../approvals/route/approval-route-gate';
import { MockApprovalController } from './mock-approval.controller';
import type { MockReadService } from './mock-read.service';
import { MockException } from './mock.exception';

const ctx = { project: { id: 'p1', slug: 'web' } };
const DTO = { id: 'm1', approvedVersion: 2 };

describe('MockApprovalController', () => {
  function build() {
    const order: string[] = [];
    const reads = {
      requireVisibleMock: vi.fn(async () => { order.push('visible'); }),
      get: vi.fn(async () => { order.push('read'); return DTO; }),
    };
    const run = vi.fn(async () => { order.push('gate'); return { status: 'executed' } as unknown; });
    const controller = new MockApprovalController(reads as unknown as MockReadService, { run } as unknown as ApprovalRouteGate);
    const approve = () => controller.approve('m1', { version: 2 }, ctx);
    const withdraw = () => controller.withdraw('m1', ctx);
    return { order, reads, run, approve, withdraw };
  }

  it('approve asks the gate, then answers the current mock', async () => {
    const { approve, run, reads, order } = build();

    expect(await approve()).toEqual(JsonResponse.Ok(DTO));
    expect(run).toHaveBeenCalledExactlyOnceWith({
      key: 'mock.approve', variant: 'rest:mocks.approve', projectId: 'p1',
      input: { slug: 'web', projectId: 'p1', mockId: 'm1', version: 2 },
    });
    expect(reads.get).toHaveBeenCalledWith('p1', 'm1');
    expect(order).toEqual(['visible', 'gate', 'read']);
  });

  it('withdraw asks the gate without a version, then answers the current mock', async () => {
    const { withdraw, run, order } = build();

    expect(await withdraw()).toEqual(JsonResponse.Ok(DTO));
    expect(run).toHaveBeenCalledExactlyOnceWith({
      key: 'mock.approve', variant: 'rest:mocks.withdraw', projectId: 'p1',
      input: { slug: 'web', projectId: 'p1', mockId: 'm1' },
    });
    expect(order).toEqual(['visible', 'gate', 'read']);
  });

  it('answers 404 for a mock of a hidden thread before any gate call', async () => {
    const { approve, withdraw, run, reads } = build();
    reads.requireVisibleMock.mockRejectedValue(new MockException(404, 'mocks.notFound'));

    await expect(approve()).rejects.toMatchObject({ prefix: 'mocks.notFound' });
    await expect(withdraw()).rejects.toMatchObject({ prefix: 'mocks.notFound' });
    expect(run).not.toHaveBeenCalled();
  });

  it('turns a pending outcome into ApprovalPending', async () => {
    const { approve, withdraw, run, reads } = build();
    run.mockResolvedValue({ status: 'pending', request: { id: 'approval1' } });

    await expect(approve()).rejects.toBeInstanceOf(ApprovalPending);
    await expect(withdraw()).rejects.toBeInstanceOf(ApprovalPending);
    expect(reads.get).not.toHaveBeenCalled();
  });
});
