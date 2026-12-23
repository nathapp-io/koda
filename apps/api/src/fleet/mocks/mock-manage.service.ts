import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { ForbiddenAppException } from '@nathapp/nestjs-common';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { ThreadEventBus } from '../../live/thread-event-bus';
import { AfterCommitService } from '../../permissions/after-commit.service';
import { CHAT_THREAD_REPOSITORY, type ChatThreadRepository } from '../threads/domain/chat-thread.domain';
import { MockException } from './mock.exception';
import { MOCK_REPOSITORY, type MockRecord, type MockRepository } from './mock.repository';
import type { Actor } from './mocks.service';

/** What a change did, for the audit entry and the live event written for it. */
interface Outcome {
  threadId: string;
  /** Null when nothing changed. */
  summary: string | null;
}

/**
 * The changes a person or an agent makes to a stored mock. Each runs in one transaction that takes the mock's row
 * lock first, which pruning takes too, so a version cannot expire between being checked and being approved.
 *
 * `canAny` says the caller holds the any-row key; without it only the creator of the mock's thread may change it.
 */
@Injectable()
export class MockManageService {
  constructor(
    @Inject(MOCK_REPOSITORY) private readonly mocks: MockRepository,
    @Inject(AuditRecorder) private readonly audit: Pick<AuditRecorder, 'audited'>,
    private readonly threadEvents: ThreadEventBus,
    @Inject(CHAT_THREAD_REPOSITORY) private readonly threads: Pick<ChatThreadRepository, 'get'>,
    private readonly afterCommit: AfterCommitService,
  ) {}

  async approve(actor: Actor, projectId: string, mockId: string, version: number, canAny: boolean): Promise<void> {
    await this.change(actor, projectId, mockId, canAny, async (mock) => {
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
    await this.change(actor, projectId, mockId, canAny, async (mock) => {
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
    await this.writable(actor, projectId, await this.mocks.findById(mockId), canAny);
    await this.assertApprovable(mockId, version);
  }

  /** As `assertCanApprove`, for `withdrawApproval`; answers the approved version the caller is withdrawing. */
  async assertCanWithdraw(actor: Actor, projectId: string, mockId: string, canAny: boolean): Promise<number> {
    return withdrawableVersion(await this.writable(actor, projectId, await this.mocks.findById(mockId), canAny));
  }

  /** Runs `apply` on the locked, writable mock; it answers the audit summary, or null when it changed nothing. */
  private async change(
    actor: Actor,
    projectId: string,
    mockId: string,
    canAny: boolean,
    apply: (mock: MockRecord) => Promise<string | null>,
  ): Promise<void> {
    const { threadId, summary } = await this.audit.audited(
      async (): Promise<Outcome> => {
        const mock = await this.writable(actor, projectId, await this.mocks.lockById(mockId), canAny);
        return { threadId: mock.threadId, summary: await apply(mock) };
      },
      (outcome) => (outcome.summary === null
        ? []
        : { key: 'mock.approve', resourceType: 'mock', resourceId: mockId, projectId, summary: outcome.summary }),
    );
    if (summary !== null) await this.announce(threadId);
  }

  /** The mock the caller may change the approval of, else the refusal. */
  private async writable(actor: Actor, projectId: string, mock: MockRecord | null, canAny: boolean): Promise<MockRecord> {
    if (!mock || mock.projectId !== projectId) throw new MockException(404, 'mocks.notFound');
    // Before any other refusal, so a caller who may not change the mock learns nothing of its state.
    if (!canAny) await this.assertOwner(actor, mock);
    if (mock.status === 'ARCHIVED') throw new MockException(409, 'mocks.archived');
    return mock;
  }

  private async assertApprovable(mockId: string, version: number): Promise<void> {
    const row = await this.mocks.findVersion(mockId, version);
    if (!row) throw new MockException(404, 'mocks.versionNotFound');
    if (row.expiredAt !== null) throw new MockException(410, 'mocks.versionExpired');
  }

  private async assertOwner(actor: Actor, mock: MockRecord): Promise<void> {
    const thread = await this.threads.get({ kind: 'project', projectId: mock.projectId }, mock.threadId);
    if (!thread || thread.createdById !== actor.id || (thread.createdByType ?? 'USER') !== actor.type) {
      throw new ForbiddenAppException({}, 'permissions');
    }
  }

  /** The content-free thread event, held until the commit when the caller's transaction is still open. */
  private async announce(threadId: string): Promise<void> {
    const publish = async () => {
      this.threadEvents.publish({ id: randomUUID(), threadId, type: 'thread', at: new Date().toISOString() });
    };
    if (!this.afterCommit.defer(publish)) await publish();
  }
}

function withdrawableVersion({ approvedVersion }: MockRecord, expectedVersion?: number): number {
  if (approvedVersion === null) throw new MockException(409, 'mocks.notApproved');
  if (expectedVersion !== undefined && approvedVersion !== expectedVersion) {
    throw new MockException(409, 'mocks.approvalChanged');
  }
  return approvedVersion;
}
