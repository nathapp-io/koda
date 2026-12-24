import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ThreadMockSet } from '@nathapp/fleet-protocol';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { isUniqueViolation } from '../../common/utils/prisma-errors';
import { ThreadEventBus } from '../../live/thread-event-bus';
import { ARTIFACT_STORE, ArtifactStore } from '../artifacts/artifact-store';
import { MOCK_COMMENT_REPOSITORY, type MockCommentRepository } from './mock-comment.repository';
import { mockSetOf } from './mock-set';
import { mocksForWorktree } from './mock-targets';
import { MOCK_LIMITS, applyMockEdits, checkMockHtml, mockSlug, prunableVersions, type MockEdit } from './mock-rules';
import { auditName, auditProjectId, mockInScope, mockKey, projectMockScope, type MockScope } from './mock-scope';
import { MockException } from './mock.exception';
import {
  MOCK_REPOSITORY,
  type MockListFilter,
  type MockListRow,
  type MockRecord,
  type MockRepository,
  type MockWithVersions,
} from './mock.repository';

export type Actor = { type: 'USER' | 'AGENT'; id: string };
export type CallRef = { threadId: string; projectId: string; jobId: string; toolCallId: string };
export type Published = { mockId: string; slug: string; version: number; bytes: number; outsideRefs: number; replayed: boolean };
export type MockSummary = {
  id: string; title: string; slug: string; status: string; latestVersion: number; threadId: string; ticketId: string | null; updatedAt: Date;
  approvedVersion: number | null; approvedAt: Date | null; approvedBy: Actor | null;
  targetRepoIds: string[];
};
export type VersionSummary = { version: number; bytes: number; note: string; jobId: string | null; toolCallId: string | null; createdAt: Date; expired: boolean };

/** Tries of one write before a lost race is reported to the caller. */
const MAX_ATTEMPTS = 5;

/** A checked document, ready to store. */
interface Draft {
  content: Buffer;
  sha256: string;
  outsideRefs: number;
  note: string;
}

/** The bytes one write has put, so a failed commit can remove them. */
interface PutObject {
  mockId: string;
  version: number;
  key: string;
}

/** An edit whose base was replaced by another version before it could be stored. */
class StaleBaseError extends Error {
  constructor() {
    super('mock changed while it was being edited');
  }
}

/**
 * Versioned HTML mocks: rows in `Mock` / `MockVersion`, bytes in the artifact store.
 *
 * A write is idempotent per (`jobId`, `toolCallId`). It takes the version number under a lock on the
 * `Mock` row, puts the bytes before that transaction commits, and removes them when it does not: the
 * store holds no bytes no row names. The database's unique constraints are the final arbiter of the
 * slug and of the replay key, so a lost race is simply tried again.
 */
@Injectable()
export class MocksService {
  private readonly logger = new Logger(MocksService.name);

  constructor(
    @Inject(MOCK_REPOSITORY) private readonly mocks: MockRepository,
    @Inject(ARTIFACT_STORE) private readonly store: ArtifactStore,
    @Inject(AuditRecorder) private readonly audit: Pick<AuditRecorder, 'audited'>,
    private readonly threadEvents: ThreadEventBus,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    @Inject(MOCK_COMMENT_REPOSITORY) private readonly comments: Pick<MockCommentRepository, 'findProtectedVersions'>,
  ) {}

  async publish(actor: Actor, call: CallRef, input: { title: string; html: string; mockId?: string; note?: string }): Promise<Published> {
    return this.once(call, async () => {
      const draft = toDraft(input.html, input.note);
      const target = input.mockId
        ? () => this.lockWritable(call, input.mockId)
        : () => this.createMock(actor, call, input.title);
      return this.write(actor, call, draft, target);
    });
  }

