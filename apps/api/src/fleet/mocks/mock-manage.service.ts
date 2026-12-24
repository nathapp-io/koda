import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ForbiddenAppException } from '@nathapp/nestjs-common';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { ThreadEventBus } from '../../live/thread-event-bus';
import { AfterCommitService, type AfterCommitTask } from '../../permissions/after-commit.service';
import { ARTIFACT_STORE, type ArtifactStore } from '../artifacts/artifact-store';
import { CHAT_THREAD_REPOSITORY, type ChatThreadRepository } from '../threads/domain/chat-thread.domain';
import { ownsMockThread } from './mock-owner';
import { MOCK_LIMITS, cleanMockTitle } from './mock-rules';
import { auditName, auditProjectId, mockInScope, mockKey, projectMockScope, type MockScope } from './mock-scope';
import { MAX_TARGET_REPOS, MAX_TARGET_REPO_ID } from './mock-targets';
import { MockException } from './mock.exception';
import { MOCK_REPOSITORY, type MockRecord, type MockRepository } from './mock.repository';
import type { Actor } from './mocks.service';

/** What a change did, for the audit entry and the live event written for it. */
interface Outcome {
  threadId: string;
  /** Null when nothing changed. */
  summary: string | null;
  /** The project whose audit log shows the change; null for a workspace mock. */
  projectId: string | null;
}

/** What a change is audited as, and whether it applies to an archived mock. */
interface ChangeRule {
  action: 'approve' | 'manage';
  onArchived: 'refuse' | 'apply';
}

const APPROVAL: ChangeRule = { action: 'approve', onArchived: 'refuse' };
const EDIT: ChangeRule = { action: 'manage', onArchived: 'refuse' };
const LIFECYCLE: ChangeRule = { action: 'manage', onArchived: 'apply' };

/**
 * The changes a person or an agent makes to a stored mock. Each runs in one transaction that takes the mock's row
 * lock first, which pruning and publishing take too, so a version cannot expire between being checked and being
 * approved, and none can be added to a mock while it is deleted.
 *
 * `canAny` says the caller holds the any-row key; without it only the creator of the mock's thread may change it.
 * Approval and targets exist for project mocks only, so those methods take a project id and have no scope to give.
 */
@Injectable()
export class MockManageService {
  private readonly logger = new Logger(MockManageService.name);

  constructor(
    @Inject(MOCK_REPOSITORY) private readonly mocks: MockRepository,
    @Inject(AuditRecorder) private readonly audit: Pick<AuditRecorder, 'audited'>,
    private readonly threadEvents: ThreadEventBus,
    @Inject(CHAT_THREAD_REPOSITORY) private readonly threads: Pick<ChatThreadRepository, 'get'>,
    private readonly afterCommit: AfterCommitService,
    @Inject(ARTIFACT_STORE) private readonly store: Pick<ArtifactStore, 'delete'>,
  ) {}

  async approve(actor: Actor, projectId: string, mockId: string, version: number, canAny: boolean): Promise<void> {
    await this.change(APPROVAL, actor, projectMockScope(projectId), mockId, canAny, async (mock) => {
      await this.assertApprovable(mockId, version);
      if (mock.approvedVersion === version) return null;
      await this.mocks.setApproval(mockId, { version, byType: actor.type, byId: actor.id, at: new Date() });
      return `approved ${mock.slug} v${version}`;
    });
  }

  /** `expectedVersion` is the approved version the caller saw; another one approved since then is not withdrawn. */
  async withdrawApproval(
    actor: Actor,
    projectId: string,
    mockId: string,
    canAny: boolean,
    expectedVersion?: number,
  ): Promise<void> {
    await this.change(APPROVAL, actor, projectMockScope(projectId), mockId, canAny, async (mock) => {
      const version = withdrawableVersion(mock, expectedVersion);
      await this.mocks.setApproval(mockId, null);
      return `withdrew approval of ${mock.slug} v${version}`;
    });
  }

