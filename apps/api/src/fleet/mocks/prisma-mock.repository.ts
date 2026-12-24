import { Injectable } from '@nestjs/common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import type { Mock as MockRow, MockVersion as MockVersionRow, Prisma, PrismaClient } from '../../generated/prisma/client';
import { readApprovedMocks } from './approved-mocks.queries';
import type {
  ApprovedMock,
  ThreadTargetWorktree,
  MockApproval,
  MockListFilter,
  MockListRow,
  MockRecord,
  MockRepository,
  MockVersionRecord,
  MockWithVersions,
  NewMock,
  NewMockVersion,
  StoredMockCall,
} from './mock.repository';
import type { MockScope } from './mock-scope';
import { OPEN } from './prisma-mock-comment.repository';

/** The threads a project door reaches. A workspace thread is stored under a home project and is not of it. */
const PROJECT_THREADS = { kind: { not: 'WORKSPACE' } };
const NEWEST_FIRST = { versions: { orderBy: { version: 'desc' as const } } };
const LAST_UPDATED_FIRST = [{ updatedAt: 'desc' as const }, { id: 'desc' as const }];
const WITH_THREAD = {
  thread: { select: { title: true, ticket: { select: { number: true, deletedAt: true, project: { select: { key: true } } } } } },
};

/** The `Mock` and `MockVersion` tables. Every statement joins the caller's `txManager.run` transaction. */
@Injectable()
export class PrismaMockRepository implements MockRepository {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  /** Transaction-scoped inside txManager.run (nestjs-prisma ALS proxy). */
  private get db() {
    return this.prisma.client;
  }

  async findThread(projectId: string, threadId: string): Promise<{ ticketId: string | null } | null> {
    return this.db.chatThread.findFirst({ where: { id: threadId, projectId }, select: { ticketId: true } });
  }

  async findThreadDoor(threadId: string): Promise<{ kind: string; createdById: string } | null> {
    return this.db.chatThread.findUnique({ where: { id: threadId }, select: { kind: true, createdById: true } });
  }

  async countActive(threadId: string): Promise<number> {
    return this.db.mock.count({ where: { threadId, status: 'ACTIVE' } });
  }

  async findSlugs(threadId: string, prefix: string): Promise<string[]> {
    const rows = await this.db.mock.findMany({ where: { threadId, slug: { startsWith: prefix } }, select: { slug: true } });
    return rows.map((row) => row.slug);
  }

  async create(row: NewMock): Promise<MockRecord> {
    return toMock(await this.db.mock.create({ data: { ...row } }));
  }

  async findById(mockId: string): Promise<MockRecord | null> {
    const row = await this.db.mock.findUnique({ where: { id: mockId } });
    return row === null ? null : toMock(row);
  }

  async lockById(mockId: string): Promise<MockRecord | null> {
    await this.db.$queryRaw`SELECT "id" FROM "Mock" WHERE "id" = ${mockId} FOR UPDATE`;
    // Read after the lock is granted, so it sees what the previous holder committed.
    return this.findById(mockId);
  }

  async addVersion(row: NewMockVersion): Promise<void> {
    await this.db.mockVersion.create({ data: { ...row } });
  }

  async setLatestVersion(mockId: string, version: number): Promise<void> {
    await this.db.mock.update({ where: { id: mockId }, data: { latestVersion: version } });
  }

  async findReplay(jobId: string, toolCallId: string): Promise<StoredMockCall | null> {
    const row = await this.db.mockVersion.findUnique({
      where: { jobId_toolCallId: { jobId, toolCallId } },
      include: { mock: { select: { slug: true } } },
    });
    return row === null ? null : { mockId: row.mockId, slug: row.mock.slug, version: row.version, bytes: row.bytes };
  }

  async listApproved(threadId: string): Promise<ApprovedMock[]> {
    const rows = await readApprovedMocks(this.db, [threadId]);
    return rows.map(({ id, slug, version, sha256, bytes, targetRepoIds }) => ({ id, slug, version, sha256, bytes, targetRepoIds }));
  }

  async listWorktrees(threadId: string): Promise<ThreadTargetWorktree[]> {
    return this.db.threadWorktree.findMany({
      where: { threadId },
      select: { repoId: true, latestSpecUiImpact: true, removedAt: true },
    });
  }

  async findVersion(mockId: string, version: number): Promise<MockVersionRecord | null> {
    const row = await this.db.mockVersion.findUnique({ where: { mockId_version: { mockId, version } } });
    return row === null ? null : toVersion(row);
  }

  async findWithVersions(mockId: string): Promise<MockWithVersions | null> {
    const row = await this.db.mock.findUnique({ where: { id: mockId }, include: NEWEST_FIRST });
    return row === null ? null : { ...toMock(row), versions: row.versions.map(toVersion) };
  }

