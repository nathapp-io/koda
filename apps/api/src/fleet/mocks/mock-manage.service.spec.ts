import { Logger } from '@nestjs/common';
import { ForbiddenAppException } from '@nathapp/nestjs-common';
import type { AuditRecorder } from '../../audit/audit-recorder.service';
import type { ThreadEventBus } from '../../live/thread-event-bus';
import { AfterCommitService } from '../../permissions/after-commit.service';
import type { ArtifactStore } from '../artifacts/artifact-store';
import type { ChatThreadRepository } from '../threads/domain/chat-thread.domain';
import { MOCK_LIMITS } from './mock-rules';
import { MockManageService } from './mock-manage.service';
import { MockException } from './mock.exception';
import type { MockApproval, MockRecord, MockRepository, MockVersionRecord } from './mock.repository';
import { projectMockScope } from './mock-scope';
import type { Mock } from 'vitest';

const USER = { type: 'USER', id: 'user-kl' } as const;
const AGENT = { type: 'AGENT', id: 'agent-1' } as const;

const MOCK: MockRecord = {
  id: 'mock-1', projectId: 'project-1', threadId: 'thread-1', ticketId: null, title: 'Inbox row', slug: 'inbox-row',
  createdByType: 'AGENT', createdById: 'agent-1', status: 'ACTIVE', latestVersion: 3, updatedAt: new Date(),
  approvedVersion: null, approvedAt: null, approvedByType: null, approvedById: null, targetRepoIds: [],
};

const version = (n: number, expiredAt: Date | null = null): MockVersionRecord => ({
  id: `mock-1-v${n}`, mockId: 'mock-1', version: n, storageKey: `mocks/mock-1/${n}`, bytes: 1, sha256: 'x', note: '',
  jobId: null, toolCallId: null, createdByType: 'AGENT', createdById: 'agent-1', createdAt: new Date(), expiredAt,
});

const PROJECT = projectMockScope('project-1');
const OTHER_PROJECT = projectMockScope('project-2');

