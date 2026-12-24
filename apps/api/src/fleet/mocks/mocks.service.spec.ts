import { Readable } from 'node:stream';
import type { ITransactionManager } from '@nathapp/nestjs-data';
import type { AuditRecorder } from '../../audit/audit-recorder.service';
import type { ThreadEventBus } from '../../live/thread-event-bus';
import type { ArtifactStore } from '../artifacts/artifact-store';
import { MOCK_LIMITS } from './mock-rules';
import type { MockRecord, MockRepository, MockVersionRecord } from './mock.repository';
import { MockException } from './mock.exception';
import { MocksService, type CallRef } from './mocks.service';
import { EMPTY_MOCK_SET_SHA256, mockSetOf } from './mock-set';
import { Prisma } from '../../generated/prisma/client';
import { projectMockScope, type MockScope } from './mock-scope';
import type { Mock } from 'vitest';

const HTML = '<!doctype html><html><body><p>one</p></body></html>';
const PROJECT = projectMockScope('project-1');
const OTHER_PROJECT = projectMockScope('project-2');
const ACTOR = { type: 'AGENT', id: 'agent-1' } as const;

const call = (toolCallId: string, over: Partial<CallRef> = {}): CallRef => ({
  threadId: 'thread-1', projectId: 'project-1', jobId: 'job-1', toolCallId, ...over,
});

interface State {
  mocks: readonly MockRecord[];
  versions: readonly MockVersionRecord[];
}

/** In-memory repository whose state `audited` can snapshot and restore, standing in for a rollback. */
class FakeMocks implements MockRepository {
  state: State = { mocks: [], versions: [] };
  /** Every worktree of the thread; one with `removedAt` set is a removed one. */
  liveWorktrees: { repoId: string; latestSpecUiImpact: string | null; removedAt?: Date | null }[] = [{ repoId: 'repo-web', latestSpecUiImpact: null }];
  private nextId = 0;

  async findThread(projectId: string, threadId: string) {
    return projectId === 'project-1' ? { ticketId: threadId === 'thread-1' ? 'ticket-9' : null } : null;
  }
  async findThreadDoor() {
    return { kind: 'PROJECT', createdById: 'user-kl' };
  }
  async countActive(threadId: string) {
    return this.state.mocks.filter((m) => m.threadId === threadId && m.status === 'ACTIVE').length;
  }
  async findSlugs(threadId: string, prefix: string) {
    return this.state.mocks.filter((m) => m.threadId === threadId && m.slug.startsWith(prefix)).map((m) => m.slug);
  }
  async create(row: Parameters<MockRepository['create']>[0]) {
    this.nextId += 1;
    const mock: MockRecord = {
      ...row, id: `mock-${this.nextId}`, status: 'ACTIVE', latestVersion: 0, updatedAt: new Date(),
      approvedVersion: null, approvedAt: null, approvedByType: null, approvedById: null, targetRepoIds: [],
    };
    this.state = { ...this.state, mocks: [...this.state.mocks, mock] };
    return mock;
  }
  async findById(mockId: string) {
    return this.state.mocks.find((m) => m.id === mockId) ?? null;
  }
  async lockById(mockId: string) {
    return this.findById(mockId);
  }
  async addVersion(row: Parameters<MockRepository['addVersion']>[0]) {
    const version: MockVersionRecord = { ...row, id: `${row.mockId}-v${row.version}`, createdAt: new Date(), expiredAt: null };
    this.state = { ...this.state, versions: [...this.state.versions, version] };
  }
  async setLatestVersion(mockId: string, latestVersion: number) {
    this.state = { ...this.state, mocks: this.state.mocks.map((m) => (m.id === mockId ? { ...m, latestVersion } : m)) };
  }
  async findReplay(jobId: string, toolCallId: string) {
    const version = this.state.versions.find((v) => v.jobId === jobId && v.toolCallId === toolCallId);
    if (!version) return null;
    const mock = await this.findById(version.mockId);
    return { mockId: mock.id, slug: mock.slug, version: version.version, bytes: version.bytes };
  }
  async findVersion(mockId: string, version: number) {
    return this.state.versions.find((v) => v.mockId === mockId && v.version === version) ?? null;
  }
  async findWithVersions(mockId: string) {
    const mock = await this.findById(mockId);
    return mock && this.withVersions(mock);
  }
  async listByThread(scope: MockScope, threadId: string) {
    return this.state.mocks
      .filter((m) => scope.kind === 'project' && m.projectId === scope.projectId && m.threadId === threadId)
      .map((m) => this.withVersions(m));
  }
  async listApproved(threadId: string) {
    return this.state.mocks
      .filter((m) => m.threadId === threadId && m.status === 'ACTIVE' && m.approvedVersion !== null)
      .flatMap((m) => this.state.versions
        .filter((v) => v.mockId === m.id && v.version === m.approvedVersion && v.expiredAt === null)
        .map((v) => ({ id: m.id, slug: m.slug, version: v.version, sha256: v.sha256, bytes: v.bytes, targetRepoIds: m.targetRepoIds })));
  }
  async listWorktrees() {
    return this.liveWorktrees.map((worktree) => ({ removedAt: null, ...worktree }));
  }
  async findUnexpired(mockId: string) {
    return this.newestFirst(mockId).filter((v) => v.expiredAt === null);
  }
  async markExpired(versionId: string, expiredAt: Date) {
    this.state = { ...this.state, versions: this.state.versions.map((v) => (v.id === versionId ? { ...v, expiredAt } : v)) };
  }

