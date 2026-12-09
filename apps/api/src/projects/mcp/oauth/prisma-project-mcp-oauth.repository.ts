import { Inject, Injectable, Logger } from '@nestjs/common';
import { AbstractPrismaRepository, PrismaService, type PrismaModelDelegate } from '@nathapp/nestjs-prisma';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import {
  Prisma,
  type PrismaClient,
  type ProjectMcpOAuthPending as ProjectMcpOAuthPendingRow,
  type ProjectMcpOAuthSession as ProjectMcpOAuthSessionRow,
} from '../../../generated/prisma/client';
import {
  PROJECT_MCP_OAUTH_SESSION_STATUSES,
  type IProjectMcpOAuthRepository,
  type NewProjectMcpOAuthPending,
  type ProjectMcpOAuthPending,
  type ProjectMcpOAuthSession,
  type ProjectMcpOAuthSessionStatus,
  type ProjectMcpOAuthSessionWrite,
} from '../project-mcp.domain';
import { MCP_OAUTH_LOCK_TIMEOUT_MS, MCP_OAUTH_PENDING_PER_SERVER_MAX, MCP_OAUTH_PENDING_TTL_MS } from './mcp-oauth.constants';

/**
 * thread-mcp US-002 — persistence for a project MCP server's OAuth sign-in and its begun sign-ins.
 *
 * The session is the model this repository is a repository *of*, so `AbstractPrismaRepository` supplies the
 * transaction-manager handle and the mapping contract; every query is an escape hatch on the Prisma client,
 * which inside a transaction is that transaction's own client (the transparent proxy). The pending table is
 * reached through the same client: it is a queue for the session's flow, not a second aggregate.
 *
 * Three properties are the point of this class, and each is one statement rather than a read-then-write:
 * - `takePending` is `DELETE … RETURNING`, so one `state` is redeemed exactly once;
 * - `lockSession` holds the session row `FOR UPDATE`, so a refresh and a mint for one server serialise;
 * - `createPending` purges and inserts in one transaction, so the per-server cap holds.
 */
