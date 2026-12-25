import { Inject, Injectable } from '@nestjs/common';
import { resolvePageOption, type IPageOption } from '@nathapp/nestjs-common';
import {
  AbstractPrismaRepository,
  Paginate,
  PrismaService,
  type PrismaModelDelegate,
} from '@nathapp/nestjs-prisma';
import { TRANSACTION_MANAGER, type IPageResult, type ITransactionManager } from '@nathapp/nestjs-data';
import { Prisma, type PrismaClient, type Secret as SecretRow } from '../../generated/prisma/client';
import { isRecordNotFound } from '../../common/utils/prisma-errors';
import type { SecretLevel } from '../../config/secret-stores.config';
import { GLOBAL_SCOPE_KEY, scopeKeyFor } from '../provider-credentials/provider-credential.domain';
import {
  SECRET_DELIVERIES,
  SECRET_PAGE_SIZE_MAX,
  type ISecretRepository,
  type NewSecret,
  type Secret,
  type SecretDelivery,
  type SecretPatch,
  type SecretScope,
  type SecretValueRef,
} from './secret.domain';

/** Names repeat across a project's scopes, so `id` is what keeps a page boundary stable. */
const SECRET_ORDER_BY: Prisma.SecretOrderByWithRelationInput[] = [{ name: 'asc' }, { id: 'asc' }];

/** How many of a deleted repo's values are cleaned up. */
const REPO_VALUE_REFS_MAX = 1000;

/** `scopeKeyFor` words its refusal for provider keys, so a secret is checked here first. */
function assertScopeColumns(scope: SecretScope, projectId?: string | null, repoId?: string | null): void {
  if (scope === 'REPO' && (!projectId || !repoId)) {
    throw new Error('a REPO secret requires projectId and repoId');
  }
  if (scope === 'PROJECT' && !projectId) {
    throw new Error('a PROJECT secret requires projectId');
  }
}

/** The stored column is free JSON; anything that is not a known delivery name is left out. */
function readDeliveries(value: unknown): SecretDelivery[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is SecretDelivery =>
    (SECRET_DELIVERIES as readonly unknown[]).includes(entry),
  );
}

/** The scope columns a row holds after a patch; a column its new scope does not use is cleared. */
function patchedScope(current: SecretRow, patch: SecretPatch) {
  const scope = patch.scope ?? (current.scope as SecretScope);
  const projectId = scope === 'GLOBAL' ? null : patch.projectId === undefined ? current.projectId : patch.projectId;
  const repoId = scope !== 'REPO' ? null : patch.repoId === undefined ? current.repoId : patch.repoId;
  assertScopeColumns(scope, projectId, repoId);
  return { scope, projectId, repoId, scopeKey: scopeKeyFor({ scope, projectId, repoId }) };
}

/** Persistence for secret metadata. */
@Injectable()
export class PrismaSecretRepository
  extends AbstractPrismaRepository<Secret, SecretRow, string>
  implements ISecretRepository
{
  constructor(
    @Inject(TRANSACTION_MANAGER) tx: ITransactionManager,
    private readonly prisma: PrismaService<PrismaClient>,
  ) {
    super(tx);
  }

  protected modelDelegate(client: unknown): PrismaModelDelegate<SecretRow, string> {
    return (client as Record<string, unknown>).secret as PrismaModelDelegate<SecretRow, string>;
  }

  protected toDomain(row: SecretRow): Secret {
    return {
      ...row,
      scope: row.scope as SecretScope,
      level: row.level as SecretLevel,
      deliveries: readDeliveries(row.deliveries),
    };
  }

  protected toPersistenceCreate(domain: Secret) {
    return { ...domain };
  }

  protected toPersistenceUpdate(patch: Partial<Secret>) {
    return { ...patch };
  }

  async lockById(id: string): Promise<Secret | null> {
    const rows = await this.prisma.client.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT id FROM "Secret" WHERE id = ${id} FOR UPDATE
    `);
    if (rows.length === 0) return null;
    return this.findById(id);
  }

  /** One primary-key read of a single column, so this module depends on no fleet-repo service. */
  async findRepoProject(repoId: string): Promise<string | null> {
    const row = await this.prisma.client.fleetRepo.findUnique({
      where: { id: repoId },
      select: { projectId: true },
    });
    return row?.projectId ?? null;
  }

  async listGlobal(page: IPageOption): Promise<IPageResult<Secret>> {
    return this.listPage({ scopeKey: GLOBAL_SCOPE_KEY }, page);
  }

  async listForProject(projectId: string, page: IPageOption): Promise<IPageResult<Secret>> {
    // REPO rows carry their project too, so one project filter answers both project scopes.
    return this.listPage({ projectId }, page);
  }

  private async listPage(where: Prisma.SecretWhereInput, page: IPageOption): Promise<IPageResult<Secret>> {
    const { current, size } = resolvePageOption(page, SECRET_PAGE_SIZE_MAX);
    const rows = await Paginate(
      this.prisma.client.secret,
      { current, size },
      { where, orderBy: SECRET_ORDER_BY },
    );
    return rows.remap((row: SecretRow) => this.toDomain(row));
  }

  async insert(data: NewSecret): Promise<Secret> {
    assertScopeColumns(data.scope, data.projectId, data.repoId);
    const row = await this.prisma.client.secret.create({
      data: {
        id: data.id,
        scope: data.scope,
        scopeKey: scopeKeyFor(data),
        projectId: data.projectId ?? null,
        repoId: data.repoId ?? null,
        name: data.name,
        level: data.level,
        deliveries: [...data.deliveries],
        storeId: data.storeId,
        storeKey: data.storeKey,
        version: 1,
        createdById: data.createdById,
        updatedById: data.createdById,
      },
    });
    return this.toDomain(row);
  }

  async patch(id: string, patch: SecretPatch): Promise<Secret | null> {
    const { scope, projectId, repoId, deliveries, ...fields } = patch;
    const movesScope = scope !== undefined || projectId !== undefined || repoId !== undefined;
    let scopeData: ReturnType<typeof patchedScope> | undefined;
    if (movesScope) {
      const current = await this.prisma.client.secret.findUnique({ where: { id } });
      if (!current) return null;
      scopeData = patchedScope(current, patch);
    }
    try {
      const row = await this.prisma.client.secret.update({
        where: { id },
        data: { ...fields, ...scopeData, ...(deliveries && { deliveries: [...deliveries] }) },
      });
      return this.toDomain(row);
    } catch (error) {
      // A secret deleted between the caller's read and this write is a 404, not a 500.
      if (isRecordNotFound(error)) return null;
      throw error;
    }
  }

  async remove(id: string): Promise<boolean> {
    const { count } = await this.prisma.client.secret.deleteMany({ where: { id } });
    return count > 0;
  }

  async listValueRefsOfRepo(repoId: string): Promise<SecretValueRef[]> {
    const rows = await this.prisma.client.secret.findMany({
      where: { repoId },
      select: { id: true, storeId: true, storeKey: true },
      orderBy: { id: 'asc' },
      take: REPO_VALUE_REFS_MAX,
    });
    return rows.map(({ id, storeId, storeKey }) => ({ secretId: id, storeId, storeKey }));
  }

  async countOffBoundStore(level: SecretLevel, boundStoreId: string): Promise<number> {
    return this.prisma.client.secret.count({ where: { level, storeId: { not: boundStoreId } } });
  }
}
