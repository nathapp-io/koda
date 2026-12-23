import { ForbiddenAppException } from '@nathapp/nestjs-common';
import type { AuditRecorder } from '../../audit/audit-recorder.service';
import type { ThreadEventBus } from '../../live/thread-event-bus';
import { AfterCommitService } from '../../permissions/after-commit.service';
import type { ChatThreadRepository } from '../threads/domain/chat-thread.domain';
import { MockManageService } from './mock-manage.service';
import { MockException } from './mock.exception';
import type { MockApproval, MockRecord, MockRepository, MockVersionRecord } from './mock.repository';

const USER = { type: 'USER', id: 'user-kl' } as const;
const AGENT = { type: 'AGENT', id: 'agent-1' } as const;

const MOCK: MockRecord = {
  id: 'mock-1', projectId: 'project-1', threadId: 'thread-1', ticketId: null, title: 'Inbox row', slug: 'inbox-row',
  createdByType: 'AGENT', createdById: 'agent-1', status: 'ACTIVE', latestVersion: 3, updatedAt: new Date(),
  approvedVersion: null, approvedAt: null, approvedByType: null, approvedById: null,
};

const version = (n: number, expiredAt: Date | null = null): MockVersionRecord => ({
  id: `mock-1-v${n}`, mockId: 'mock-1', version: n, storageKey: `mocks/mock-1/${n}`, bytes: 1, sha256: 'x', note: '',
  jobId: null, toolCallId: null, createdByType: 'AGENT', createdById: 'agent-1', createdAt: new Date(), expiredAt,
});