  async edit(actor: Actor, call: CallRef, input: { mockId: string; edits: MockEdit[]; note?: string }): Promise<Published> {
    return this.once(call, async () => {
      const base = await this.assertWritable(call, await this.mocks.findById(input.mockId));
      // `assertWritable` has resolved the mock: it is one of the calling thread.
      const html = await textOf((await this.openVersion(base.id, base.latestVersion)).body);
      const edited = applyMockEdits(html, input.edits);
      if (edited.ok === false) {
        throw new MockException(400, 'mocks.editFailed', { index: edited.index, reason: edited.reason });
      }
      return this.write(actor, call, toDraft(edited.html, input.note), async () => {
        const mock = await this.lockWritable(call, base.id);
        if (mock.latestVersion !== base.latestVersion) throw new StaleBaseError();
        return mock;
      });
    });
  }

  async listForThread(scope: MockScope, threadId: string): Promise<(MockSummary & { versions: VersionSummary[] })[]> {
    return (await this.mocks.listByThread(scope, threadId)).map(toView);
  }

  /** A page of the mocks of every thread of the project, most recently updated first, and how many match. */
  async listForProject(projectId: string, filter: MockListFilter, skip: number, take: number): Promise<{ rows: MockListRow[]; total: number }> {
    return this.mocks.listByProject(projectId, filter, skip, take);
  }

  /** mock-publish: what a publish writes into the thread's worktree of `repoId`. The caller has checked access. */
  async publishSet(threadId: string, repoId: string): Promise<ThreadMockSet> {
    const live = await this.mocks.listLiveWorktrees(threadId);
    return mockSetOf(mocksForWorktree(await this.mocks.listApproved(threadId), { repoId }, live));
  }

  async get(scope: MockScope, mockId: string): Promise<MockSummary & { versions: VersionSummary[] }> {
    const mock = await this.mocks.findWithVersions(mockId);
    if (!mock || !(await mockInScope(this.mocks, scope, mock))) throw new MockException(404, 'mocks.notFound');
    return toView(mock);
  }

  async readHtml(scope: MockScope, mockId: string, version?: number): Promise<{ version: number; html: string }> {
    const wanted = version ?? (await this.requireMock(scope, mockId)).latestVersion;
    const { body } = await this.readContent(scope, mockId, wanted);
    return { version: wanted, html: await textOf(body) };
  }

  async readContent(scope: MockScope, mockId: string, version: number): Promise<{ bytes: number; body: Readable }> {
    await this.requireMock(scope, mockId);
    return this.openVersion(mockId, version);
  }

  /** The bytes of one version, for a caller that has resolved the mock by a rule of its own. */
  async openVersion(mockId: string, version: number): Promise<{ bytes: number; body: Readable }> {
    const row = await this.mocks.findVersion(mockId, version);
    if (!row) throw new MockException(404, 'mocks.notFound');
    if (row.expiredAt !== null) throw new MockException(410, 'mocks.versionExpired');
    try {
      return { bytes: row.bytes, body: await this.store.get(row.storageKey) };
    } catch (error) {
      // Retention deletes the object before it marks the row, so a read in between finds no bytes.
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') throw new MockException(410, 'mocks.versionExpired');
      throw error;
    }
  }

  /** Runs one write, answering the stored version when this tool call already made one. */
  private async once(call: CallRef, attempt: () => Promise<Published>): Promise<Published> {
    for (let tries = 1; ; tries += 1) {
      const stored = await this.mocks.findReplay(call.jobId, call.toolCallId);
      if (stored) return { ...stored, outsideRefs: 0, replayed: true };
      try {
        return await attempt();
      } catch (error) {
        const lostRace = error instanceof StaleBaseError
          || isUniqueViolation(error, 'slug')
          || isUniqueViolation(error, 'toolCallId');
        if (!lostRace || tries >= MAX_ATTEMPTS) throw error;
      }
    }
  }