  /**
   * The refusals of `approve`, read without a lock and writing nothing, so that no approval request is opened for a
   * change that cannot run. `approve` checks again when it runs.
   */
  async assertCanApprove(actor: Actor, projectId: string, mockId: string, version: number, canAny: boolean): Promise<void> {
    const mock = await this.accessible(actor, projectMockScope(projectId), await this.mocks.findById(mockId), canAny);
    assertNotArchived(mock);
    await this.assertApprovable(mockId, version);
  }

  /** As `assertCanApprove`, for `withdrawApproval`; answers the approved version the caller is withdrawing. */
  async assertCanWithdraw(
    actor: Actor,
    projectId: string,
    mockId: string,
    canAny: boolean,
    expectedVersion?: number,
  ): Promise<number> {
    const mock = await this.accessible(actor, projectMockScope(projectId), await this.mocks.findById(mockId), canAny);
    assertNotArchived(mock);
    return withdrawableVersion(mock, expectedVersion);
  }

  /** The slug stays, so links and file names made from it still hold. */
  async rename(actor: Actor, scope: MockScope, mockId: string, rawTitle: string, canAny: boolean): Promise<void> {
    await this.change(EDIT, actor, scope, mockId, canAny, async (mock) => {
      const cleaned = cleanMockTitle(rawTitle);
      if (cleaned.ok === false) throw new MockException(400, 'mocks.titleInvalid');
      if (cleaned.title === mock.title) return null;
      await this.mocks.setTitle(mockId, cleaned.title);
      return `renamed ${auditName(scope, mock)}`;
    });
  }

  /**
   * Aims the mock at repositories of its thread; an empty list puts it back on the default. The order of a list says
   * nothing, so the same repositories in another order change nothing.
   */
  async setTargets(actor: Actor, projectId: string, mockId: string, repoIds: string[], canAny: boolean): Promise<void> {
    await this.change(EDIT, actor, projectMockScope(projectId), mockId, canAny, async (mock) => {
      await this.assertTargets(mock.threadId, repoIds);
      if (sameIds(mock.targetRepoIds, repoIds)) return null;
      await this.mocks.setTargets(mockId, repoIds);
      return `set targets of ${mock.slug} (${repoIds.length})`;
    });
  }

  async archive(actor: Actor, scope: MockScope, mockId: string, canAny: boolean): Promise<void> {
    await this.change(LIFECYCLE, actor, scope, mockId, canAny, async (mock) => {
      if (mock.status === 'ARCHIVED') return null;
      await this.mocks.setStatus(mockId, 'ARCHIVED');
      return `archived ${auditName(scope, mock)}`;
    });
  }

  async restore(actor: Actor, scope: MockScope, mockId: string, canAny: boolean): Promise<void> {
    await this.change(LIFECYCLE, actor, scope, mockId, canAny, async (mock) => {
      if (mock.status === 'ACTIVE') return null;
      if ((await this.mocks.lockAndCountActive(mock.threadId)) >= MOCK_LIMITS.activePerThread) {
        throw new MockException(409, 'mocks.tooMany');
      }
      await this.mocks.setStatus(mockId, 'ACTIVE');
      return `restored ${auditName(scope, mock)}`;
    });
  }

  /**
   * Deletes the rows in the audited transaction, then the stored documents once it has committed: bytes go only when
   * no row can name them again. An object left behind is logged, not an error of the delete.
   */
  async remove(actor: Actor, scope: MockScope, mockId: string, canAny: boolean): Promise<void> {
    let keys: readonly string[] = [];
    await this.change(LIFECYCLE, actor, scope, mockId, canAny, async (mock) => {
      // Read under the lock and before the cascade takes the rows that name them.
      keys = await this.mocks.findStorageKeys(mockId);
      await this.mocks.delete(mockId);
      // A version row is never removed on its own, so the latest number is how many there were.
      return `deleted ${auditName(scope, mock)} (${mock.latestVersion} versions)`;
    });
    await this.onceCommitted(() => this.deleteObjects(keys));
  }

