import { Inject, Injectable, Logger } from '@nestjs/common';
import { PrismaService, AbstractPrismaRepository, type PrismaModelDelegate } from '@nathapp/nestjs-prisma';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import type { ThreadSpecRefusalReason } from '@nathapp/fleet-protocol';
import type { PrismaClient, ThreadSpecVersion as ThreadSpecVersionRow } from '../../generated/prisma/client';
import type {
  NewThreadSpecVersion,
  ThreadSpecVersionLatest,
  ThreadSpecVersionRecord,
  ThreadSpecVersionRepository,
  ThreadSpecVersionSummary,
} from './domain/thread-spec-version.domain';
import { toSpecUiImpact, type SpecUiImpact } from './domain/spec-ui-impact';

/**
 * The rows one page of a worktree's version list reads. The read answers the worktree's whole history: the keyset
 * walk runs until a short page, and the only stop is a cursor that fails to move strictly below the previous one,
 * which logs a warning instead of looping or answering a truncated list (branch fix B6).
 */
const LIST_PAGE_SIZE = 200;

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
  private readonly logger = new Logger(PrismaThreadSpecVersionRepository.name);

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
      uiImpact: toSpecUiImpact(row.uiImpact),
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
      uiImpact: row.uiImpact,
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
      where: { id: worktreeId }, select: { latestSpecVersion: true, latestSpecSha256: true, publishedSpecSha256: true },
    });
    if (!row) return null;
    return { version: row.latestSpecVersion, sha256: row.latestSpecSha256, publishedSpecSha256: row.publishedSpecSha256 };
  }

  /** Stores one draft. The `(worktreeId, version)` unique index answers a second row for the same number. */
  async insert(row: NewThreadSpecVersion): Promise<ThreadSpecVersionRecord> {
    const created = await this.prisma.client.threadSpecVersion.create({ data: this.toPersistenceCreate(row) });
    return this.toDomain(created);
  }

  /** Mirrors the draft just stored on its worktree, which is what the next upload compares its hash against. */
  async setLatest(
    worktreeId: string,
    latest: { version: number; sha256: string; uiImpact: SpecUiImpact | null },
  ): Promise<void> {
    await this.prisma.client.threadWorktree.update({
      where: { id: worktreeId },
      data: {
        latestSpecVersion: latest.version, latestSpecSha256: latest.sha256, latestSpecUiImpact: latest.uiImpact,
      },
    });
  }

  /**
   * spec-upload-refusal US-002: one refusal (or the clearing of it) on the worktree row. The timestamp is taken here,
   * so every caller records when the refusal reached the API; null clears all three columns together, so a worktree
   * never holds a reason without the bytes and time it was measured at.
   */
  async setRefusal(
    worktreeId: string,
    refusal: { reason: ThreadSpecRefusalReason; bytes: number | null } | null,
  ): Promise<void> {
    await this.prisma.client.threadWorktree.update({
      where: { id: worktreeId },
      data: refusal === null
        ? { specRefusalReason: null, specRefusalBytes: null, specRefusedAt: null }
        : { specRefusalReason: refusal.reason, specRefusalBytes: refusal.bytes, specRefusedAt: new Date() },
    });
  }

  /**
   * US-003: the worktree's whole history, newest first, the text left in the database. `version` is the order: it is
   * numbered +1 per stored change, so it never disagrees with the order the drafts were written in.
   *
   * The read walks the history in pages keyed by `version` (`@@unique([worktreeId, version])`), so no stored draft is
   * left out however long the history is — an older draft the panel cannot reach would be a draft nobody can read.
   * There is no page cap: every page must move the `version < cursor` lower bound strictly down, and a cursor that
   * does not is logged and ends the walk instead of looping or answering a silently truncated list.
   */
  async listVersions(worktreeId: string): Promise<ThreadSpecVersionSummary[]> {
    const versions: ThreadSpecVersionSummary[] = [];
    let before: number | null = null;
    for (;;) {
      const rows = await this.prisma.client.threadSpecVersion.findMany({
        where: before === null ? { worktreeId } : { worktreeId, version: { lt: before } },
        orderBy: { version: 'desc' },
        take: LIST_PAGE_SIZE,
        select: { version: true, sha256: true, bytes: true, createdAt: true },
      });
      for (const row of rows) {
        versions.push({ version: row.version, sha256: row.sha256, bytes: row.bytes, createdAt: row.createdAt });
      }
      if (rows.length < LIST_PAGE_SIZE) return versions;
      const next = rows[rows.length - 1].version;
      // Strict cursor progress is the termination proof: every version is a positive integer, so a cursor strictly
      // below the previous bound walks a finite set. A page that does not move it (a broken query or a mutated row)
      // stops instead of looping forever.
      if (before !== null && next >= before) {
        this.logger.warn(`thread spec versions: cursor did not advance for worktree ${worktreeId}`);
        return versions;
      }
      before = next;
    }
  }

  /** US-003: one draft of the worktree, with its text, or null when that version is not stored. */
  async findVersion(worktreeId: string, version: number): Promise<ThreadSpecVersionRecord | null> {
    const row = await this.prisma.client.threadSpecVersion.findUnique({
      where: { worktreeId_version: { worktreeId, version } },
    });
    return row ? this.toDomain(row) : null;
  }

  /**
   * worktree-cleanup US-005: the retention delete. The cutoff is read as the (keep+1)-th newest version, so the walk
   * is by `version` on the `(worktreeId, version)` index and does not assume the numbering has no gaps: everything at
   * or below that cutoff is outside the retained window.
   *
   * Exactly one row inside that retired range is spared: the *published version*. Its identity is the newest row at
   * or below the cutoff whose hash is `keepSha256` — a thread that re-uploads a published spec and then drafts on
   * leaves several rows with that hash, and sparing every one of them would exceed `keep + 1` rows (fix round 1).
   * When no row of the range carries the hash (or nothing has been published) the whole range goes, so the worktree
   * holds at most `keep + 1` rows: the newest `keep` plus that one published version. Runs on the caller's worktree
   * row lock, inside the upload's transaction.
   */
  async pruneVersions(worktreeId: string, keep: number, keepSha256: string | null): Promise<number> {
    const cutoff = await this.prisma.client.threadSpecVersion.findFirst({
      where: { worktreeId },
      orderBy: { version: 'desc' },
      skip: keep,
      take: 1,
      select: { version: true },
    });
    if (!cutoff) return 0;
    const published = keepSha256 === null
      ? null
      : await this.prisma.client.threadSpecVersion.findFirst({
        where: { worktreeId, sha256: keepSha256, version: { lte: cutoff.version } },
        orderBy: { version: 'desc' },
        take: 1,
        select: { version: true },
      });
    const { count } = await this.prisma.client.threadSpecVersion.deleteMany({
      where: {
        worktreeId,
        version: published === null ? { lte: cutoff.version } : { lte: cutoff.version, not: published.version },
      },
    });
    return count;
  }
}