  private async write(actor: Actor, call: CallRef, draft: Draft, target: () => Promise<MockRecord>): Promise<Published> {
    const bytes = draft.content.byteLength;
    let put: PutObject | null = null;
    let published: Published;
    try {
      ({ published } = await this.audit.audited(
        async () => {
          const mock = await target();
          const scope = await this.doorOf(call);
          const version = mock.latestVersion + 1;
          const key = `mocks/${mock.id}/${version}`;
          await this.store.put(key, Readable.from(draft.content), { maxBytes: MOCK_LIMITS.maxBytes, expectedSha256: draft.sha256 });
          put = { mockId: mock.id, version, key };
          await this.mocks.addVersion({
            mockId: mock.id, version, storageKey: key, bytes, sha256: draft.sha256, note: draft.note,
            jobId: call.jobId, toolCallId: call.toolCallId, createdByType: actor.type, createdById: actor.id,
          });
          await this.mocks.setLatestVersion(mock.id, version);
          const result = { mockId: mock.id, slug: mock.slug, version, bytes, outsideRefs: draft.outsideRefs, replayed: false };
          return { published: result, scope, mock };
        },
        ({ published: result, scope, mock }) => ({
          key: mockKey(scope, 'create'),
          resourceType: 'mock',
          resourceId: result.mockId,
          projectId: auditProjectId(scope, mock),
          summary: `published ${auditName(scope, mock)} v${result.version}, ${result.bytes} bytes`,
        }),
      ));
    } catch (error) {
      if (put) await this.discard(put);
      throw error;
    }
    await this.prune(published.mockId);
    this.threadEvents.publish({ id: randomUUID(), threadId: call.threadId, type: 'thread', at: new Date().toISOString() });
    return published;
  }

  private async createMock(actor: Actor, call: CallRef, title: string): Promise<MockRecord> {
    const thread = await this.mocks.findThread(call.projectId, call.threadId);
    if (!thread) throw new MockException(404, 'mocks.notFound');
    if ((await this.mocks.countActive(call.threadId)) >= MOCK_LIMITS.activePerThread) {
      throw new MockException(409, 'mocks.tooMany');
    }
    return this.mocks.create({
      projectId: call.projectId,
      threadId: call.threadId,
      ticketId: thread.ticketId,
      title,
      slug: await this.freeSlug(call.threadId, mockSlug(title)),
      createdByType: actor.type,
      createdById: actor.id,
    });
  }

  /** `base`, else the first of `base-2`, `base-3`, ... the thread does not use, no longer than `base` may be. */
  private async freeSlug(threadId: string, base: string): Promise<string> {
    // Room for the suffix of any thread under the active limit, archived mocks included.
    const stem = base.slice(0, 55);
    const taken = new Set(await this.mocks.findSlugs(threadId, stem));
    let slug = base;
    for (let n = 2; taken.has(slug); n += 1) {
      const suffix = `-${n}`;
      slug = `${base.slice(0, 60 - suffix.length).replace(/-$/, '')}${suffix}`;
    }
    return slug;
  }

  /** Decided on an unlocked read first, so a mock the call may not write is never locked; then again under the lock. */
  private async lockWritable(call: CallRef, mockId: string): Promise<MockRecord> {
    await this.assertWritable(call, await this.mocks.findById(mockId));
    return this.assertWritable(call, await this.mocks.lockById(mockId));
  }

  private async assertWritable(call: CallRef, mock: MockRecord | null): Promise<MockRecord> {
    if (!mock || mock.projectId !== call.projectId) throw new MockException(404, 'mocks.notFound');
    if (mock.threadId !== call.threadId) {
      // A project's members share its threads' mocks. A workspace thread's mock exists for no other thread, and a
      // workspace thread has no mock but its own.
      if (await this.isWorkspaceThread(mock.threadId) || await this.isWorkspaceThread(call.threadId)) {
        throw new MockException(404, 'mocks.notFound');
      }
      throw new MockException(409, 'mocks.notThisThread');
    }
    if (mock.status === 'ARCHIVED') throw new MockException(409, 'mocks.archived');
    return mock;
  }

  /** A thread that is not found counts as one, so nothing is told about its mocks. */
  private async isWorkspaceThread(threadId: string): Promise<boolean> {
    const thread = await this.mocks.findThreadDoor(threadId);
    return !thread || thread.kind === 'WORKSPACE';
  }

