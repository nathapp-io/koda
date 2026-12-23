import { Inject, Injectable } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import {
  AbstractPrismaRepository,
  PrismaClientLike,
  PrismaModelDelegate,
  PrismaService,
} from '@nathapp/nestjs-prisma';
import { PasskeyChallenge as PasskeyChallengeModel, PrismaClient } from '../../generated/prisma/client';

export type ChallengeOwner =
  | { kind: 'signIn' }
  | { kind: 'registration'; userId: string; sessionId: string };

/** The public face of a stored passkey. */
export interface PasskeyRow {
  id: string;
  name: string;
  createdAt: Date;
  lastUsedAt: Date | null;
}

/** A passkey as the sign-in check reads it; `counter` is the snapshot US-007 conditions its update on. */
export interface StoredPasskey {
  id: string;
  userId: string;
  publicKey: string;
  counter: number;
}

export interface NewPasskey {
  userId: string;
  credentialId: string;
  publicKey: string;
  counter: number;
  transports: string[];
  aaguid: string | null;
  name: string;
}

export interface PasskeyChallengeDomain {
  id: string;
  kind: string;
  challenge: string;
  userId: string | null;
  sessionId: string | null;
  expiresAt: Date;
}

/** Module-private: the only place that touches the passkey tables. */
@Injectable()
export class PrismaPasskeyRepository extends AbstractPrismaRepository<
  PasskeyChallengeDomain,
  PasskeyChallengeModel,
  string
> {
  constructor(
    @Inject(TRANSACTION_MANAGER) tx: ITransactionManager,
    private readonly prisma: PrismaService<PrismaClient>,
  ) {
    super(tx);
  }

  private get db() {
    return this.prisma.client;
  }

  protected modelDelegate(client: PrismaClientLike): PrismaModelDelegate<PasskeyChallengeModel, string> {
    return (client as unknown as Record<string, PrismaModelDelegate<PasskeyChallengeModel, string>>)['passkeyChallenge'];
  }

  protected toDomain(m: PasskeyChallengeModel): PasskeyChallengeDomain {
    return { id: m.id, kind: m.kind, challenge: m.challenge, userId: m.userId, sessionId: m.sessionId, expiresAt: m.expiresAt };
  }

  protected toPersistenceCreate(d: PasskeyChallengeDomain) {
    return { kind: d.kind, challenge: d.challenge, userId: d.userId, sessionId: d.sessionId, expiresAt: d.expiresAt };
  }

  protected toPersistenceUpdate(p: Partial<PasskeyChallengeDomain>) {
    return { ...p };
  }

  async deleteExpiredChallenges(now: Date): Promise<number> {
    const { count } = await this.db.passkeyChallenge.deleteMany({ where: { expiresAt: { lt: now } } });
    return count;
  }

  async insertChallenge(owner: ChallengeOwner, challenge: string, expiresAt: Date): Promise<{ id: string; expiresAt: Date }> {
    const row = await this.db.passkeyChallenge.create({
      data: {
        kind: owner.kind,
        challenge,
        userId: owner.kind === 'registration' ? owner.userId : null,
        sessionId: owner.kind === 'registration' ? owner.sessionId : null,
        expiresAt,
      },
      select: { id: true, expiresAt: true },
    });
    return row;
  }

  /**
   * Deletes the matching live challenge and answers its value. The conditional delete is the single-use
   * guarantee: only the caller whose delete removed the row gets the value.
   */
  async deleteChallenge(id: string, owner: ChallengeOwner, now: Date): Promise<string | null> {
    const where = {
      id,
      kind: owner.kind,
      expiresAt: { gt: now },
      ...(owner.kind === 'registration' ? { userId: owner.userId, sessionId: owner.sessionId } : {}),
    };
    const row = await this.db.passkeyChallenge.findFirst({ where, select: { challenge: true } });
    if (row === null) return null;
    const { count } = await this.db.passkeyChallenge.deleteMany({ where });
    return count > 0 ? row.challenge : null;
  }

  async credentialIdsOf(userId: string): Promise<string[]> {
    const rows = await this.db.passkey.findMany({ where: { userId }, select: { credentialId: true }, orderBy: { createdAt: 'asc' } });
    return rows.map((r) => r.credentialId);
  }

  async findByCredentialId(credentialId: string): Promise<StoredPasskey | null> {
    const row = await this.db.passkey.findUnique({
      where: { credentialId },
      select: { id: true, userId: true, publicKey: true, counter: true },
    });
    return row === null ? null : { id: row.id, userId: row.userId, publicKey: row.publicKey, counter: Number(row.counter) };
  }

  /** Sets counter and lastUsedAt only while the row still holds the counter the check read. */
  async advanceCounter(id: string, expected: number, next: number, now: Date): Promise<number> {
    const { count } = await this.db.passkey.updateMany({
      where: { id, counter: BigInt(expected) },
      data: { counter: BigInt(next), lastUsedAt: now },
    });
    return count;
  }

  countByUser(userId: string): Promise<number> {
    return this.db.passkey.count({ where: { userId } });
  }

  listByUser(userId: string): Promise<PasskeyRow[]> {
    return this.db.passkey.findMany({
      where: { userId },
      select: { id: true, name: true, createdAt: true, lastUsedAt: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  }

  findOwned(userId: string, id: string): Promise<{ id: string; name: string } | null> {
    return this.db.passkey.findFirst({ where: { id, userId }, select: { id: true, name: true } });
  }

  async deleteOwned(userId: string, id: string): Promise<number> {
    const { count } = await this.db.passkey.deleteMany({ where: { id, userId } });
    return count;
  }

  async deleteAllForUser(userId: string): Promise<number> {
    const { count } = await this.db.passkey.deleteMany({ where: { userId } });
    return count;
  }

  async deleteChallengesOf(userId: string): Promise<number> {
    const { count } = await this.db.passkeyChallenge.deleteMany({ where: { userId } });
    return count;
  }

  insertPasskey(input: NewPasskey): Promise<PasskeyRow> {
    return this.db.passkey.create({
      data: {
        userId: input.userId,
        credentialId: input.credentialId,
        publicKey: input.publicKey,
        counter: BigInt(input.counter),
        transports: input.transports,
        aaguid: input.aaguid,
        name: input.name,
      },
      select: { id: true, name: true, createdAt: true, lastUsedAt: true },
    });
  }
}
