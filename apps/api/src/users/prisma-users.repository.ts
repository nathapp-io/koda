import { Injectable, Logger } from '@nestjs/common';
import { Paginate, PrismaService } from '@nathapp/nestjs-prisma';
import type { IPageOption } from '@nathapp/nestjs-common';
import type { IPageResult } from '@nathapp/nestjs-data';
import { Prisma, PrismaClient } from '../generated/prisma/client';
import { GlobalLock, lockGlobal } from '../common/utils/advisory-lock';
import { MEMBERSHIP_READ_CAP } from '../permissions/membership.queries';
import { UserAdminRecord, UserAdminWrite, UserListFilters } from './domain/user-admin.domain';

const factorInclude = { twoFactor: { select: { enabledAt: true } }, _count: { select: { passkeys: true } } } as const;
type UserWithFactor = Prisma.UserGetPayload<{ include: typeof factorInclude }>;

@Injectable()
export class PrismaUsersRepository {
  private readonly logger = new Logger(PrismaUsersRepository.name);
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  private get db() {
    return this.prisma.client;
  }

  private toRecord(m: UserWithFactor): UserAdminRecord {
    return {
      id: m.id, email: m.email, name: m.name,
      twoFactorEnabled: m.twoFactor !== null && m.twoFactor.enabledAt !== null,
      passkeyCount: m._count.passkeys,
      disabled: m.disabled, createdAt: m.createdAt, updatedAt: m.updatedAt,
    };
  }

  async findUserPage(filters: UserListFilters, page: IPageOption): Promise<IPageResult<UserAdminRecord>> {
    const where: Prisma.UserWhereInput = filters.email
      ? { email: { contains: filters.email, mode: 'insensitive' } }
      : {};
    const rows = await Paginate(this.db.user, page, { where, include: factorInclude, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    return rows.remap((m: UserWithFactor) => this.toRecord(m));
  }

  async findById(id: string): Promise<UserAdminRecord | null> {
    const m = await this.db.user.findUnique({ where: { id }, include: factorInclude });
    return m ? this.toRecord(m) : null;
  }

  /** Case-insensitive: the unique index is case-sensitive, the product is not. */
  async findByEmail(email: string): Promise<{ id: string } | null> {
    const m = await this.db.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
      select: { id: true },
    });
    return m;
  }

  async createUser(data: { email: string; name: string; passwordHash: string }): Promise<UserAdminRecord> {
    return this.toRecord(await this.db.user.create({ data, include: factorInclude }));
  }

  async countActiveAdmins(): Promise<number> {
    const bindings = await this.db.roleBinding.findMany({
      where: { principalType: 'USER', projectId: null, role: { key: { in: ['owner', 'admin'] } } },
      select: { principalId: true },
      take: MEMBERSHIP_READ_CAP,
    });
    if (bindings.length >= MEMBERSHIP_READ_CAP) {
      this.logger.warn(`countActiveAdmins read its ${MEMBERSHIP_READ_CAP}-row cap for global admins and answered the first page`);
    }
    return this.db.user.count({
      where: { id: { in: [...new Set(bindings.map((binding) => binding.principalId))] }, disabled: false },
    });
  }

  async updateUser(id: string, write: UserAdminWrite): Promise<UserAdminRecord> {
    const m = await this.db.user.update({
      where: { id },
      include: factorInclude,
      data: {
        ...(write.disabled !== undefined && { disabled: write.disabled }),
        ...(write.bumpTokenVersion && { tokenVersion: { increment: 1 } }),
      },
    });
    return this.toRecord(m);
  }

  /** Session/password/reset fence, acquired before reading or clearing dependent auth state. */
  async lockUser(userId: string): Promise<boolean> {
    const rows = await this.db.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    return rows.length > 0;
  }

  /** Serializes last-admin checks. Call inside txManager.run only. */
  async lockUserAdministration(): Promise<void> {
    await lockGlobal(this.db, GlobalLock.USER_ADMINISTRATION);
  }
}