  /** The door the calling thread writes through, read from the thread itself; it decides how the write is audited. */
  private async doorOf({ threadId, projectId }: CallRef): Promise<MockScope> {
    const thread = await this.mocks.findThreadDoor(threadId);
    if (!thread) throw new MockException(404, 'mocks.notFound');
    return thread.kind === 'WORKSPACE' ? { kind: 'workspace', userId: thread.createdById } : projectMockScope(projectId);
  }

  private async requireMock(scope: MockScope, mockId: string): Promise<MockRecord> {
    const mock = await this.mocks.findById(mockId);
    if (!mock || !(await mockInScope(this.mocks, scope, mock))) throw new MockException(404, 'mocks.notFound');
    return mock;
  }

  /**
   * Removes the bytes of a write that did not commit. The failed transaction has released its lock, so
   * another writer may own the key by now: it is deleted only under a fresh lock, when no row names it.
   * Best-effort, so the write's own error is the one the caller sees.
   */
  private async discard({ mockId, version, key }: PutObject): Promise<void> {
    try {
      await this.txManager.run(async () => {
        await this.mocks.lockById(mockId);
        if (!(await this.mocks.findVersion(mockId, version))) await this.store.delete(key);
      });
    } catch (error) {
      this.logger.warn(`Left the bytes of an unstored mock version at ${key}: ${messageOf(error)}`);
    }
  }

  /**
   * Expires the versions beyond the kept ones, sparing the approved one and those with an open comment. The protected
   * versions are read and the others expired under the mock's row lock, which a new comment takes too, so none can land on a version
   * between the two. The object goes before the row is marked, so a failed delete is retried by the next write; the
   * new version is already stored, so nothing here fails it.
   */
  private async prune(mockId: string): Promise<void> {
    try {
      // A first look without the lock: most writes have nothing to prune.
      if ((await this.mocks.findUnexpired(mockId)).length <= MOCK_LIMITS.versionsKept) return;
      await this.txManager.run(() => this.pruneLocked(mockId));
    } catch (error) {
      this.logger.warn(`Could not prune the old versions of mock ${mockId}: ${messageOf(error)}`);
    }
  }

  /** Call inside a transaction. */
  private async pruneLocked(mockId: string): Promise<void> {
    const mock = await this.mocks.lockById(mockId);
    if (!mock) return;
    const unexpired = await this.mocks.findUnexpired(mockId);
    const commented = await this.comments.findProtectedVersions(mockId);
    const protectedVersions = new Set(mock.approvedVersion === null ? commented : [...commented, mock.approvedVersion]);
    for (const old of prunableVersions(unexpired, MOCK_LIMITS.versionsKept, protectedVersions)) {
      await this.store.delete(old.storageKey);
      await this.mocks.markExpired(old.id, new Date());
    }
  }
}

async function textOf(body: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString('utf8');
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toDraft(html: string, note: string | undefined): Draft {
  const check = checkMockHtml(html);
  if (check.ok === false) throw new MockException(400, 'mocks.invalidHtml', { reason: check.reason });
  const content = Buffer.from(html, 'utf8');
  return { content, sha256: createHash('sha256').update(content).digest('hex'), outsideRefs: check.outsideRefs, note: note ?? '' };
}

function approverOf({ approvedByType, approvedById }: MockRecord): Actor | null {
  return approvedById === null ? null : { type: approvedByType as Actor['type'], id: approvedById };
}

function toView(mock: MockWithVersions): MockSummary & { versions: VersionSummary[] } {
  return {
    id: mock.id,
    title: mock.title,
    slug: mock.slug,
    status: mock.status,
    latestVersion: mock.latestVersion,
    threadId: mock.threadId,
    ticketId: mock.ticketId,
    updatedAt: mock.updatedAt,
    approvedVersion: mock.approvedVersion,
    approvedAt: mock.approvedAt,
    approvedBy: approverOf(mock),
    targetRepoIds: mock.targetRepoIds,
    versions: mock.versions.map((v) => ({
      version: v.version,
      bytes: v.bytes,
      note: v.note,
      jobId: v.jobId,
      toolCallId: v.toolCallId,
      createdAt: v.createdAt,
      expired: v.expiredAt !== null,
    })),
  };
}