describe('MockManageService', () => {
  let mock: MockRecord;
  let versions: MockVersionRecord[];
  let setApproval: Mock<MockRepository['setApproval']>;
  let entries: unknown[];
  let publish: ReturnType<typeof vi.fn>;
  let threadGet: ReturnType<typeof vi.fn>;
  let afterCommit: AfterCommitService;
  let inTransaction: boolean;
  /** Whether each event was published while the service's own transaction was open. */
  let publishedInside: boolean[];
  /** The order of the row delete, the commit and the object deletes. */
  let steps: string[];
  let storeDelete: ReturnType<typeof vi.fn>;
  let activeCount: number;
  let liveRepoIds: string[];
  let deleted: boolean;
  let warn: ReturnType<typeof vi.spyOn>;
  let svc: MockManageService;
  let threadDoor: { kind: string; createdById: string };

  beforeEach(() => {
    mock = { ...MOCK };
    versions = [version(1, new Date()), version(2), version(3)];
    entries = [];
    inTransaction = false;
    publishedInside = [];
    steps = [];
    activeCount = 0;
    liveRepoIds = ['repo-web', 'repo-api'];
    deleted = false;
    warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    storeDelete = vi.fn(async (key: string) => { steps.push(`object ${key}`); });
    setApproval = vi.fn(async (_id: string, approval: MockApproval | null) => {
      mock = {
        ...mock,
        approvedVersion: approval?.version ?? null,
        approvedAt: approval?.at ?? null,
        approvedByType: approval?.byType ?? null,
        approvedById: approval?.byId ?? null,
      };
    });
    const mocks: Pick<MockRepository,
    'findById' | 'findThreadDoor' | 'lockById' | 'findVersion' | 'setApproval' | 'setTitle' | 'setStatus' | 'lockAndCountActive' | 'findStorageKeys' | 'delete' | 'listWorktrees' | 'setTargets'> = {
      findById: async (id) => (id === mock.id ? mock : null),
      findThreadDoor: async () => threadDoor,
      listWorktrees: async () => liveRepoIds.map((repoId) => ({ repoId, latestSpecUiImpact: null, removedAt: null })),
      setTargets: async (_id, targetRepoIds) => {
        expect(inTransaction).toBe(true);
        mock = { ...mock, targetRepoIds };
      },
      setTitle: async (_id, title) => { mock = { ...mock, title }; },
      setStatus: async (_id, status) => { mock = { ...mock, status }; },
      lockAndCountActive: async () => activeCount,
      findStorageKeys: async () => {
        expect(inTransaction).toBe(true);
        expect(deleted).toBe(false);
        return versions.filter((v) => v.expiredAt === null).map((v) => v.storageKey);
      },
      delete: async () => {
        expect(inTransaction).toBe(true);
        deleted = true;
        steps.push('rows');
      },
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
        steps.push('commit');
        return result;
      } finally {
        inTransaction = false;
      }
    };
    publish = vi.fn(() => { publishedInside.push(inTransaction); });
    threadGet = vi.fn(async () => ({ createdById: USER.id, createdByType: 'USER' }));
    threadDoor = { kind: 'PROJECT', createdById: USER.id };
    afterCommit = new AfterCommitService();
    svc = new MockManageService(
      mocks as MockRepository,
      { audited } as unknown as AuditRecorder,
      { publish } as unknown as ThreadEventBus,
      { get: threadGet } as unknown as ChatThreadRepository,
      afterCommit,
      { delete: storeDelete } as unknown as ArtifactStore,
    );
  });

  afterEach(() => { warn.mockRestore(); });

  const approve = (n = 2, canAny = true) => svc.approve(USER, 'project-1', 'mock-1', n, canAny);
  const withdraw = (canAny = true) => svc.withdrawApproval(USER, 'project-1', 'mock-1', canAny);

  describe('setTargets', () => {
    const setTargets = (repoIds: string[], canAny = true) => svc.setTargets(USER, 'project-1', 'mock-1', repoIds, canAny);
    const managed = (summary: string) =>
      ({ key: 'mock.manage', resourceType: 'mock', resourceId: 'mock-1', projectId: 'project-1', summary });
    const invalid = { status: 400, prefix: 'mocks.targetInvalid' };

    it('stores the list, audits the count and publishes the thread event', async () => {
      await setTargets(['repo-web']);

      expect(mock.targetRepoIds).toEqual(['repo-web']);
      expect(entries).toEqual([managed('set targets of inbox-row (1)')]);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publishedInside).toEqual([false]);
    });

    it('takes an empty list as the default again', async () => {
      mock = { ...mock, targetRepoIds: ['repo-web'] };

      await setTargets([]);

      expect(mock.targetRepoIds).toEqual([]);
      expect(entries).toEqual([managed('set targets of inbox-row (0)')]);
    });

    it('changes nothing for the list it already has, in any order', async () => {
      mock = { ...mock, targetRepoIds: ['repo-web', 'repo-api'] };

      await setTargets(['repo-api', 'repo-web']);

      expect(mock.targetRepoIds).toEqual(['repo-web', 'repo-api']);
      expect(entries).toEqual([]);
      expect(publish).not.toHaveBeenCalled();
    });

    it.each([
      ['a repository without a live worktree', ['repo-web', 'repo-gone']],
      ['a repeated id', ['repo-web', 'repo-web']],
      ['an empty id', ['']],
      ['an id over 200 characters', ['r'.repeat(201)]],
      ['more than 10 ids', Array.from({ length: 11 }, (_, i) => `repo-${i}`)],
    ])('refuses %s with mocks.targetInvalid', async (_name, repoIds) => {
      liveRepoIds = repoIds.filter((id) => id !== 'repo-gone');

      expect(await refusal(setTargets(repoIds))).toEqual(invalid);
      expect(mock.targetRepoIds).toEqual([]);
      untouched();
    });

    it('takes 10 ids', async () => {
      liveRepoIds = Array.from({ length: 10 }, (_, i) => `repo-${i}`);

      await setTargets(liveRepoIds);

      expect(mock.targetRepoIds).toEqual(liveRepoIds);
    });

    it('refuses an archived mock with mocks.archived', async () => {
      mock = { ...mock, status: 'ARCHIVED' };

      expect(await refusal(setTargets(['repo-web']))).toEqual({ status: 409, prefix: 'mocks.archived' });
      untouched();
    });

    it('lets only the creator of the thread change it without the any-row key', async () => {
      await setTargets(['repo-web'], false);
      threadGet.mockResolvedValue({ createdById: 'someone-else', createdByType: 'USER' });

      await expect(setTargets(['repo-api'], false)).rejects.toBeInstanceOf(ForbiddenAppException);
      expect(mock.targetRepoIds).toEqual(['repo-web']);
    });
  });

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

    it('refuses a withdrawal of a version other than the approved one, as the write does', async () => {
      mock = { ...mock, approvedVersion: 3 };
      const expecting = (version: number) => svc.assertCanWithdraw(USER, 'project-1', 'mock-1', true, version);

      expect(await refusal(expecting(2))).toEqual({ status: 409, prefix: 'mocks.approvalChanged' });
      await expect(expecting(3)).resolves.toBe(3);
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

  describe('managing a mock', () => {
    const manageEntry = (summary: string) =>
      ({ key: 'mock.manage', resourceType: 'mock', resourceId: 'mock-1', projectId: 'project-1', summary });
    const rename = (title = 'Sidebar', canAny = true) => svc.rename(USER, PROJECT, 'mock-1', title, canAny);
    const archive = (canAny = true) => svc.archive(USER, PROJECT, 'mock-1', canAny);
    const restore = (canAny = true) => svc.restore(USER, PROJECT, 'mock-1', canAny);
    const remove = (canAny = true) => svc.remove(USER, PROJECT, 'mock-1', canAny);
    const all = (canAny: boolean) => [() => rename('Sidebar', canAny), () => archive(canAny), () => restore(canAny), () => remove(canAny)];

    it('rename stores the cleaned title, keeps the slug, and audits the slug only', async () => {
      await rename('  Side\u202ebar  ');

      expect(mock).toMatchObject({ title: 'Sidebar', slug: 'inbox-row' });
      expect(entries).toEqual([manageEntry('renamed inbox-row')]);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publishedInside).toEqual([false]);
    });

    it.each(['', '   ', 'a'.repeat(121), 'a\nb', '\u200b\u202e', '\u200d'])('refuses the title %j with mocks.titleInvalid', async (title) => {
      expect(await refusal(rename(title))).toEqual({ status: 400, prefix: 'mocks.titleInvalid' });
      expect(mock.title).toBe('Inbox row');
      expect(entries).toEqual([]);
      expect(publish).not.toHaveBeenCalled();
    });

    it('renaming to the title the mock already has writes, audits and publishes nothing', async () => {
      const first = mock;

      await rename('  Inbox\u202e row  ');

      expect(mock).toBe(first);
      expect(entries).toEqual([]);
      expect(publish).not.toHaveBeenCalled();
    });

    it('refuses to rename an archived mock', async () => {
      mock = { ...mock, status: 'ARCHIVED' };

      expect(await refusal(rename())).toEqual({ status: 409, prefix: 'mocks.archived' });
      expect(entries).toEqual([]);
    });

    it('archive and restore change the status once and then do nothing', async () => {
      await archive();
      await archive();
      expect(mock.status).toBe('ARCHIVED');
      expect(entries).toEqual([manageEntry('archived inbox-row')]);

      await restore();
      await restore();
      expect(mock.status).toBe('ACTIVE');
      expect(entries).toEqual([manageEntry('archived inbox-row'), manageEntry('restored inbox-row')]);
      expect(publish).toHaveBeenCalledTimes(2);
    });

    it('refuses to restore into a thread at the limit of active mocks with mocks.tooMany', async () => {
      mock = { ...mock, status: 'ARCHIVED' };
      activeCount = MOCK_LIMITS.activePerThread;

      expect(await refusal(restore())).toEqual({ status: 409, prefix: 'mocks.tooMany' });
      expect(mock.status).toBe('ARCHIVED');

      activeCount -= 1;
      await restore();
      expect(mock.status).toBe('ACTIVE');
    });

    it.each(['ACTIVE', 'ARCHIVED'])('remove deletes the rows of an %s mock, then the stored objects after the commit', async (status) => {
      mock = { ...mock, status };

      await remove();

      expect(steps).toEqual(['rows', 'commit', 'object mocks/mock-1/2', 'object mocks/mock-1/3']);
      expect(entries).toEqual([manageEntry('deleted inbox-row (3 versions)')]);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publishedInside).toEqual([false]);
    });

    it('remove holds the object deletes until the commit of an outer owner, and drops them when it fails', async () => {
      await expect(afterCommit.scope(async () => {
        await remove();
        expect(storeDelete).not.toHaveBeenCalled();
        throw new Error('commit failed');
      })).rejects.toThrow('commit failed');
      expect(storeDelete).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();

      deleted = false;
      await afterCommit.scope(() => remove());
      expect(storeDelete).toHaveBeenCalledTimes(2);
      expect(publish).toHaveBeenCalledTimes(1);
    });

    it('logs an object it cannot delete by its key, goes on to the next and does not fail', async () => {
      storeDelete.mockRejectedValueOnce(new Error('disk gone'));

      await expect(remove()).resolves.toBeUndefined();

      expect(storeDelete).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('mocks/mock-1/2'));
      expect(publish).toHaveBeenCalledTimes(1);
    });

    it('says nothing about an object that is already gone', async () => {
      storeDelete.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));

      await remove();

      expect(warn).not.toHaveBeenCalled();
    });

    it('refuses a missing mock and a mock of another project', async () => {
      const notFound = { status: 404, prefix: 'mocks.notFound' };

      expect(await refusal(svc.rename(USER, OTHER_PROJECT, 'mock-1', 'x', false))).toEqual(notFound);
      expect(await refusal(svc.archive(USER, PROJECT, 'absent', false))).toEqual(notFound);
      expect(await refusal(svc.restore(USER, OTHER_PROJECT, 'mock-1', false))).toEqual(notFound);
      expect(await refusal(svc.remove(USER, OTHER_PROJECT, 'mock-1', false))).toEqual(notFound);
      expect(storeDelete).not.toHaveBeenCalled();
    });

    it('lets the creator of the thread manage without the any-row key', async () => {
      for (const act of all(false)) await act();

      expect(entries).toHaveLength(4);
    });

    it.each(['ACTIVE', 'ARCHIVED'])('forbids an own-row holder on the thread of another person (%s mock)', async (status) => {
      mock = { ...mock, status };
      threadGet.mockResolvedValue({ createdById: 'user-mei', createdByType: 'USER' });

      for (const act of all(false)) await expect(act()).rejects.toBeInstanceOf(ForbiddenAppException);

      expect(entries).toEqual([]);
      expect(storeDelete).not.toHaveBeenCalled();
      expect(mock).toMatchObject({ title: 'Inbox row', status });
    });
  });

  describe('through the workspace door', () => {
    const MINE = { kind: 'workspace', userId: USER.id } as const;

    beforeEach(() => { threadDoor = { kind: 'WORKSPACE', createdById: USER.id }; });

    it('treats the caller as the owner and records the change in no project\'s log', async () => {
      await svc.rename(USER, MINE, 'mock-1', 'Sidebar', false);

      expect(entries).toEqual([
        { key: 'mock.workspace.manage', resourceType: 'mock', resourceId: 'mock-1', projectId: null, summary: 'renamed mock-1' },
      ]);
      expect(threadGet).not.toHaveBeenCalled();
    });

    it('names the mock by its id in every summary: the slug is made from the title of a private mock', async () => {
      await svc.archive(USER, MINE, 'mock-1', false);
      await svc.restore(USER, MINE, 'mock-1', false);
      await svc.remove(USER, MINE, 'mock-1', false);

      const summaries = (entries as { summary: string }[]).map((entry) => entry.summary);
      expect(summaries).toEqual(['archived mock-1', 'restored mock-1', expect.stringMatching(/^deleted mock-1 \(\d+ versions\)$/)]);
    });

    it('is closed to the project door and to every other person, whatever they hold', async () => {
      const notFound = { status: 404, prefix: 'mocks.notFound' };

      for (const scope of [PROJECT, { kind: 'workspace', userId: 'user-other' } as const]) {
        expect(await refusal(svc.rename(USER, scope, 'mock-1', 'x', true))).toEqual(notFound);
        expect(await refusal(svc.archive(USER, scope, 'mock-1', true))).toEqual(notFound);
        expect(await refusal(svc.restore(USER, scope, 'mock-1', true))).toEqual(notFound);
        expect(await refusal(svc.remove(USER, scope, 'mock-1', true))).toEqual(notFound);
      }
      expect(await refusal(svc.approve(USER, 'project-1', 'mock-1', 2, true))).toEqual(notFound);
      expect(await refusal(svc.withdrawApproval(USER, 'project-1', 'mock-1', true))).toEqual(notFound);
      expect(await refusal(svc.setTargets(USER, 'project-1', 'mock-1', [], true))).toEqual(notFound);
      expect(entries).toEqual([]);
    });
  });
});
