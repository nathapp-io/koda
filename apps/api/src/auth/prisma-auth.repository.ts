import { Inject, Injectable } from '@nestjs/common';
import { PrismaClient, User } from '../generated/prisma/client';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { AgentDomain, RunnerDomain, UserDomain } from './domain/auth.domain';
import { AGENT_LAST_USED_WRITE_INTERVAL_MS } from './agent-last-used';
import { GlobalLock, lockGlobal } from '../common/utils/advisory-lock';

@Injectable()
export class PrismaAuthRepository {
  constructor(
    private readonly prisma: PrismaService<PrismaClient>,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
  ) {}

  private get db() {
    return this.prisma.client;
  }

  private toDomain(m: User): UserDomain {
    return {
      id: m.id,
      email: m.email,
      name: m.name,
      passwordHash: m.passwordHash,
      tokenVersion: m.tokenVersion,
      disabled: m.disabled,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
    };
  }

  async findAnyUser(): Promise<{ id: string } | null> {
    return this.db.user.findFirst({ select: { id: true } });
  }

  async createUser(data: {
    email: string;
    name: string;
    passwordHash: string;
  }): Promise<UserDomain> {
    const m = await this.db.user.create({ data });
    return this.toDomain(m);
  }

  /**
   * Bootstrap-safe user creation. A transaction-scoped advisory lock taken
   * before the existence check serializes concurrent registrations, so on an
   * empty table exactly one caller takes the Owner seat (Postgres has no SQLite-style
   * write serialization). Returns null and writes nothing when users already
   * exist and `allowWhenUsersExist` is false (registration closed).
   */
  async findAnyUserAndCreate(
    data: { email: string; name: string; passwordHash: string },
    options: { allowWhenUsersExist: boolean },
  ): Promise<{ user: UserDomain; firstUser: boolean } | null> {
    return this.txManager.run(async () => {
      await lockGlobal(this.db, GlobalLock.USER_BOOTSTRAP);
      const existing = await this.db.user.findFirst({ select: { id: true } });
      const firstUser = existing === null;
      if (!firstUser && !options.allowWhenUsersExist) return null;
      const m = await this.db.user.create({
        data,
      });
      return { user: this.toDomain(m), firstUser };
    });
  }

  /** Case-insensitive so rows created before email normalization still resolve. */
  async findUserByEmail(email: string): Promise<UserDomain | null> {
    const m = await this.db.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
    });
    return m ? this.toDomain(m) : null;
  }

  async findUserById(id: string): Promise<UserDomain | null> {
    const m = await this.db.user.findUnique({ where: { id } });
    return m ? this.toDomain(m) : null;
  }

  async updateUserName(userId: string, name: string): Promise<UserDomain> {
    const user = await this.db.user.update({ where: { id: userId }, data: { name } });
    return this.toDomain(user);
  }

  async updatePasswordHash(userId: string, passwordHash: string): Promise<void> {
    await this.db.user.update({ where: { id: userId }, data: { passwordHash } });
  }

  /**
   * Locks the user row and answers the state stored under the lock (null when no row matches): the
   * password hash, and whether an administrator has disabled the account.
   *
   * One lock order for every password write (branch fix B1/B2): the user row first, then the rows that
   * hang off it — the reset tokens. `PasswordResetTokenStore.replaceUnused`,
   * `PasswordResetService.confirm` and `AuthService.changePassword` all take it in that order, so a
   * confirmation holding a reset-token row can never wait for a user row a concurrent transaction holds
   * while that transaction waits for the reset-token row (Postgres would abort one of the two).
   *
   * Inside a transaction the lock is also the re-check, and the answer is the row the caller's own checks
   * never saw: a concurrent password write that committed first is visible in `passwordHash`, and a
   * disable that committed first — the admin update takes the same row lock — in `disabled`. One that has
   * not committed yet waits behind this lock. That is what makes a credential the caller verified before
   * the transaction authoritative for its write.
   */
  async lockUser(userId: string): Promise<{ passwordHash: string; disabled: boolean } | null> {
    const rows = await this.db.$queryRaw<{ passwordHash: string; disabled: boolean }[]>`
      SELECT "passwordHash", "disabled" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    return rows[0] ?? null;
  }

  async bumpTokenVersion(userId: string): Promise<number> {
    const m = await this.db.user.update({
      where: { id: userId },
      data: { tokenVersion: { increment: 1 } },
      select: { tokenVersion: true },
    });
    return m.tokenVersion;
  }

  async findAgentById(id: string): Promise<AgentDomain | null> {
    const agent = await this.db.agent.findUnique({
      where: { id, deletedAt: null },
      select: { id: true, slug: true, status: true, apiKeyHash: true },
    });
    return agent;
  }

  async hasGlobalAdminBinding(userId: string): Promise<boolean> {
    const count = await this.db.roleBinding.count({
      where: {
        principalType: 'USER',
        principalId: userId,
        projectId: null,
        role: { key: { in: ['owner', 'admin'] } },
      },
    });
    return count > 0;
  }

  async findAgentByKeyHash(keyHash: string): Promise<AgentDomain | null> {
    const m = await this.db.agent.findFirst({ where: { apiKeyHash: keyHash, deletedAt: null } });
    if (!m) return null;
    return { id: m.id, slug: m.slug, status: m.status, apiKeyHash: m.apiKeyHash, lastUsedAt: m.lastUsedAt };
  }

  /**
   * Records that the agent authenticated at `now` (US-001).
   *
   * One conditional write, never a read-then-write: two concurrent requests from the same agent can both
   * decide the timestamp is stale, and only one of them may move it — the `lastUsedAt <= now - interval`
   * predicate makes the loser a no-op. `deletedAt: null` keeps a tombstone's last use frozen, so a key
   * that raced the delete does not resurrect the column.
   */
  async touchAgentLastUsed(agentId: string, now: Date): Promise<void> {
    await this.db.agent.updateMany({
      where: {
        id: agentId,
        deletedAt: null,
        OR: [
          { lastUsedAt: null },
          { lastUsedAt: { lte: new Date(now.getTime() - AGENT_LAST_USED_WRITE_INTERVAL_MS) } },
        ],
      },
      data: { lastUsedAt: now },
    });
  }

  async findRunnerByKeyHash(keyHash: string): Promise<RunnerDomain | null> {
    const m = await this.db.runner.findUnique({
      where: { apiKeyHash: keyHash },
      select: { id: true, name: true, labels: true, enabled: true, capacity: true },
    });
    return m ?? null;
  }

  async findAgentCapabilities(agentId: string): Promise<string[]> {
    const rows = await this.db.agentCapabilityEntry.findMany({ where: { agentId }, select: { capability: true } });
    return rows.map((c) => c.capability);
  }
}