  async setApproval(mockId: string, approval: Parameters<MockRepository['setApproval']>[1]) {
    this.update(mockId, {
      approvedVersion: approval?.version ?? null,
      approvedAt: approval?.at ?? null,
      approvedByType: approval?.byType ?? null,
      approvedById: approval?.byId ?? null,
    });
  }
  async setTitle(mockId: string, title: string) {
    this.update(mockId, { title });
  }
  async setTargets(mockId: string, targetRepoIds: string[]) {
    this.update(mockId, { targetRepoIds });
  }
  async setStatus(mockId: string, status: 'ACTIVE' | 'ARCHIVED') {
    this.update(mockId, { status });
  }
  async findStorageKeys(mockId: string) {
    return (await this.findUnexpired(mockId)).map((v) => v.storageKey);
  }
  async delete(mockId: string) {
    this.state = {
      mocks: this.state.mocks.filter((m) => m.id !== mockId),
      versions: this.state.versions.filter((v) => v.mockId !== mockId),
    };
  }
  async listByProject(): Promise<never> {
    throw new Error('not used by MocksService');
  }

  private update(mockId: string, changes: Partial<MockRecord>) {
    this.state = { ...this.state, mocks: this.state.mocks.map((m) => (m.id === mockId ? { ...m, ...changes } : m)) };
  }
  private newestFirst(mockId: string) {
    return this.state.versions.filter((v) => v.mockId === mockId).sort((a, b) => b.version - a.version);
  }
  private withVersions(mock: MockRecord) {
    return { ...mock, versions: this.newestFirst(mock.id) };
  }
}