  async listByThread(scope: MockScope, threadId: string): Promise<MockWithVersions[]> {
    const rows = await this.db.mock.findMany({
      where: { threadId, ...reachedBy(scope) },
      include: NEWEST_FIRST,
      orderBy: { updatedAt: 'desc' },
    });
    return rows.map((row) => ({ ...toMock(row), versions: row.versions.map(toVersion) }));
  }

  async findUnexpired(mockId: string): Promise<MockVersionRecord[]> {
    const rows = await this.db.mockVersion.findMany({
      where: { mockId, expiredAt: null },
      orderBy: { version: 'desc' },
    });
    return rows.map(toVersion);
  }

  async markExpired(versionId: string, at: Date): Promise<void> {
    await this.db.mockVersion.updateMany({ where: { id: versionId }, data: { expiredAt: at } });
  }

  async setApproval(mockId: string, approval: MockApproval | null): Promise<void> {
    await this.db.mock.update({
      where: { id: mockId },
      data: {
        approvedVersion: approval?.version ?? null,
        approvedAt: approval?.at ?? null,
        approvedByType: approval?.byType ?? null,
        approvedById: approval?.byId ?? null,
      },
    });
  }

  async setTitle(mockId: string, title: string): Promise<void> {
    await this.db.mock.update({ where: { id: mockId }, data: { title } });
  }

  async setTargets(mockId: string, targetRepoIds: string[]): Promise<void> {
    await this.db.mock.update({ where: { id: mockId }, data: { targetRepoIds } });
  }

  async setStatus(mockId: string, status: 'ACTIVE' | 'ARCHIVED'): Promise<void> {
    await this.db.mock.update({ where: { id: mockId }, data: { status } });
  }

  async findStorageKeys(mockId: string): Promise<string[]> {
    const rows = await this.db.mockVersion.findMany({ where: { mockId, expiredAt: null }, select: { storageKey: true } });
    return rows.map((row) => row.storageKey);
  }

  async delete(mockId: string): Promise<void> {
    await this.db.mock.delete({ where: { id: mockId } });
  }

  async listByProject(
    projectId: string,
    filter: MockListFilter,
    skip: number,
    take: number,
  ): Promise<{ rows: MockListRow[]; total: number }> {
    const where = listWhere(projectId, filter);
    const rows = await this.db.mock.findMany({ where, include: WITH_THREAD, orderBy: LAST_UPDATED_FIRST, skip, take });
    const total = await this.db.mock.count({ where });
    return { rows: rows.map(toListRow), total };
  }
}

/** The mocks a door reaches, as `mockInScope` judges one. */
function reachedBy(scope: MockScope): Prisma.MockWhereInput {
  return scope.kind === 'project'
    ? { projectId: scope.projectId, thread: PROJECT_THREADS }
    : { thread: { kind: 'WORKSPACE', createdById: scope.userId } };
}

function listWhere(projectId: string, { status, approved, openComments, ticketId, threadId }: MockListFilter): Prisma.MockWhereInput {
  return {
    projectId,
    thread: PROJECT_THREADS,
    ...(status === 'ALL' ? {} : { status }),
    ...(approved === undefined ? {} : { approvedVersion: approved ? { not: null } : null }),
    ...(openComments ? { comments: { some: OPEN } } : {}),
    ...(ticketId === undefined ? {} : { ticketId }),
    ...(threadId === undefined ? {} : { threadId }),
  };
}

type ListedRow = MockRow & {
  thread: { title: string; ticket: { number: number; deletedAt: Date | null; project: { key: string } } | null };
};

function toListRow({ thread, ...row }: ListedRow): MockListRow {
  const { ticket } = thread;
  return {
    ...toMock(row),
    threadTitle: thread.title,
    // A ticket is soft-deleted, so the link outlives it and reads as no ticket.
    ticketRef: ticket && ticket.deletedAt === null ? `${ticket.project.key}-${ticket.number}` : null,
  };
}

function toMock(row: MockRow): MockRecord {
  return {
    id: row.id,
    projectId: row.projectId,
    threadId: row.threadId,
    ticketId: row.ticketId,
    title: row.title,
    slug: row.slug,
    createdByType: row.createdByType,
    createdById: row.createdById,
    status: row.status,
    latestVersion: row.latestVersion,
    updatedAt: row.updatedAt,
    approvedVersion: row.approvedVersion,
    approvedAt: row.approvedAt,
    approvedByType: row.approvedByType,
    approvedById: row.approvedById,
    targetRepoIds: row.targetRepoIds,
  };
}

function toVersion(row: MockVersionRow): MockVersionRecord {
  return {
    id: row.id,
    mockId: row.mockId,
    version: row.version,
    storageKey: row.storageKey,
    bytes: row.bytes,
    sha256: row.sha256,
    note: row.note,
    jobId: row.jobId,
    toolCallId: row.toolCallId,
    createdByType: row.createdByType,
    createdById: row.createdById,
    createdAt: row.createdAt,
    expiredAt: row.expiredAt,
  };
}