describe('MockManageService', () => {
  let mock: MockRecord;
  let versions: MockVersionRecord[];
  let setApproval: ReturnType<typeof vi.fn>;
  let entries: unknown[];
  let publish: ReturnType<typeof vi.fn>;
  let threadGet: ReturnType<typeof vi.fn>;
  let afterCommit: AfterCommitService;
  let inTransaction: boolean;
  /** Whether each event was published while the service's own transaction was open. */
  let publishedInside: boolean[];
  let svc: MockManageService;

  beforeEach(() => {
    mock = { ...MOCK };
    versions = [version(1, new Date()), version(2), version(3)];
    entries = [];
    inTransaction = false;
    publishedInside = [];
    setApproval = vi.fn(async (_id: string, approval: MockApproval | null) => {
      mock = {
        ...mock,
        approvedVersion: approval?.version ?? null,
        approvedAt: approval?.at ?? null,
        approvedByType: approval?.byType ?? null,
        approvedById: approval?.byId ?? null,
      };
    });
    const mocks: Pick<MockRepository, 'findById' | 'lockById' | 'findVersion' | 'setApproval'> = {
      findById: async (id) => (id === mock.id ? mock : null),
      lockById: async (id) => {
        expect(inTransaction).toBe(true);
        return id === mock.id ? mock : null;
      },
      findVersion: async (_id, n) => versions.find((v) => v.version === n) ?? null,
      setApproval,
    };
    const audited = async (fn: () => Promise<unknown>, entriesOf: (result: unknown) => unknown) => {
      inTransaction = true;
      try {
        const result = await fn();
        entries.push(...[entriesOf(result)].flat());
        return result;
      } finally {
        inTransaction = false;
      }
    };
    publish = vi.fn(() => { publishedInside.push(inTransaction); });
    threadGet = vi.fn(async () => ({ createdById: USER.id, createdByType: 'USER' }));
    afterCommit = new AfterCommitService();
    svc = new MockManageService(
      mocks as MockRepository,
      { audited } as unknown as AuditRecorder,
      { publish } as unknown as ThreadEventBus,
      { get: threadGet } as unknown as ChatThreadRepository,
      afterCommit,
    );
  });

  const approve = (n = 2, canAny = true) => svc.approve(USER, 'project-1', 'mock-1', n, canAny);
  const withdraw = (canAny = true) => svc.withdrawApproval(USER, 'project-1', 'mock-1', canAny);

  const refusal = async (promise: Promise<unknown>) => {
    const error = await promise.then(() => null, (e: unknown) => e as MockException);
    expect(error).toBeInstanceOf(MockException);
    return { status: error.getStatus(), prefix: error.prefix };
  };
  const untouched = () => {
    expect(setApproval).not.toHaveBeenCalled();
    expect(entries).toEqual([]);
    expect(publish).not.toHaveBeenCalled();
  };

  const entry = (summary: string) =>
    ({ key: 'mock.approve', resourceType: 'mock', resourceId: 'mock-1', projectId: 'project-1', summary });

  it('approve marks the version with who and when, audits once and publishes after the commit', async () => {
    await approve();

    expect(mock).toMatchObject({ approvedVersion: 2, approvedByType: 'USER', approvedById: 'user-kl' });
    expect(mock.approvedAt).toBeInstanceOf(Date);
    expect(entries).toEqual([entry('approved inbox-row v2')]);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith({ id: expect.any(String), threadId: 'thread-1', type: 'thread', at: expect.any(String) });
    expect(publishedInside).toEqual([false]);
  });

  it('holds the event until the commit of a transaction an outer owner runs', async () => {
    await afterCommit.scope(async () => {
      await approve();
      expect(publish).not.toHaveBeenCalled();
    });

    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('publishes nothing when the transaction of an outer owner fails after the approval', async () => {
    await expect(afterCommit.scope(async () => {
      await approve();
      throw new Error('commit failed');
    })).rejects.toThrow('commit failed');

    expect(publish).not.toHaveBeenCalled();
  });

  it('records the actor type of an agent that approves', async () => {
    await svc.approve(AGENT, 'project-1', 'mock-1', 2, true);

    expect(mock).toMatchObject({ approvedByType: 'AGENT', approvedById: 'agent-1' });
  });

  it('approving another version replaces the approval', async () => {
    await approve(2);
    await approve(3);

    expect(mock.approvedVersion).toBe(3);
    expect(entries).toEqual([entry('approved inbox-row v2'), entry('approved inbox-row v3')]);
  });

  it('approving the approved version again changes nothing, audits nothing and publishes nothing', async () => {
    await approve(2);
    const first = mock;

    await svc.approve(AGENT, 'project-1', 'mock-1', 2, true);

    expect(mock).toBe(first);
    expect(setApproval).toHaveBeenCalledTimes(1);
    expect(entries).toHaveLength(1);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('refuses a missing mock and a mock of another project with mocks.notFound', async () => {
    const notFound = { status: 404, prefix: 'mocks.notFound' };

    expect(await refusal(svc.approve(USER, 'project-1', 'absent', 2, false))).toEqual(notFound);
    expect(await refusal(svc.approve(USER, 'project-2', 'mock-1', 2, false))).toEqual(notFound);
    expect(await refusal(svc.withdrawApproval(USER, 'project-2', 'mock-1', false))).toEqual(notFound);
    expect(threadGet).not.toHaveBeenCalled();
    untouched();
  });

  it('refuses an archived mock with mocks.archived', async () => {
    mock = { ...mock, status: 'ARCHIVED', approvedVersion: 2 };

    expect(await refusal(approve(3))).toEqual({ status: 409, prefix: 'mocks.archived' });
    expect(await refusal(withdraw())).toEqual({ status: 409, prefix: 'mocks.archived' });
    untouched();
  });

  it('refuses a version the mock does not have with mocks.versionNotFound', async () => {
    expect(await refusal(approve(9))).toEqual({ status: 404, prefix: 'mocks.versionNotFound' });
    untouched();
  });

  it('refuses an expired version with mocks.versionExpired', async () => {
    expect(await refusal(approve(1))).toEqual({ status: 410, prefix: 'mocks.versionExpired' });
    untouched();
  });

  it('withdraw clears the approval, audits and publishes', async () => {
    await approve(2);

    await withdraw();

    expect(mock).toMatchObject({ approvedVersion: null, approvedAt: null, approvedByType: null, approvedById: null });
    expect(entries).toEqual([entry('approved inbox-row v2'), entry('withdrew approval of inbox-row v2')]);
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it('refuses to withdraw with nothing approved with mocks.notApproved', async () => {
    expect(await refusal(withdraw())).toEqual({ status: 409, prefix: 'mocks.notApproved' });
    untouched();
  });

  describe('expected version of a withdrawal', () => {
    it('withdraws the version the caller saw', async () => {
      await approve(2);

      await svc.withdrawApproval(USER, 'project-1', 'mock-1', true, 2);

      expect(mock.approvedVersion).toBeNull();
    });

    it('refuses with mocks.approvalChanged when another version is approved by then', async () => {
      mock = { ...mock, approvedVersion: 3 };

      expect(await refusal(svc.withdrawApproval(USER, 'project-1', 'mock-1', true, 2)))
        .toEqual({ status: 409, prefix: 'mocks.approvalChanged' });
      untouched();
    });
  });

  describe('the precheck before a request is opened', () => {
    const canApprove = (n = 2, canAny = true) => svc.assertCanApprove(USER, 'project-1', 'mock-1', n, canAny);
    const canWithdraw = (canAny = true) => svc.assertCanWithdraw(USER, 'project-1', 'mock-1', canAny);

    it('writes, audits and publishes nothing, and answers the approved version of a withdrawal', async () => {
      await expect(canApprove()).resolves.toBeUndefined();
      mock = { ...mock, approvedVersion: 3 };

      await expect(canWithdraw()).resolves.toBe(3);
      untouched();
    });

    it('refuses what the write would refuse', async () => {
      expect(await refusal(svc.assertCanApprove(USER, 'project-2', 'mock-1', 2, true))).toEqual({ status: 404, prefix: 'mocks.notFound' });
      expect(await refusal(svc.assertCanWithdraw(USER, 'project-1', 'absent', true))).toEqual({ status: 404, prefix: 'mocks.notFound' });
      expect(await refusal(canApprove(9))).toEqual({ status: 404, prefix: 'mocks.versionNotFound' });
      expect(await refusal(canApprove(1))).toEqual({ status: 410, prefix: 'mocks.versionExpired' });
      expect(await refusal(canWithdraw())).toEqual({ status: 409, prefix: 'mocks.notApproved' });
      mock = { ...mock, status: 'ARCHIVED', approvedVersion: 2 };
      expect(await refusal(canApprove())).toEqual({ status: 409, prefix: 'mocks.archived' });
      expect(await refusal(canWithdraw())).toEqual({ status: 409, prefix: 'mocks.archived' });
      untouched();
    });

    it('forbids an own-row holder on the thread of another person', async () => {
      threadGet.mockResolvedValue({ createdById: 'user-mei', createdByType: 'USER' });

      await expect(canApprove(2, false)).rejects.toBeInstanceOf(ForbiddenAppException);
      await expect(canWithdraw(false)).rejects.toBeInstanceOf(ForbiddenAppException);
    });
  });

  describe('without the any-row key', () => {
    it('lets the creator of the thread approve and withdraw', async () => {
      await approve(2, false);
      await withdraw(false);

      expect(entries).toHaveLength(2);
      expect(threadGet).toHaveBeenCalledWith({ kind: 'project', projectId: 'project-1' }, 'thread-1');
    });

    it('reads a thread without a creator type as a user thread', async () => {
      threadGet.mockResolvedValue({ createdById: USER.id });

      await approve(2, false);

      expect(mock.approvedVersion).toBe(2);
    });

    it.each([
      ['another creator', { createdById: 'user-mei', createdByType: 'USER' }],
      ['the same id of another type', { createdById: USER.id, createdByType: 'AGENT' }],
      ['no thread', null],
    ])('forbids a thread of %s', async (_label, thread) => {
      threadGet.mockResolvedValue(thread);

      await expect(approve(2, false)).rejects.toBeInstanceOf(ForbiddenAppException);
      await expect(withdraw(false)).rejects.toBeInstanceOf(ForbiddenAppException);
      untouched();
    });

    it('forbids before saying anything about the mock', async () => {
      threadGet.mockResolvedValue({ createdById: 'user-mei', createdByType: 'USER' });
      mock = { ...mock, status: 'ARCHIVED' };

      await expect(approve(9, false)).rejects.toBeInstanceOf(ForbiddenAppException);
    });
  });
});