  /** Runs `apply` on the locked mock; it answers the audit summary, or null when it changed nothing. */
  private async change(
    rule: ChangeRule,
    actor: Actor,
    scope: MockScope,
    mockId: string,
    canAny: boolean,
    apply: (mock: MockRecord) => Promise<string | null>,
  ): Promise<void> {
    const key = rule.action === 'approve' ? 'mock.approve' : mockKey(scope, rule.action);
    const { threadId, summary } = await this.audit.audited(
      async (): Promise<Outcome> => {
        const mock = await this.accessible(actor, scope, await this.mocks.lockById(mockId), canAny);
        if (rule.onArchived === 'refuse') assertNotArchived(mock);
        return { threadId: mock.threadId, summary: await apply(mock), projectId: auditProjectId(scope) };
      },
      ({ summary: changed, projectId }) => (changed === null
        ? []
        : { key, resourceType: 'mock', resourceId: mockId, projectId, summary: changed }),
    );
    if (summary !== null) await this.announce(threadId);
  }

  /**
   * The mock the caller may change, else 404 or 403. Both come before any other refusal, so a caller who may not
   * change the mock learns nothing of its state.
   */
  private async accessible(actor: Actor, scope: MockScope, mock: MockRecord | null, canAny: boolean): Promise<MockRecord> {
    if (!mock || !(await mockInScope(this.mocks, scope, mock))) throw new MockException(404, 'mocks.notFound');
    if (!canAny && !(await ownsMockThread(this.threads, actor, mock, scope))) {
      throw new ForbiddenAppException({}, 'permissions');
    }
    return mock;
  }

  private async assertApprovable(mockId: string, version: number): Promise<void> {
    const row = await this.mocks.findVersion(mockId, version);
    if (!row) throw new MockException(404, 'mocks.versionNotFound');
    if (row.expiredAt !== null) throw new MockException(410, 'mocks.versionExpired');
  }

  /** Each target is the repository of a live worktree of the thread, named once. */
  private async assertTargets(threadId: string, repoIds: readonly string[]): Promise<void> {
    const wellFormed = repoIds.length <= MAX_TARGET_REPOS
      && new Set(repoIds).size === repoIds.length
      && repoIds.every((id) => id.length >= 1 && id.length <= MAX_TARGET_REPO_ID);
    if (!wellFormed) throw new MockException(400, 'mocks.targetInvalid');
    if (repoIds.length === 0) return;
    const live = new Set((await this.mocks.listWorktrees(threadId))
      .filter((worktree) => worktree.removedAt === null).map((worktree) => worktree.repoId));
    if (!repoIds.every((id) => live.has(id))) throw new MockException(400, 'mocks.targetInvalid');
  }

  private async deleteObjects(keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      try {
        await this.store.delete(key);
      } catch (error) {
        // An object that is already gone is what the delete was after.
        if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') continue;
        this.logger.warn(`Left the bytes of a deleted mock at ${key}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** The content-free thread event. */
  private async announce(threadId: string): Promise<void> {
    await this.onceCommitted(async () => {
      this.threadEvents.publish({ id: randomUUID(), threadId, type: 'thread', at: new Date().toISOString() });
    });
  }

  /** Runs `task` now, or holds it until the commit when the caller's transaction is still open. */
  private async onceCommitted(task: AfterCommitTask): Promise<void> {
    if (!this.afterCommit.defer(task)) await task();
  }
}

/** Whether two lists of distinct ids name the same ids. */
function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id) => b.includes(id));
}

function assertNotArchived(mock: MockRecord): void {
  if (mock.status === 'ARCHIVED') throw new MockException(409, 'mocks.archived');
}

function withdrawableVersion({ approvedVersion }: MockRecord, expectedVersion?: number): number {
  if (approvedVersion === null) throw new MockException(409, 'mocks.notApproved');
  if (expectedVersion !== undefined && approvedVersion !== expectedVersion) {
    throw new MockException(409, 'mocks.approvalChanged');
  }
  return approvedVersion;
}