@Injectable()
export class PrismaProjectMcpOAuthRepository
  extends AbstractPrismaRepository<ProjectMcpOAuthSession, ProjectMcpOAuthSessionRow, string>
  implements IProjectMcpOAuthRepository
{
  private readonly logger = new Logger(PrismaProjectMcpOAuthRepository.name);

  constructor(
    @Inject(TRANSACTION_MANAGER) tx: ITransactionManager,
    private readonly prisma: PrismaService<PrismaClient>,
  ) {
    super(tx);
  }

  private get db() {
    return this.prisma.client;
  }

  protected modelDelegate(client: unknown): PrismaModelDelegate<ProjectMcpOAuthSessionRow, string> {
    return (client as Record<string, unknown>).projectMcpOAuthSession as PrismaModelDelegate<ProjectMcpOAuthSessionRow, string>;
  }

  protected toDomain(row: ProjectMcpOAuthSessionRow): ProjectMcpOAuthSession {
    return {
      id: row.id,
      serverRowId: row.serverRowId,
      // The column is unconstrained text, so a value this app did not write is not trusted: only
      // `connected` means a token is in hand, and anything else reads as needing a sign-in.
      status: statusOf(row.status),
      encryptedEntry: row.encryptedEntry,
      encryptedAccessToken: row.encryptedAccessToken,
      accessTokenFingerprint: row.accessTokenFingerprint,
      accessTokenExpiresAt: row.accessTokenExpiresAt,
      lastError: row.lastError,
      connectedById: row.connectedById,
      connectedAt: row.connectedAt,
      lastRefreshAt: row.lastRefreshAt,
      lastAttemptAt: row.lastAttemptAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  protected toPersistenceCreate(domain: ProjectMcpOAuthSession) {
    return {
      serverRowId: domain.serverRowId,
      status: domain.status,
      encryptedEntry: domain.encryptedEntry,
      encryptedAccessToken: domain.encryptedAccessToken,
      accessTokenFingerprint: domain.accessTokenFingerprint,
      accessTokenExpiresAt: domain.accessTokenExpiresAt,
      lastError: domain.lastError,
      connectedById: domain.connectedById,
      connectedAt: domain.connectedAt,
      lastRefreshAt: domain.lastRefreshAt,
      lastAttemptAt: domain.lastAttemptAt,
    };
  }

  protected toPersistenceUpdate(patch: Partial<ProjectMcpOAuthSession>) {
    return sessionData(patch);
  }

  async findSession(serverRowId: string): Promise<ProjectMcpOAuthSession | null> {
    const row = await this.db.projectMcpOAuthSession.findUnique({ where: { serverRowId } });
    return row === null ? null : this.toDomain(row);
  }

  /**
   * Branch review M1: the sessions of a whole settings page in one query. The read is bounded by the caller's
   * list ({@link PROJECT_MCP_SERVERS_MAX} servers at most), and an empty list queries nothing.
   */
  async findSessions(serverRowIds: readonly string[]): Promise<ProjectMcpOAuthSession[]> {
    if (serverRowIds.length === 0) return [];
    const rows = await this.db.projectMcpOAuthSession.findMany({
      where: { serverRowId: { in: [...serverRowIds] } },
      take: serverRowIds.length,
    });
    return rows.map((row) => this.toDomain(row));
  }

  /**
   * Branch review M1: the connectors' names in one query. Only the two columns the status read needs leave the
   * database, and a deleted user is simply absent from the answer.
   */
  async findConnectedByNames(userIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
    if (userIds.length === 0) return new Map();
    const rows = await this.db.user.findMany({
      where: { id: { in: [...userIds] } },
      select: { id: true, name: true },
      take: userIds.length,
    });
    return new Map(rows.map((row) => [row.id, row.name]));
  }

  /**
   * One upsert, so two callers writing the same server converge on one row instead of racing an insert and
   * a duplicate. Only the columns the write names are written: a token refresh passes the token, its
   * fingerprint and its expiry and leaves the entry alone, and an attempt stamp passes `lastAttemptAt`.
   */
  async upsertSession(serverRowId: string, write: ProjectMcpOAuthSessionWrite): Promise<ProjectMcpOAuthSession> {
    const data = sessionData(write);
    const row = await this.db.projectMcpOAuthSession.upsert({
      where: { serverRowId },
      // A session created without a status has no token yet, so it needs a sign-in: that is the state every
      // caller that inserts here leaves it in until the token write follows.
      create: { serverRowId, status: write.status ?? 'sign_in_required', ...data },
      update: data,
    });
    return this.toDomain(row);
  }

  /**
   * One `createMany({ skipDuplicates })` against the unique `serverRowId`: the tokenless row appears only when the
   * server has none, and an existing row is not touched at all — not a `status`, not a token. An upsert cannot
   * express that: it updates whatever it finds, which would put a session another caller just minted back into
   * `sign_in_required` while keeping its token.
   */
  async createSessionIfAbsent(serverRowId: string): Promise<boolean> {
    const { count } = await this.db.projectMcpOAuthSession.createMany({
      data: [{ serverRowId, status: 'sign_in_required' }],
      skipDuplicates: true,
    });
    return count > 0;
  }

  async resetSession(serverRowId: string): Promise<ProjectMcpOAuthSession | null> {
    // `updateManyAndReturn` rather than `update`: an endpoint change on a server that never connected has no
    // session to reset, and that is not an error.
    const rows = await this.db.projectMcpOAuthSession.updateManyAndReturn({
      where: { serverRowId },
      data: {
        status: 'sign_in_required',
        lastError: 'endpoint_changed',
        encryptedEntry: null,
        encryptedAccessToken: null,
        accessTokenFingerprint: null,
        accessTokenExpiresAt: null,
      },
    });
    const [row] = rows;
    return row === undefined ? null : this.toDomain(row);
  }

  async deleteSession(serverRowId: string): Promise<boolean> {
    const { count } = await this.db.projectMcpOAuthSession.deleteMany({ where: { serverRowId } });
    return count > 0;
  }

  /**
   * `PrismaService.withTransaction` is the sanctioned manual-transaction form (`.nax/rules/api-data.md`): the
   * refresh needs its own timeout, which `txManager.run` does not take. The `SELECT … FOR UPDATE` is the
   * whole lock — a second caller's own statement waits on this row until the callback commits, and then
   * reads what it wrote. The callback runs inside the transaction's async context, so the writes it makes
   * through this repository (or any other) join the same transaction.
   */
  lockSession<T>(serverRowId: string, run: (session: ProjectMcpOAuthSession | null) => Promise<T>): Promise<T> {
    return this.prisma.withTransaction(async () => {
      const rows = await this.db.$queryRaw<ProjectMcpOAuthSessionRow[]>(Prisma.sql`
        SELECT * FROM "ProjectMcpOAuthSession"
        WHERE "serverRowId" = ${serverRowId}
        FOR UPDATE
      `);
      const [row] = rows;
      return run(row === undefined ? null : this.toDomain(row));
    }, { timeout: MCP_OAUTH_LOCK_TIMEOUT_MS });
  }

  /**
   * The connect's write: the server row is locked, then its expired rows go, then its oldest rows beyond the
   * cap minus one (the row this call is about to insert takes the last slot), then the new row — all in one
   * transaction.
   *
   * The lock on the owning `ProjectMcpServer` row is what makes the cap hold under concurrent Connects (fix
   * round 1): two transactions that purge before either inserts would both see room for one more row and both
   * insert. Waiting on the server row means the second call's purge reads the first call's committed rows, so
   * the server is never left over its cap. It also serialises a Connect against the settings PATCH, which
   * takes the same row and deletes this server's pending rows when the endpoint changes.
   *
   * Branch review B1: that lock is also where the versions the begin captured are checked. A PATCH that
   * committed while the begin ran (discovery can take seconds) advanced `endpointChangedAt`, and a Disconnect
   * advanced `oauthGeneration`; either means the flow speaks for a configuration the project no longer holds,
   * so nothing is stored and the caller is answered `null`. The check reads the row under `FOR UPDATE`, which
   * is the same serialisation the PATCH and the callback take, so it cannot pass on a stale snapshot.
   */
  async createPending(pending: NewProjectMcpOAuthPending): Promise<ProjectMcpOAuthPending | null> {
    const now = new Date();
    const expiresAt = pending.expiresAt ?? new Date(now.getTime() + MCP_OAUTH_PENDING_TTL_MS);
    const row = await this.tx.run(async () => {
      const versions = await this.lockServerRow(pending.serverRowId);
      if (versions === null || !sameVersions(versions, pending)) return null;
      await this.purgePendings(pending.serverRowId, now);
      return this.db.projectMcpOAuthPending.create({
        data: {
          state: pending.state,
          serverRowId: pending.serverRowId,
          projectId: pending.projectId,
          startedById: pending.startedById,
          encryptedPending: pending.encryptedPending,
          expiresAt,
          endpointChangedAt: pending.endpointChangedAt,
          oauthGeneration: pending.oauthGeneration,
        },
      });
    });
    return row === null ? null : this.toPendingDomain(row);
  }

  /**
   * `SELECT … FOR UPDATE` on the owning server row, inside the caller's transaction: the per-server lock every
   * `createPending` waits on, so the purge-and-insert sequence of two Connects cannot interleave. It answers the
   * versions the row holds, which the caller compares with the ones its begin captured — or null for a server
   * row that is gone, whose insert the foreign key would refuse anyway.
   */
  private async lockServerRow(serverRowId: string): Promise<ServerVersions | null> {
    const rows = await this.db.$queryRaw<Array<{ endpointChangedAt: Date | null; oauthGeneration: number }>>(Prisma.sql`
      SELECT "endpointChangedAt", "oauthGeneration" FROM "ProjectMcpServer" WHERE "id" = ${serverRowId} FOR UPDATE
    `);
    const [row] = rows;
    if (row === undefined) return null;
    return { endpointChangedAt: row.endpointChangedAt, oauthGeneration: row.oauthGeneration };
  }

  /** Deletes expired rows, then all but the newest `MCP_OAUTH_PENDING_PER_SERVER_MAX - 1` of what is left. */
  private async purgePendings(serverRowId: string, now: Date): Promise<void> {
    const expired = await this.db.projectMcpOAuthPending.deleteMany({
      where: { serverRowId, expiresAt: { lte: now } },
    });
    const survivors = await this.db.projectMcpOAuthPending.findMany({
      where: { serverRowId },
      // `id` breaks a tie between rows created in the same millisecond, so the cap is deterministic.
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: MCP_OAUTH_PENDING_PER_SERVER_MAX - 1,
      select: { id: true },
    });
    const keep = survivors.map((row) => row.id);
    const capped = await this.db.projectMcpOAuthPending.deleteMany({
      where: { serverRowId, ...(keep.length === 0 ? {} : { id: { notIn: keep } }) },
    });
    if (expired.count > 0 || capped.count > 0) {
      this.logger.debug(
        `MCP OAuth pending rows of server row ${serverRowId}: ${expired.count} expired and ${capped.count} over the cap deleted`,
      );
    }
  }

  /**
   * `DELETE … RETURNING` in one statement: the row leaves the table and comes back, so two callbacks carrying
   * the same `state` cannot both redeem it — the second statement matches nothing (READ COMMITTED re-reads the
   * row after the first one's lock released) and answers null.
   *
   * A raw statement is invisible to the context-less write guard and to the audit tally, so the caller still
   * has to wrap this in `bookkeeping('project.mcp-oauth-pending')` (thread-mcp US-003): the redemption is a
   * counted write even though Prisma does not count it.
   */
  async takePending(state: string, startedById: string): Promise<ProjectMcpOAuthPending | null> {
    const rows = await this.db.$queryRaw<ProjectMcpOAuthPendingRow[]>(Prisma.sql`
      DELETE FROM "ProjectMcpOAuthPending"
      WHERE "state" = ${state} AND "startedById" = ${startedById}
      RETURNING *
    `);
    const [row] = rows;
    return row === undefined ? null : this.toPendingDomain(row);
  }

  async findPending(state: string): Promise<ProjectMcpOAuthPending | null> {
    const rows = await this.db.$queryRaw<ProjectMcpOAuthPendingRow[]>(Prisma.sql`
      SELECT * FROM "ProjectMcpOAuthPending" WHERE "state" = ${state}
    `);
    const [row] = rows;
    return row === undefined ? null : this.toPendingDomain(row);
  }

  async deletePendingForServer(serverRowId: string): Promise<number> {
    const { count } = await this.db.projectMcpOAuthPending.deleteMany({ where: { serverRowId } });
    return count;
  }

  private toPendingDomain(row: ProjectMcpOAuthPendingRow): ProjectMcpOAuthPending {
    return {
      id: row.id,
      state: row.state,
      serverRowId: row.serverRowId,
      projectId: row.projectId,
      startedById: row.startedById,
      encryptedPending: row.encryptedPending,
      expiresAt: row.expiresAt,
      endpointChangedAt: row.endpointChangedAt ?? null,
      oauthGeneration: row.oauthGeneration,
      createdAt: row.createdAt,
    };
  }
}

/** The two versions of a server row a begun sign-in is bound to. */
interface ServerVersions {
  endpointChangedAt: Date | null;
  oauthGeneration: number;
}

/**
 * Branch review B1: whether the server still holds the configuration a begin captured. Timestamps compare by
 * value, so a marker the PATCH rewrote is a difference even when the two rows were read milliseconds apart.
 */
function sameVersions(versions: ServerVersions, pending: NewProjectMcpOAuthPending): boolean {
  const current = versions.endpointChangedAt?.getTime() ?? null;
  const captured = pending.endpointChangedAt?.getTime() ?? null;
  return current === captured && versions.oauthGeneration === pending.oauthGeneration;
}

/**
 * The row data of one session write: a column the write leaves `undefined` is absent from the statement, so
 * it keeps its stored value, while an explicit `null` clears it.
 */
function sessionData(write: Partial<ProjectMcpOAuthSessionWrite>): ProjectMcpOAuthSessionWrite {
  const data: ProjectMcpOAuthSessionWrite = {};
  if (write.status !== undefined) data.status = write.status;
  if (write.encryptedEntry !== undefined) data.encryptedEntry = write.encryptedEntry;
  if (write.encryptedAccessToken !== undefined) data.encryptedAccessToken = write.encryptedAccessToken;
  if (write.accessTokenFingerprint !== undefined) data.accessTokenFingerprint = write.accessTokenFingerprint;
  if (write.accessTokenExpiresAt !== undefined) data.accessTokenExpiresAt = write.accessTokenExpiresAt;
  if (write.lastError !== undefined) data.lastError = write.lastError;
  if (write.connectedById !== undefined) data.connectedById = write.connectedById;
  if (write.connectedAt !== undefined) data.connectedAt = write.connectedAt;
  if (write.lastRefreshAt !== undefined) data.lastRefreshAt = write.lastRefreshAt;
  if (write.lastAttemptAt !== undefined) data.lastAttemptAt = write.lastAttemptAt;
  return data;
}

/**
 * The stored status, read defensively: the column is unconstrained text, and only `connected` claims a token
 * is in hand, so anything else is `sign_in_required` — the state that asks a human rather than the one that
 * hands a runner nothing without saying why.
 */
function statusOf(value: string): ProjectMcpOAuthSessionStatus {
  return (PROJECT_MCP_OAUTH_SESSION_STATUSES as readonly string[]).includes(value)
    ? (value as ProjectMcpOAuthSessionStatus)
    : 'sign_in_required';
}
