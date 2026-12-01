import { Inject, Injectable } from '@nestjs/common';
import { AbstractPrismaRepository, PrismaClientLike, PrismaModelDelegate, PrismaService } from '@nathapp/nestjs-prisma';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { AuthSession as AuthSessionModel, PrismaClient, RefreshToken as RefreshTokenModel } from '../../generated/prisma/client';
import {
  AuthSessionDomain,
  NewAuthSession,
  NewRefreshToken,
  RefreshTokenDomain,
  SessionRevokeReason,
} from './auth-session.domain';
import type { RefreshClient } from './refresh-client';

/**
 * auth-sessions US-001 — the only place that touches the session tables.
 *
 * Every mutation is one conditional statement whose affected count is the answer the service decides on.
 * The conditions are the point: a rotation slides the session only while it is live, and marks a token
 * used only while it is unused, so two concurrent rotations — or a rotation racing a logout — cannot both
 * write the same row. The update is the lock: Postgres serialises them on the row, and the second one
 * re-reads the committed row before it decides (READ COMMITTED).
 *
 * `AbstractPrismaRepository` is the base (it owns the transaction-manager handle and the mapping
 * contract); the session-specific queries are escape hatches on `PrismaService`, which inside
 * `txManager.run` is the transaction's own client.
 */
@Injectable()
export class PrismaAuthSessionRepository extends AbstractPrismaRepository<AuthSessionDomain, AuthSessionModel, string> {
  constructor(
    @Inject(TRANSACTION_MANAGER) tx: ITransactionManager,
    private readonly prisma: PrismaService<PrismaClient>,
  ) {
    super(tx);
  }

  private get db() {
    return this.prisma.client;
  }

  protected modelDelegate(client: PrismaClientLike): PrismaModelDelegate<AuthSessionModel, string> {
    return (client as unknown as Record<string, PrismaModelDelegate<AuthSessionModel, string>>)['authSession'];
  }

  protected toDomain(model: AuthSessionModel): AuthSessionDomain {
    return {
      id: model.id,
      userId: model.userId,
      createdAt: model.createdAt,
      expiresAt: model.expiresAt,
      userAgent: model.userAgent,
      ip: model.ip,
      lastActiveAt: model.lastActiveAt,
      revokedAt: model.revokedAt,
      revokedReason: model.revokedReason as SessionRevokeReason | null,
    };
  }

  protected toPersistenceCreate(domain: AuthSessionDomain) {
    return {
      id: domain.id,
      userId: domain.userId,
      createdAt: domain.createdAt,
      expiresAt: domain.expiresAt,
      userAgent: domain.userAgent,
      ip: domain.ip,
      lastActiveAt: domain.lastActiveAt,
      revokedAt: domain.revokedAt,
      revokedReason: domain.revokedReason,
    };
  }

  protected toPersistenceUpdate(patch: Partial<AuthSessionDomain>) {
    return { ...patch };
  }

  /** Inserts the session of a sign-in; its one refresh token is inserted right after by `createToken`. */
  async createSession(session: NewAuthSession): Promise<void> {
    await this.db.authSession.create({
      data: {
        id: session.id,
        userId: session.userId,
        expiresAt: session.expiresAt,
        userAgent: session.userAgent,
        ip: session.ip,
      },
    });
  }

  /** Inserts one refresh token row; `createdAt` is left to the column default unless the caller has a `now`. */
  async createToken(token: NewRefreshToken): Promise<void> {
    await this.db.refreshToken.create({
      data: { id: token.id, sessionId: token.sessionId, ...(token.createdAt ? { createdAt: token.createdAt } : {}) },
    });
  }

  /**
   * Slides the expiry of a live session: one conditional update that writes nothing when the session is
   * missing, revoked or expired. Returns whether the row was live and is now slid.
   */
  async slideExpiry(sessionId: string, expiresAt: Date, now: Date, ip: string | null): Promise<boolean> {
    const { count } = await this.db.authSession.updateMany({
      where: { id: sessionId, revokedAt: null, expiresAt: { gt: now } },
      data: { expiresAt, lastActiveAt: now, ...(ip === null ? {} : { ip }) },
    });
    return count > 0;
  }

  /**
   * Marks the presented token used, if it is unused and belongs to the session. The affected count is the
   * answer: 1 means this rotation is the first to present it.
   *
   * auth-passwords US-005: the first use also records the client that presented the token — the sha256 of
   * its User-Agent and the IP it came from. A later recovery must present the same hash; the IP is audit
   * context only.
   */
  async markUsed(sessionId: string, tokenId: string, now: Date, client: RefreshClient): Promise<number> {
    const { count } = await this.db.refreshToken.updateMany({
      where: { id: tokenId, sessionId, usedAt: null },
      data: { usedAt: now, usedUaHash: client.uaHash, usedIp: client.ip },
    });
    return count;
  }

  /** The presented token's row, scoped to the session, or null when the `jti` has none. */
  async findToken(tokenId: string, sessionId: string): Promise<RefreshTokenDomain | null> {
    const model: RefreshTokenModel | null = await this.db.refreshToken.findUnique({ where: { id: tokenId, sessionId } });
    if (model === null) return null;
    return {
      id: model.id,
      sessionId: model.sessionId,
      createdAt: model.createdAt,
      usedAt: model.usedAt,
      usedUaHash: model.usedUaHash,
    };
  }