describe('MocksService', () => {
  let repo: FakeMocks;
  let files: Map<string, Buffer>;
  let store: { put: ReturnType<typeof vi.fn>; get: Mock<(key: string) => Promise<Readable>>; delete: ReturnType<typeof vi.fn>; stat: ReturnType<typeof vi.fn> };
  let audited: ReturnType<typeof vi.fn>;
  let entries: unknown[];
  let publish: ReturnType<typeof vi.fn>;
  /** The versions that carry an open comment. */
  let commented: number[];
  /** Whether the open transaction holds a mock's row lock, as the pruning steps find it. */
  let held: boolean;
  let steps: [string, boolean][];
  let svc: MocksService;

  beforeEach(() => {
    repo = new FakeMocks();
    files = new Map();
    entries = [];
    commented = [];
    held = false;
    steps = [];
    const lockById = repo.lockById.bind(repo);
    vi.spyOn(repo, 'lockById').mockImplementation(async (id: string) => {
      held = true;
      return lockById(id);
    });
    store = {
      put: vi.fn(async (key: string, source: Readable) => {
        const chunks: Buffer[] = [];
        for await (const chunk of source) chunks.push(Buffer.from(chunk as Buffer));
        files.set(key, Buffer.concat(chunks));
        return { sizeBytes: files.get(key).byteLength, sha256: '' };
      }),
      get: vi.fn(async (key: string) => Readable.from([files.get(key)])),
      delete: vi.fn(async (key: string) => { files.delete(key); }),
      stat: vi.fn(async () => null),
    };
    audited = vi.fn(async (fn: () => Promise<unknown>, entriesOf: (result: unknown) => unknown) => {
      const before = repo.state;
      try {
        const result = await fn();
        entries.push(entriesOf(result));
        return result;
      } catch (error) {
        repo.state = before;
        throw error;
      } finally {
        held = false;
      }
    });
    publish = vi.fn();
    svc = new MocksService(
      repo,
      store as unknown as ArtifactStore,
      { audited } as unknown as AuditRecorder,
      { publish } as unknown as ThreadEventBus,
      // The end of a transaction releases its lock.
      { run: async (fn: () => Promise<unknown>) => {
        try {
          return await fn();
        } finally {
          held = false;
        }
      } } as unknown as ITransactionManager,
      { findProtectedVersions: async () => {
        steps.push(['read protected', held]);
        return commented;
      } },
    );
  });

  const seed = (toolCallId = 'seed') => svc.publish(ACTOR, call(toolCallId), { title: 'Inbox row', html: HTML });

  const refusal = async (promise: Promise<unknown>) => {
    const error = await promise.then(() => null, (e: unknown) => e as MockException);
    expect(error).toBeInstanceOf(MockException);
    return { status: error.getStatus(), prefix: error.prefix, data: error.args };
  };

  it('publishes version 1 of a new mock with the thread ticket copied', async () => {
    const published = await seed();

    expect(published).toEqual({ mockId: 'mock-1', slug: 'inbox-row', version: 1, bytes: Buffer.byteLength(HTML), outsideRefs: 0, replayed: false });
    expect(repo.state.mocks[0]).toMatchObject({ ticketId: 'ticket-9', latestVersion: 1, createdById: 'agent-1', createdByType: 'AGENT' });
    expect(files.get('mocks/mock-1/1').toString('utf8')).toBe(HTML);
    expect(entries).toEqual([{
      key: 'mock.create', resourceType: 'mock', resourceId: 'mock-1', projectId: 'project-1',
      summary: `published inbox-row v1, ${Buffer.byteLength(HTML)} bytes`,
    }]);
  });

  it('gives a second mock of the same title the slug inbox-row-2', async () => {
    await seed('a');
    expect((await seed('b')).slug).toBe('inbox-row-2');
    expect((await seed('c')).slug).toBe('inbox-row-3');
  });

  it('retries with the next slug when the unique constraint refuses the one chosen', async () => {
    const create = repo.create.bind(repo);
    vi.spyOn(repo, 'create').mockImplementationOnce(async () => { throw uniqueViolation('Mock_threadId_slug_key'); }).mockImplementation(create);
    // The write that won the race holds 'inbox-row' by the time the second try looks.
    vi.spyOn(repo, 'findSlugs').mockResolvedValueOnce([]).mockResolvedValue(['inbox-row']);

    await expect(seed()).resolves.toMatchObject({ slug: 'inbox-row-2', version: 1 });
    expect(repo.state.mocks.map((mock) => mock.slug)).toEqual(['inbox-row-2']);
  });

  it('publishes the next version when mockId names a mock of this thread', async () => {
    const { mockId } = await seed('a');

    const next = await svc.publish(ACTOR, call('b'), { title: 'Ignored', html: HTML, mockId, note: 'tweak' });

    expect(next).toMatchObject({ mockId, slug: 'inbox-row', version: 2 });
    expect(repo.state.mocks).toHaveLength(1);
    expect(repo.state.mocks[0].title).toBe('Inbox row');
    expect((await svc.get(PROJECT, mockId)).versions.map((v) => [v.version, v.note])).toEqual([[2, 'tweak'], [1, '']]);
  });

  it('refuses a mockId of another thread with mocks.notThisThread', async () => {
    const { mockId } = await seed('a');

    expect(await refusal(svc.publish(ACTOR, call('b', { threadId: 'thread-2' }), { title: 'x', html: HTML, mockId })))
      .toMatchObject({ status: 409, prefix: 'mocks.notThisThread' });
  });

  describe('a workspace thread', () => {
    const doors = (workspaceThreads: readonly string[]) =>
      vi.spyOn(repo, 'findThreadDoor').mockImplementation(async (threadId?: string) => ({
        kind: workspaceThreads.includes(threadId ?? '') ? 'WORKSPACE' : 'PROJECT', createdById: 'user-kl',
      }));

    it('audits a publish and an edit under the workspace key, with no project and by the mock id', async () => {
      doors(['thread-1']);
      const { mockId } = await seed('a');
      await svc.edit(ACTOR, call('b'), { mockId, edits: [{ oldText: '</html>', newText: ' </html>' }] });

      expect(entries).toHaveLength(2);
      for (const entry of entries) {
        expect(entry).toMatchObject({ key: 'mock.workspace.create', resourceId: mockId, projectId: null });
        expect((entry as { summary: string }).summary).toContain(mockId);
        expect((entry as { summary: string }).summary).not.toContain('inbox-row');
      }
    });

    it('answers another thread\'s mock as missing, without locking it', async () => {
      const { mockId } = await seed('a');
      doors(['thread-2']);
      vi.mocked(repo.lockById).mockClear();

      expect(await refusal(svc.publish(ACTOR, call('b', { threadId: 'thread-2' }), { title: 'x', html: HTML, mockId })))
        .toMatchObject({ status: 404, prefix: 'mocks.notFound' });
      expect(await refusal(svc.edit(ACTOR, call('c', { threadId: 'thread-2' }), { mockId, edits: [{ oldText: 'a', newText: 'b' }] })))
        .toMatchObject({ status: 404, prefix: 'mocks.notFound' });
      expect(repo.lockById).not.toHaveBeenCalled();
    });
  });

  it('refuses a mockId of another project with mocks.notFound', async () => {
    const { mockId } = await seed('a');

    expect(await refusal(svc.publish(ACTOR, call('b', { projectId: 'project-2' }), { title: 'x', html: HTML, mockId })))
      .toMatchObject({ status: 404, prefix: 'mocks.notFound' });
  });

  it('refuses an ARCHIVED mock with mocks.archived', async () => {
    const { mockId } = await seed('a');
    repo.state = { ...repo.state, mocks: repo.state.mocks.map((m) => ({ ...m, status: 'ARCHIVED' })) };

    expect(await refusal(svc.publish(ACTOR, call('b'), { title: 'x', html: HTML, mockId })))
      .toMatchObject({ status: 409, prefix: 'mocks.archived' });
  });

  it('refuses the 201st ACTIVE mock of a thread with mocks.tooMany', async () => {
    vi.spyOn(repo, 'countActive').mockResolvedValue(MOCK_LIMITS.activePerThread);

    expect(await refusal(seed())).toMatchObject({ status: 409, prefix: 'mocks.tooMany' });
    expect(store.put).not.toHaveBeenCalled();
  });

  it('refuses a non-document with mocks.invalidHtml and stores no bytes', async () => {
    expect(await refusal(svc.publish(ACTOR, call('a'), { title: 'x', html: '<p>no doctype</p>' })))
      .toMatchObject({ status: 400, prefix: 'mocks.invalidHtml', data: { reason: 'not_html' } });
    expect(store.put).not.toHaveBeenCalled();
  });

  it('edit stores the patched document as the next version', async () => {
    const { mockId } = await seed('a');

    const edited = await svc.edit(ACTOR, call('b'), { mockId, edits: [{ oldText: 'one', newText: 'two' }] });

    expect(edited).toMatchObject({ mockId, version: 2, replayed: false });
    expect(await svc.readHtml(PROJECT, mockId)).toEqual({ version: 2, html: HTML.replace('one', 'two') });
    expect(await svc.readHtml(PROJECT, mockId, 1)).toEqual({ version: 1, html: HTML });
  });

  it('edit answers a replay without applying the edits again', async () => {
    const { mockId } = await seed('a');
    const input = { mockId, edits: [{ oldText: 'one', newText: 'two' }] };
    await svc.edit(ACTOR, call('b'), input);

    expect(await svc.edit(ACTOR, call('b'), input)).toMatchObject({ version: 2, replayed: true });
  });

  it('edit applies to the newer base when another version lands after it read', async () => {
    const { mockId } = await seed('a');
    const get = store.get.getMockImplementation();
    store.get.mockImplementationOnce(async (key: string) => {
      const body = await get(key);
      await svc.publish(ACTOR, call('other'), { title: 'x', html: HTML.replace('<p>', '<p class="n">'), mockId });
      return body;
    });

    const edited = await svc.edit(ACTOR, call('b'), { mockId, edits: [{ oldText: 'one', newText: 'two' }] });

    expect(edited.version).toBe(3);
    expect((await svc.readHtml(PROJECT, mockId)).html).toBe(HTML.replace('<p>', '<p class="n">').replace('one', 'two'));
  });

  it('edit that does not apply throws mocks.editFailed { index, reason } and stores nothing', async () => {
    const { mockId } = await seed('a');
    store.put.mockClear();

    expect(await refusal(svc.edit(ACTOR, call('b'), { mockId, edits: [{ oldText: 'absent', newText: 'x' }] })))
      .toMatchObject({ status: 400, prefix: 'mocks.editFailed', data: { index: 0, reason: 'not_found' } });
    expect(store.put).not.toHaveBeenCalled();
  });

  it('edit of a mock whose latest version expired throws mocks.versionExpired', async () => {
    const { mockId } = await seed('a');
    await repo.markExpired(`${mockId}-v1`, new Date());

    expect(await refusal(svc.edit(ACTOR, call('b'), { mockId, edits: [{ oldText: 'one', newText: 'two' }] })))
      .toMatchObject({ status: 410, prefix: 'mocks.versionExpired' });
  });

  it('answers the stored version again for the same (jobId, toolCallId), replayed: true', async () => {
    const first = await seed('a');
    store.put.mockClear();
    publish.mockClear();

    const again = await svc.publish(ACTOR, call('a'), { title: 'Other', html: 'not even html' });

    expect(again).toEqual({ ...first, outsideRefs: 0, replayed: true });
    expect(store.put).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(entries).toHaveLength(1);
  });

  it('deletes the bytes it stored when the row insert fails', async () => {
    const failure = new Error('insert failed');
    vi.spyOn(repo, 'addVersion').mockRejectedValue(failure);

    await expect(seed()).rejects.toBe(failure);

    expect(store.delete).toHaveBeenCalledWith('mocks/mock-1/1');
    expect(files.size).toBe(0);
    expect(publish).not.toHaveBeenCalled();
  });

  it('keeps the bytes of a key that a committed row names', async () => {
    const failure = new Error('commit outcome unknown');
    audited.mockImplementationOnce(async (fn: () => Promise<unknown>) => {
      await fn();
      throw failure;
    });

    await expect(seed()).rejects.toBe(failure);

    expect(files.has('mocks/mock-1/1')).toBe(true);
  });

  it('expires the oldest version when the 51st is stored', async () => {
    const { mockId } = await seed('v1');
    for (let n = 2; n <= MOCK_LIMITS.versionsKept; n += 1) await svc.publish(ACTOR, call(`v${n}`), { title: 'x', html: HTML, mockId });
    expect(store.delete).not.toHaveBeenCalled();

    await svc.publish(ACTOR, call('v51'), { title: 'x', html: HTML, mockId });

    expect(store.delete).toHaveBeenCalledTimes(1);
    expect(store.delete).toHaveBeenCalledWith(`mocks/${mockId}/1`);
    const { versions } = await svc.get(PROJECT, mockId);
    expect(versions.filter((v) => v.expired).map((v) => v.version)).toEqual([1]);
  });

  /** A mock holding as many versions as are kept, so the next one has to push one out. */
  const fill = async () => {
    const { mockId } = await seed('v1');
    for (let n = 2; n <= MOCK_LIMITS.versionsKept; n += 1) await svc.publish(ACTOR, call(`v${n}`), { title: 'x', html: HTML, mockId });
    return mockId;
  };
  const expiredOf = async (mockId: string) =>
    (await svc.get(PROJECT, mockId)).versions.filter((v) => v.expired).map((v) => v.version);

  it('does not prune a version that carries an open comment and prunes the next oldest instead', async () => {
    const mockId = await fill();
    commented = [1];

    await svc.publish(ACTOR, call('v51'), { title: 'x', html: HTML, mockId });

    expect(store.delete.mock.calls).toEqual([[`mocks/${mockId}/2`]]);
    expect(await expiredOf(mockId)).toEqual([2]);
  });

  it('does not prune the approved version and prunes the next oldest instead', async () => {
    const mockId = await fill();
    await repo.setApproval(mockId, { version: 1, byType: 'USER', byId: 'user-1', at: new Date() });

    await svc.publish(ACTOR, call('v51'), { title: 'x', html: HTML, mockId });

    expect(store.delete.mock.calls).toEqual([[`mocks/${mockId}/2`]]);
    expect(await expiredOf(mockId)).toEqual([2]);
  });

  it('spares both the approved version and one with an open comment', async () => {
    const mockId = await fill();
    await repo.setApproval(mockId, { version: 1, byType: 'USER', byId: 'user-1', at: new Date() });
    commented = [2];

    await svc.publish(ACTOR, call('v51'), { title: 'x', html: HTML, mockId });

    expect(await expiredOf(mockId)).toEqual([3]);
  });

  it('prunes nothing when every older version carries an open comment', async () => {
    const mockId = await fill();
    commented = Array.from({ length: MOCK_LIMITS.versionsKept }, (_, index) => index + 1);

    await expect(svc.publish(ACTOR, call('v51'), { title: 'x', html: HTML, mockId })).resolves.toMatchObject({ version: 51 });

    expect(store.delete).not.toHaveBeenCalled();
    expect(await expiredOf(mockId)).toEqual([]);
  });

  it('reads the protected versions and expires one while it holds the mock lock', async () => {
    const mockId = await fill();
    const markExpired = repo.markExpired.bind(repo);
    vi.spyOn(repo, 'markExpired').mockImplementation(async (versionId, at) => {
      steps.push(['expire', held]);
      return markExpired(versionId, at);
    });
    store.delete.mockImplementation(async () => { steps.push(['delete bytes', held]); });

    await svc.publish(ACTOR, call('v51'), { title: 'x', html: HTML, mockId });

    expect(steps).toEqual([['read protected', true], ['delete bytes', true], ['expire', true]]);
    expect(held).toBe(false);
  });

  it('still publishes when pruning cannot take the mock lock, and leaves it for the next publish', async () => {
    const mockId = await fill();
    const lockById = vi.mocked(repo.lockById).getMockImplementation();
    // The write takes the lock first; the second time is pruning's.
    vi.mocked(repo.lockById)
      .mockImplementationOnce(lockById)
      .mockImplementationOnce(async () => { throw new Error('lock timeout'); });

    await expect(svc.publish(ACTOR, call('v51'), { title: 'x', html: HTML, mockId })).resolves.toMatchObject({ version: 51 });
    expect(store.delete).not.toHaveBeenCalled();

    await svc.publish(ACTOR, call('v52'), { title: 'x', html: HTML, mockId });
    expect(await expiredOf(mockId)).toEqual([2, 1]);
  });

  it('readContent throws mocks.versionExpired for an expired version and mocks.notFound for another project', async () => {
    const { mockId } = await seed('a');
    expect((await svc.readContent(PROJECT, mockId, 1)).bytes).toBe(Buffer.byteLength(HTML));

    expect(await refusal(svc.readContent(OTHER_PROJECT, mockId, 1))).toMatchObject({ prefix: 'mocks.notFound' });
    expect(await refusal(svc.readContent(PROJECT, mockId, 7))).toMatchObject({ prefix: 'mocks.notFound' });
    expect(await refusal(svc.readContent(PROJECT, 'nope', 1))).toMatchObject({ prefix: 'mocks.notFound' });
    expect(await refusal(svc.get(OTHER_PROJECT, mockId))).toMatchObject({ prefix: 'mocks.notFound' });

    await repo.markExpired(`${mockId}-v1`, new Date());
    expect(await refusal(svc.readContent(PROJECT, mockId, 1))).toMatchObject({ status: 410, prefix: 'mocks.versionExpired' });
  });

  it('answers mocks.versionExpired when the bytes are already gone', async () => {
    const { mockId } = await seed('a');
    store.get.mockRejectedValue(Object.assign(new Error('gone'), { code: 'ENOENT' }));

    expect(await refusal(svc.readContent(PROJECT, mockId, 1))).toMatchObject({ prefix: 'mocks.versionExpired' });
  });

  it('lists a thread mocks with their versions', async () => {
    await seed('a');

    expect(await svc.listForThread(PROJECT, 'thread-1')).toEqual([{
      id: 'mock-1', title: 'Inbox row', slug: 'inbox-row', status: 'ACTIVE', latestVersion: 1, threadId: 'thread-1', ticketId: 'ticket-9',
      updatedAt: expect.any(Date),
      approvedVersion: null, approvedAt: null, approvedBy: null, targetRepoIds: [],
      versions: [{ version: 1, bytes: Buffer.byteLength(HTML), note: '', jobId: 'job-1', toolCallId: 'a', createdAt: expect.any(Date), expired: false }],
    }]);
    expect(await svc.listForThread(OTHER_PROJECT, 'thread-1')).toEqual([]);
  });

  it('publishes one thread event per stored version', async () => {
    const { mockId } = await seed('a');
    await svc.publish(ACTOR, call('b'), { title: 'x', html: HTML, mockId });
    await svc.publish(ACTOR, call('b'), { title: 'x', html: HTML, mockId });

    expect(publish.mock.calls.map(([event]) => [event.type, event.threadId])).toEqual([['thread', 'thread-1'], ['thread', 'thread-1']]);
  });

  it('mock-publish: answers the approved versions of a thread as one digested set', async () => {
    const { mockId } = await seed('set-1');
    await svc.publish(ACTOR, call('set-2'), { title: 'Draft only', html: HTML });
    await repo.setApproval(mockId, { version: 1, byType: 'USER', byId: 'u1', at: new Date() });

    const set = await svc.publishSet('thread-1', 'repo-web');

    expect(set).toEqual(mockSetOf(await repo.listApproved('thread-1')));
    expect(set.mocks).toMatchObject([{ id: mockId, version: 1 }]);
  });

  it('leaves out of a worktree set a mock aimed at another repository', async () => {
    const { mockId } = await seed('aimed-1');
    await repo.setApproval(mockId, { version: 1, byType: 'USER', byId: 'u1', at: new Date() });
    repo.liveWorktrees = [{ repoId: 'repo-web', latestSpecUiImpact: null }, { repoId: 'repo-api', latestSpecUiImpact: null }];
    await repo.setTargets(mockId, ['repo-api']);

    expect((await svc.publishSet('thread-1', 'repo-web')).sha256).toBe(EMPTY_MOCK_SET_SHA256);
    expect((await svc.publishSet('thread-1', 'repo-api')).mocks).toMatchObject([{ id: mockId }]);
  });

  it('gives a live worktree nothing of a mock that was for a removed one, whose say still counts', async () => {
    const { mockId } = await seed('removed-1');
    await repo.setApproval(mockId, { version: 1, byType: 'USER', byId: 'u1', at: new Date() });
    repo.liveWorktrees = [
      { repoId: 'repo-web', latestSpecUiImpact: 'none' },
      { repoId: 'repo-api', latestSpecUiImpact: 'changes', removedAt: new Date(0) },
    ];

    expect((await svc.publishSet('thread-1', 'repo-web')).sha256).toBe(EMPTY_MOCK_SET_SHA256);
    expect((await svc.publishSet('thread-1', 'repo-api')).sha256).toBe(EMPTY_MOCK_SET_SHA256);
  });
});

function uniqueViolation(index: string): Error {
  return new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test', meta: { target: index } });
}
