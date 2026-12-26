import { Inject, Injectable } from '@nestjs/common';
import { AbstractPrismaRepository, PrismaService, type PrismaModelDelegate } from '@nathapp/nestjs-prisma';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { Prisma, type PrismaClient, type SecretCiTarget as CiTargetRow } from '../../generated/prisma/client';
import { isRecordNotFound } from '../../common/utils/prisma-errors';
import {
  CI_TARGET_LIST_MAX,
  environmentLookupFor,
  nameLookupFor,
  TEMPORARY_FAILURES,
  WRITE_ONLY_FAILURES,
  type CiCredential,
  type CiFailedTarget,
  type CiFailedTargetQuery,
  type CiSyncFailure,
  type CiTarget,
  type CiTargetKind,
  type CiTargetPatch,
  type CiTargetRepos,
  type CiTargetReuse,
  type CiTargetStateGroup,
  type ICiTargetRepository,
  type NewCiTarget,
} from './ci-target.domain';

/** Persistence for CI targets and the GitLab sync credential's metadata. */
@Injectable()
export class PrismaCiTargetRepository
  extends AbstractPrismaRepository<CiTarget, CiTargetRow, string>
  implements ICiTargetRepository
{
  constructor(
    @Inject(TRANSACTION_MANAGER) tx: ITransactionManager,
    private readonly prisma: PrismaService<PrismaClient>,
  ) {
    super(tx);
  }

  protected modelDelegate(client: unknown): PrismaModelDelegate<CiTargetRow, string> {
    return (client as Record<string, unknown>).secretCiTarget as PrismaModelDelegate<CiTargetRow, string>;
  }

  protected toDomain(row: CiTargetRow): CiTarget {
    return { ...row, kind: row.kind as CiTargetKind, lastError: row.lastError as CiSyncFailure | null };
  }

  protected toPersistenceCreate(domain: CiTarget) {
    return { ...domain };
  }

  protected toPersistenceUpdate(patch: Partial<CiTarget>) {
    return { ...patch };
  }

  async lockById(id: string): Promise<CiTarget | null> {
    const rows = await this.prisma.client.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT id FROM "SecretCiTarget" WHERE id = ${id} FOR UPDATE
    `);
    if (rows.length === 0) return null;
    return this.findById(id);
  }

  async listBySecret(secretId: string): Promise<CiTarget[]> {
    const rows = await this.prisma.client.secretCiTarget.findMany({
      where: { secretId },
      orderBy: [{ removing: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      take: CI_TARGET_LIST_MAX,
    });
    return rows.map((row) => this.toDomain(row));
  }

  async countLiveBySecret(secretId: string, outside?: CiTargetRepos): Promise<number> {
    return this.prisma.client.secretCiTarget.count({
      where: {
        secretId,
        removing: false,
        ...(outside && ('repoId' in outside
          ? { repoId: { not: outside.repoId } }
          : { repo: { projectId: { not: outside.projectId } } })),
      },
    });
  }

  async reviseLiveBySecret(
    secretId: string,
    patch: Pick<CiTargetPatch, 'removing'>,
  ): Promise<Array<Pick<CiTarget, 'id' | 'repoId'>>> {
    const rows = await this.lockLiveBySecret(secretId);
    if (rows.length === 0) return rows;
    await this.prisma.client.secretCiTarget.updateMany({
      where: { id: { in: rows.map((row) => row.id) } },
      data: { ...patch, revision: { increment: 1 } },
    });
    return rows;
  }

  async listFailing({ projectId, temporarySince, limit }: CiFailedTargetQuery): Promise<CiFailedTarget[]> {
    const rows = await this.prisma.client.secretCiTarget.findMany({
      where: {
        AND: [
          { lastError: { not: null } },
          { OR: [{ lastError: { notIn: [...TEMPORARY_FAILURES] } }, { failingSince: { lte: temporarySince } }] },
          // In the query, so that rows nobody is shown do not use up the limit: a deleted project's own secrets
          // cannot be opened.
          { OR: [{ lastError: { not: 'project_deleted' } }, { globalSecret: true }] },
          // In the query, so that rows a project may not see do not use up its limit.
          ...(projectId === null ? [] : [{
            repo: { projectId },
            OR: [{ secret: { projectId } }, { secretId: null, globalSecret: false }],
          }]),
        ],
      },
      select: {
        id: true, secretId: true, name: true, globalSecret: true, lastError: true, failingSince: true,
        secret: { select: { name: true, projectId: true, project: { select: { slug: true } } } },
        repo: { select: { owner: true, name: true, projectId: true, project: { select: { slug: true } } } },
      },
      orderBy: [{ failingSince: 'asc' }, { id: 'asc' }],
      take: limit,
    });
    return rows.map(({ id, secretId, name, globalSecret, lastError, failingSince, secret, repo }) => ({
      id, secretId, targetName: name, globalSecret, failingSince,
      failure: lastError as CiSyncFailure,
      secretName: secret?.name ?? null,
      secretProjectId: secret?.projectId ?? null,
      secretProjectSlug: secret?.project?.slug ?? null,
      repo: `${repo.owner}/${repo.name}`,
      repoProjectId: repo.projectId,
      repoProjectSlug: repo.project.slug,
    }));
  }

  async groupStatesBySecrets(secretIds: readonly string[]): Promise<CiTargetStateGroup[]> {
    const groups = await this.prisma.client.secretCiTarget.groupBy({
      by: ['secretId', 'removing', 'lastError', 'managed', 'revision', 'syncedRevision', 'syncedVersion'],
      where: { secretId: { in: [...secretIds] } },
      _count: { _all: true },
    });
    return groups.map(({ _count, secretId, lastError, ...state }) => ({
      ...state,
      secretId: secretId as string,
      lastError: lastError as CiSyncFailure | null,
      count: _count._all,
    }));
  }

  async removeLiveBySecret(secretId: string): Promise<number> {
    const rows = await this.lockLiveBySecret(secretId);
    if (rows.length === 0) return 0;
    const { count } = await this.prisma.client.secretCiTarget.deleteMany({
      where: { id: { in: rows.map((row) => row.id) } },
    });
    return count;
  }

  /** Every one of them, not a page: a row left out would keep an old copy that reads as up to date. */
  private lockLiveBySecret(secretId: string): Promise<Array<Pick<CiTarget, 'id' | 'repoId'>>> {
    return this.prisma.client.$queryRaw<Pick<CiTarget, 'id' | 'repoId'>[]>(Prisma.sql`
      SELECT "id", "repoId" FROM "SecretCiTarget"
      WHERE "secretId" = ${secretId} AND NOT "removing"
      ORDER BY "id" FOR UPDATE
    `);
  }

  async findByDestination(
    repoId: string,
    kind: CiTargetKind,
    environment: string,
    name: string,
  ): Promise<CiTarget | null> {
    const row = await this.prisma.client.secretCiTarget.findUnique({
      where: {
        repoId_kind_environmentLookup_nameLookup: {
          repoId,
          kind,
          environmentLookup: environmentLookupFor(kind, environment),
          nameLookup: nameLookupFor(kind, name),
        },
      },
    });
    return row && this.toDomain(row);
  }

  async insert(data: NewCiTarget): Promise<CiTarget> {
    const row = await this.prisma.client.secretCiTarget.create({
      data: {
        ...data,
        environmentLookup: environmentLookupFor(data.kind, data.environment),
        nameLookup: nameLookupFor(data.kind, data.name),
      },
    });
    return this.toDomain(row);
  }

  async reuse(id: string, data: CiTargetReuse): Promise<CiTarget> {
    const row = await this.prisma.client.secretCiTarget.update({
      where: { id },
      data: {
        ...data,
        removing: false,
        revision: { increment: 1 },
        syncedVersion: null, syncedRevision: null, syncedAt: null, forgeUpdatedAt: null,
        lastError: null, lastErrorAt: null, failedRevision: null, failingSince: null,
      },
    });
    return this.toDomain(row);
  }

  async listByRepoFailed(
    repoId: string,
    failures: readonly CiSyncFailure[],
    afterId?: string,
  ): Promise<Array<Pick<CiTarget, 'id' | 'repoId'>>> {
    return this.prisma.client.secretCiTarget.findMany({
      where: { repoId, lastError: { in: [...failures] }, ...(afterId && { id: { gt: afterId } }) },
      select: { id: true, repoId: true },
      orderBy: { id: 'asc' },
      take: CI_TARGET_LIST_MAX,
    });
  }

  async patch(id: string, patch: CiTargetPatch): Promise<CiTarget | null> {
    try {
      const row = await this.prisma.client.secretCiTarget.update({ where: { id }, data: { ...patch } });
      return this.toDomain(row);
    } catch (error) {
      if (isRecordNotFound(error)) return null;
      throw error;
    }
  }

  async remove(id: string): Promise<boolean> {
    const { count } = await this.prisma.client.secretCiTarget.deleteMany({ where: { id } });
    return count > 0;
  }

  async findRepoProject(repoId: string): Promise<string | null> {
    const row = await this.prisma.client.fleetRepo.findUnique({ where: { id: repoId }, select: { projectId: true } });
    return row?.projectId ?? null;
  }

  async listSweepable(before: Date, limit: number): Promise<Array<Pick<CiTarget, 'id' | 'repoId'>>> {
    const temporary = Prisma.join([...TEMPORARY_FAILURES]);
    const writeOnly = Prisma.join([...WRITE_ONLY_FAILURES]);
    const delivered = Prisma.sql`
      (s."disabledAt" IS NULL AND s."level" = 'STANDARD' AND s."deliveries" @> '["CI_SECRET"]'::jsonb)`;
    // Raw: "up to date" compares a target's columns with each other and with its secret's.
    return this.prisma.client.$queryRaw<Pick<CiTarget, 'id' | 'repoId'>[]>(Prisma.sql`
      SELECT t."id", t."repoId"
      FROM "SecretCiTarget" t
      LEFT JOIN "Secret" s ON s."id" = t."secretId"
      WHERE (t."lastError" IN (${temporary}) AND t."lastErrorAt" < ${before})
        OR (t."updatedAt" < ${before} AND (
          t."removing"
          OR t."secretId" IS NULL
          OR (
            (t."lastError" IS NULL OR t."lastError" IN (${temporary}))
            AND ${delivered} AND (
              t."lastError" IS NOT NULL
              OR t."syncedRevision" IS DISTINCT FROM t."revision"
              OR t."syncedVersion" IS DISTINCT FROM s."version"
            )
          )
          -- A copy still to be taken back. A withdrawn row is no longer marked as koda's.
          OR (
            t."managed" AND NOT ${delivered}
            AND (t."lastError" IS NULL OR t."lastError" IN (${temporary}) OR t."lastError" IN (${writeOnly}))
          )
        ))
      ORDER BY t."updatedAt", t."id"
      LIMIT ${limit}
    `);
  }

  async claimLease(id: string, now: Date, until: Date): Promise<boolean> {
    const { count } = await this.prisma.client.secretCiTarget.updateMany({
      where: { id, OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }] },
      data: { leaseUntil: until },
    });
    return count === 1;
  }

  async releaseLease(id: string, until: Date): Promise<void> {
    await this.prisma.client.secretCiTarget.updateMany({
      where: { id, leaseUntil: until },
      data: { leaseUntil: null },
    });
  }

  async findCredential(repoId: string): Promise<CiCredential | null> {
    return this.prisma.client.fleetRepoCiCredential.findUnique({ where: { repoId } });
  }

  async countCredentialsOutsideStore(storeId: string): Promise<number> {
    return this.prisma.client.fleetRepoCiCredential.count({ where: { storeId: { not: storeId } } });
  }

  async serializeCredentialWrites(repoId: string): Promise<void> {
    // Not a row lock: a save must not hold up the repo delete, which takes the row lock only.
    await this.prisma.client.$executeRaw(Prisma.sql`
      SELECT pg_advisory_xact_lock(hashtextextended(${`ci-sync-credential:${repoId}`}, 0))
    `);
  }

  async lockCredential(repoId: string): Promise<CiCredential | null> {
    const rows = await this.prisma.client.$queryRaw<{ repoId: string }[]>(Prisma.sql`
      SELECT "repoId" FROM "FleetRepoCiCredential" WHERE "repoId" = ${repoId} FOR UPDATE
    `);
    if (rows.length === 0) return null;
    return this.findCredential(repoId);
  }

  async markCredentialInvalid(repoId: string, storeKey: string, at: Date): Promise<void> {
    await this.prisma.client.fleetRepoCiCredential.updateMany({ where: { repoId, storeKey }, data: { invalidAt: at } });
  }

  async upsertCredential(data: CiCredential): Promise<CiCredential> {
    const { repoId, ...fields } = data;
    return this.prisma.client.fleetRepoCiCredential.upsert({
      where: { repoId },
      create: { repoId, ...fields },
      update: fields,
    });
  }

  async removeCredential(repoId: string): Promise<boolean> {
    const { count } = await this.prisma.client.fleetRepoCiCredential.deleteMany({ where: { repoId } });
    return count > 0;
  }
}