  /**
   * Whether any other token of the session was used at or after `usedAt` — i.e. the client moved past the
   * presented token. `gte` plus the id exclusion keeps a later use with an identical timestamp from hiding.
   */
  async hasTokenUsedAfter(sessionId: string, usedAt: Date, excludeTokenId: string): Promise<boolean> {
    const later = await this.db.refreshToken.findFirst({
      where: { sessionId, id: { not: excludeTokenId }, usedAt: { gte: usedAt } },
      select: { id: true },
    });
    return later !== null;
  }

  /**
   * Deletes the session's unused tokens created before `threshold`: the successors a lost response never
   * delivered. Siblings issued after it (a parallel retry inside the grace window) are kept. Called only on
   * the re-rotation path, where no token of the session was used after the presented one.
   */
  async deleteUnusedTokens(sessionId: string, threshold: Date): Promise<number> {
    const { count } = await this.db.refreshToken.deleteMany({
      where: { sessionId, usedAt: null, createdAt: { lt: threshold } },
    });
    return count;
  }

  /**
   * Deletes the session's tokens used before `threshold`. Unused tokens are never deleted, so a sibling
   * a concurrent refresh issued stays valid.
   */
  async deleteUsedTokensBefore(sessionId: string, threshold: Date): Promise<number> {
    const { count } = await this.db.refreshToken.deleteMany({
      where: { sessionId, usedAt: { lt: threshold } },
    });
    return count;
  }

  /**
   * Revokes the session unless it is already revoked, and answers the owner's id so the caller can
   * report the reuse. Null only when the session row does not exist.
   */
  async revokeSession(sessionId: string, reason: SessionRevokeReason, now: Date): Promise<string | null> {
    const revoked = await this.db.authSession.updateManyAndReturn({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: now, revokedReason: reason },
      select: { userId: true },
    });
    if (revoked.length > 0) return revoked[0].userId;

    // Already revoked by another rotation, or never existed: report the owner of the row that is there.
    const existing = await this.db.authSession.findUnique({ where: { id: sessionId }, select: { userId: true } });
    return existing?.userId ?? null;
  }

  /**
   * Revokes one session only when it belongs to `userId` and is not yet revoked. The affected count is
   * the answer: a session another user owns, or one already ended, is left untouched — so a logout
   * naming someone else's session writes nothing and answers false.
   */
  async revokeOwnedSession(
    sessionId: string,
    userId: string,
    reason: SessionRevokeReason,
    now: Date,
  ): Promise<boolean> {
    const { count } = await this.db.authSession.updateMany({
      where: { id: sessionId, userId, revokedAt: null },
      data: { revokedAt: now, revokedReason: reason },
    });
    return count > 0;
  }

  /**
   * Revokes one session only when it belongs to `userId` and is still live at `now`. The affected
   * count is the answer, so an unknown id, another user's session, an already revoked row and an
   * expired one are all the same answer: nothing was written (auth-sessions US-004).
   *
   * `revokeOwnedSession` above is deliberately not reused: logout ends a session that is already
   * expired too (there is nothing left to protect), while a revoke a user asks for only names a
   * session that is still live, so an expired row is not found.
   */
  async revokeOwnedLiveSession(
    sessionId: string,
    userId: string,
    reason: SessionRevokeReason,
    now: Date,
  ): Promise<boolean> {
    const { count } = await this.db.authSession.updateMany({
      where: { id: sessionId, userId, revokedAt: null, expiresAt: { gt: now } },
      data: { revokedAt: now, revokedReason: reason },
    });
    return count > 0;
  }

  /** Revoke only live sessions owned by the user, leaving the optional caller session intact. */
  async revokeActiveSessionsOfUser(userId: string, reason: SessionRevokeReason, now: Date, exceptSessionId?: string): Promise<string[]> {
    const rows = await this.db.authSession.updateManyAndReturn({
      where: { userId, revokedAt: null, expiresAt: { gt: now }, ...(exceptSessionId === undefined ? {} : { id: { not: exceptSessionId } }) },
      data: { revokedAt: now, revokedReason: reason },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  /** Lists only this user's live sessions in stable last-active/id order. */
  async listActiveSessionsOfUser(userId: string, now: Date): Promise<AuthSessionDomain[]> {
    const rows = await this.db.authSession.findMany({
      where: { userId, revokedAt: null, expiresAt: { gt: now } },
      orderBy: [{ lastActiveAt: 'desc' }, { id: 'asc' }],
    });
    return rows.map((row) => this.toDomain(row));
  }

  /** Whether the session exists, has not been revoked and expires after `now`. A read; nothing written. */
  async isSessionActive(sessionId: string, now: Date): Promise<boolean> {
    const live = await this.db.authSession.findFirst({
      where: { id: sessionId, revokedAt: null, expiresAt: { gt: now } },
      select: { id: true },
    });
    return live !== null;
  }
}
