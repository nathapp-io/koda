import { Inject, Injectable } from '@nestjs/common';
import { PrismaService, AbstractPrismaRepository, type PrismaModelDelegate } from '@nathapp/nestjs-prisma';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import type { PrismaClient, ThreadSpecVersion as ThreadSpecVersionRow } from '../../generated/prisma/client';
import type {
  NewThreadSpecVersion,
  ThreadSpecVersionLatest,
  ThreadSpecVersionRecord,
  ThreadSpecVersionRepository,
  ThreadSpecVersionSummary,
} from './domain/thread-spec-version.domain';
import { THREAD_SPEC_VERSION_LIST_MAX } from './domain/thread-spec-version.domain';

/**
 * thread-spec-panel-flow US-002: the `ThreadSpecVersion` table and the two mirror columns it owns on the worktree.
 *
 * Extends `AbstractPrismaRepository` for the shared `findById` / transaction wiring, and reads the client directly
 * for the scoped queries (the same escape hatch the other fleet repositories use). Every write goes through the
 * transparent transaction proxy, so a caller inside `txManager.run` keeps the draft row and the worktree mirror in
 * that transaction.
 */
@Injectable()
export class PrismaThreadSpecVersionRepository
  extends AbstractPrismaRepository<ThreadSpecVersionRecord, ThreadSpecVersionRow, string>
  implements ThreadSpecVersionRepository
{
  constructor(
    @Inject(TRANSACTION_MANAGER) tx: ITransactionManager,
    private readonly prisma: PrismaService<PrismaClient>,
  ) {
    super(tx);
  }

  protected modelDelegate(client: unknown): PrismaModelDelegate<ThreadSpecVersionRow, string> {
    return (client as Record<string, unknown>).threadSpecVersion as PrismaModelDelegate<ThreadSpecVersionRow, string>;
  }

  protected toDomain(row: ThreadSpecVersionRow): ThreadSpecVersionRecord {
    return {
      id: row.id,
      worktreeId: row.worktreeId,
      version: row.version,
      content: row.content,
      sha256: row.sha256,
      bytes: row.bytes,
      jobId: row.jobId,
      createdAt: row.createdAt,
    };
  }

  protected toPersistenceCreate(row: NewThreadSpecVersion) {
    return {
      worktreeId: row.worktreeId,
      version: row.version,
      content: row.content,
      sha256: row.sha256,
      bytes: row.bytes,
      jobId: row.jobId,
    };
  }

  protected toPersistenceUpdate(patch: Partial<ThreadSpecVersionRecord>) {
    const data: Record<string, unknown> = {};
    for (const [column, value] of Object.entries(patch)) {
      if (value !== undefined) data[column] = value;
    }
    return data;
  }

  /**
   * Takes the worktree row `FOR UPDATE` first, so two uploads of the same worktree serialize on the row they both
   * number their version from (`latestSpecVersion`). The lock must run inside a transaction to mean anything, and
   * every caller (the upload route) is one. A worktree deleted while the request waited answers null.
   */
  async lockLatest(worktreeId: string): Promise<ThreadSpecVersionLatest | null> {
    const locked = await this.prisma.client.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "ThreadWorktree" WHERE "id" = ${worktreeId} FOR UPDATE`;
    if (locked.length === 0) return null;
    const row = await this.prisma.client.threadWorktree.findUnique({
      where: { id: worktreeId }, select: { latestSpecVersion: true, latestSpecSha256: true },
    });
    if (!row) return null;
    return { version: row.latestSpecVersion, sha256: row.latestSpecSha256 };
  }

  /** Stores one draft. The `(worktreeId, version)` unique index answers a second row for the same number. */
  async insert(row: NewThreadSpecVersion): Promise<ThreadSpecVersionRecord> {
    const created = await this.prisma.client.threadSpecVersion.create({ data: this.toPersistenceCreate(row) });
    return this.toDomain(created);
  }

  /** Mirrors the draft just stored on its worktree, which is what the next upload compares its hash against. */
  async setLatest(worktreeId: string, latest: { version: number; sha256: string }): Promise<void> {
    await this.prisma.client.threadWorktree.update({
      where: { id: worktreeId },
      data: { latestSpecVersion: latest.version, latestSpecSha256: latest.sha256 },
    });
  }

  /**
   * US-003: the worktree's drafts newest first, the text left in the database. `version` is the order: it is
   * numbered +1 per stored change, so it never disagrees with the order the drafts were written in. The `take` is the
   * read's bound — the panel never shows more than the newest `THREAD_SPEC_VERSION_LIST_MAX` drafts.
   */
  async listVersions(worktreeId: string): Promise<ThreadSpecVersionSummary[]> {
    const rows = await this.prisma.client.threadSpecVersion.findMany({
      where: { worktreeId },
      orderBy: { version: 'desc' },
      take: THREAD_SPEC_VERSION_LIST_MAX,
      select: { version: true, sha256: true, bytes: true, createdAt: true },
    });
    return rows.map((row) => ({ version: row.version, sha256: row.sha256, bytes: row.bytes, createdAt: row.createdAt }));
  }

  /** US-003: one draft of the worktree, with its text, or null when that version is not stored. */
  async findVersion(worktreeId: string, version: number): Promise<ThreadSpecVersionRecord | null> {
    const row = await this.prisma.client.threadSpecVersion.findUnique({
      where: { worktreeId_version: { worktreeId, version } },
    });
    return row ? this.toDomain(row) : null;
  }
}
