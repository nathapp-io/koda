import { Inject, Injectable } from '@nestjs/common';
import { NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import type { Readable } from 'node:stream';
import { CHAT_THREAD_REPOSITORY, type ChatThreadRepository } from '../threads/domain/chat-thread.domain';
import type { MockCommentDto, MockCommentPrincipalDto } from './dto/mock-comment.dto';
import type { MockDto, MockListDto } from './dto/mock.dto';
import { MockCommentsService, type CommentActor, type CommentCounts, type CommentView } from './mock-comments.service';
import type { MockListQuery } from './mock-list-query';
import { MockException } from './mock.exception';
import { projectMockScope, threadScopeOf, type MockScope } from './mock-scope';
import { MocksService, type MockSummary, type VersionSummary } from './mocks.service';

/** A version path parameter: digits only, and a positive 32-bit integer once read. */
const VERSION_PATH = /^[1-9][0-9]{0,9}$/;
const MAX_VERSION = 2_147_483_647;

/** The name of a user or agent that no longer exists. */
const UNKNOWN_NAME = 'Unknown';

type MockWithVersions = MockSummary & { versions: VersionSummary[] };

/** The bytes of one version, with the file name they download as. */
export interface MockContent {
  fileName: string;
  bytes: number;
  body: Readable;
}

/**
 * The HTTP reads of mocks and their comments, and the choke point every HTTP route passes before it reads or writes a
 * mock: a mock is visible when its thread is visible in the scope of the door it is asked through, as a thread image
 * is.
 */
@Injectable()
export class MockReadService {
  constructor(
    private readonly mocks: MocksService,
    private readonly comments: MockCommentsService,
    @Inject(CHAT_THREAD_REPOSITORY) private readonly threads: Pick<ChatThreadRepository, 'get' | 'hasOpenMessage'>,
  ) {}

  async listForThread(scope: MockScope, threadId: string): Promise<MockDto[]> {
    const thread = await this.findThread(scope, threadId);
    if (!thread) throw new NotFoundAppException({}, 'threads.notFound');
    const mocks = await this.mocks.listForThread(scope, threadId);
    const counts = await this.comments.counts(scope, mocks.map((mock) => mock.id));
    const names = await this.approverNames(mocks);
    return mocks.map((mock) => toDto(mock, counts.get(mock.id), { status: thread.status, turnOpen: false }, names));
  }

  /**
   * The project list holds the mocks of every REPO and PROJECT thread of the project, all of which the project scope
   * shows. The query leaves workspace threads out, so there is no thread to check one by one.
   */
  async listForProject(projectId: string, { filter, page, limit }: MockListQuery): Promise<MockListDto> {
    const { rows, total } = await this.mocks.listForProject(projectId, filter, (page - 1) * limit, limit);
    const counts = await this.comments.counts(projectMockScope(projectId), rows.map((row) => row.id));
    const items = rows.map((row) => ({
      id: row.id,
      title: row.title,
      slug: row.slug,
      status: row.status,
      latestVersion: row.latestVersion,
      approvedVersion: row.approvedVersion,
      threadId: row.threadId,
      threadTitle: row.threadTitle,
      ticketId: row.ticketId,
      ticketRef: row.ticketRef,
      openComments: counts.get(row.id)?.open ?? 0,
      updatedAt: row.updatedAt,
    }));
    return { items, total, page, limit };
  }

  async get(scope: MockScope, mockId: string): Promise<MockDto> {
    const { mock, thread } = await this.requireVisible(scope, mockId);
    const counts = await this.comments.counts(scope, [mockId]);
    const facts = { status: thread.status, turnOpen: await this.threads.hasOpenMessage(mock.threadId) };
    return toDto(mock, counts.get(mockId), facts, await this.approverNames([mock]));
  }

  async readContent(scope: MockScope, mockId: string, rawVersion: string): Promise<MockContent> {
    const version = Number(rawVersion);
    if (!VERSION_PATH.test(rawVersion) || version > MAX_VERSION) {
      throw new ValidationAppException({ reason: 'version' }, 'mocks.input');
    }
    const { slug } = (await this.requireVisible(scope, mockId)).mock;
    const { bytes, body } = await this.mocks.readContent(scope, mockId, version);
    // The slug is [a-z0-9-] only, so the file name needs no escaping in a header.
    return { fileName: `${slug}-v${version}.html`, bytes, body };
  }

  async listComments(scope: MockScope, mockId: string): Promise<MockCommentDto[]> {
    await this.requireVisible(scope, mockId);
    return this.presentComments(await this.comments.list(scope, mockId));
  }

  /** The thread read rule, before anything is written to a mock's comments. */
  async requireVisibleMock(scope: MockScope, mockId: string): Promise<void> {
    await this.requireVisible(scope, mockId);
  }

  async presentComment(view: CommentView): Promise<MockCommentDto> {
    const [comment] = await this.presentComments([view]);
    return comment;
  }

  /** Names every author and resolver of the answer in one read. */
  private async presentComments(views: readonly CommentView[]): Promise<MockCommentDto[]> {
    const ids = views
      .flatMap((view) => [view, ...view.replies])
      .flatMap(({ author, resolvedBy }) => (resolvedBy ? [author.id, resolvedBy.id] : [author.id]));
    const names = await this.comments.principalNames(ids);
    return views.map((view) => toCommentDto(view, names));
  }

  /** Names every approver of the answer in one read. */
  private async approverNames(mocks: readonly MockSummary[]): Promise<ReadonlyMap<string, string>> {
    const ids = mocks.flatMap(({ approvedBy }) => (approvedBy ? [approvedBy.id] : []));
    return ids.length === 0 ? new Map() : this.comments.principalNames(ids);
  }

  /** The mock and its thread, when the scope's door reaches them; else the answer of a mock that does not exist. */
  async requireVisible(scope: MockScope, mockId: string) {
    const mock: MockWithVersions = await this.mocks.get(scope, mockId);
    // A hidden thread answers as a missing mock, so the id says nothing about the thread.
    const thread = await this.findThread(scope, mock.threadId);
    if (!thread) throw new MockException(404, 'mocks.notFound');
    return { mock, thread };
  }

  private findThread(scope: MockScope, threadId: string) {
    return this.threads.get(threadScopeOf(scope), threadId);
  }
}

function toDto(
  { versions, approvedBy, ...mock }: MockWithVersions,
  counts: CommentCounts | undefined,
  thread: { status: string; turnOpen: boolean },
  names: ReadonlyMap<string, string>,
): MockDto {
  return {
    ...mock,
    approvedBy: approvedBy && { ...approvedBy, name: names.get(approvedBy.id) ?? UNKNOWN_NAME },
    versions: versions.map(({ jobId: _jobId, ...version }) => version),
    openComments: counts?.open ?? 0,
    unsentComments: counts?.unsent ?? 0,
    threadArchived: thread.status === 'ARCHIVED',
    threadTurnOpen: thread.turnOpen,
  };
}

function toCommentDto(view: CommentView, names: ReadonlyMap<string, string>): MockCommentDto {
  const named = ({ type, id }: CommentActor): MockCommentPrincipalDto => ({ type, id, name: names.get(id) ?? UNKNOWN_NAME });
  return {
    ...view,
    author: named(view.author),
    resolvedBy: view.resolvedBy && named(view.resolvedBy),
    replies: view.replies.map((reply) => toCommentDto(reply, names)),
  };
}
