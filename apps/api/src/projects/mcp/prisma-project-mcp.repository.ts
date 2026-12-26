import { Inject, Injectable, Logger } from '@nestjs/common';
import { AbstractPrismaRepository, PrismaService, type PrismaModelDelegate } from '@nathapp/nestjs-prisma';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import {
  Prisma,
  type PrismaClient,
  type ProjectMcpServer as ProjectMcpServerRow,
} from '../../generated/prisma/client';
import { isRecordNotFound } from '../../common/utils/prisma-errors';
import {
  PROJECT_MCP_SERVERS_MAX,
  type IProjectMcpServerRepository,
  type NewProjectMcpServer,
  type PendingMcpToolEntry,
  type ProjectMcpServer,
  type ProjectMcpServerPatch,
  type ProjectMcpTokenScheme,
  type ProjectMcpTransport,
} from './project-mcp.domain';

/**
 * thread-mcp US-003: persistence for a project's HTTP MCP servers.
 *
 * One table, so the generic base supplies `findById` and the transaction manager this module wires,
 * while the project-scoped reads and the tool-state replacement use the Prisma client as an escape
 * hatch. Every write goes through the transparent transaction proxy, so a caller that opens
 * `txManager.run` keeps its server write and its audit entry in one transaction.
 */
@Injectable()
export class PrismaProjectMcpRepository
  extends AbstractPrismaRepository<ProjectMcpServer, ProjectMcpServerRow, string>
  implements IProjectMcpServerRepository
{
  private readonly logger = new Logger(PrismaProjectMcpRepository.name);

  constructor(
    @Inject(TRANSACTION_MANAGER) tx: ITransactionManager,
    private readonly prisma: PrismaService<PrismaClient>,
  ) {
    super(tx);
  }

  protected modelDelegate(client: unknown): PrismaModelDelegate<ProjectMcpServerRow, string> {
    return (client as Record<string, unknown>).projectMcpServer as PrismaModelDelegate<ProjectMcpServerRow, string>;
  }

  protected toDomain(row: ProjectMcpServerRow): ProjectMcpServer {
    return {
      id: row.id,
      projectId: row.projectId,
      serverId: row.serverId,
      url: row.url,
      headers: stringRecord(row.headers),
      tokenHeader: row.tokenHeader,
      authKind: row.authKind as ProjectMcpServer['authKind'],
      oauthGrant: row.oauthGrant as ProjectMcpServer['oauthGrant'],
      oauthClientId: row.oauthClientId,
      oauthScope: row.oauthScope,
      oauthIssuer: row.oauthIssuer,
      tokenScheme: row.tokenScheme as ProjectMcpTokenScheme,
      transport: transportOf(row.transport),
      allowedTools: stringList(row.allowedTools),
      timeoutMs: row.timeoutMs,
      enabled: row.enabled,
      instructions: row.instructions,
      approvedTools: stringRecord(row.approvedTools),
      readOnlyTools: columnsOf(row.readOnlyTools),
      pendingTools: pendingOf(row.pendingTools),
      endpointChangedAt: row.endpointChangedAt ?? null,
      oauthGeneration: row.oauthGeneration,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  protected toPersistenceCreate(domain: ProjectMcpServer) {
    return {
      projectId: domain.projectId,
      serverId: domain.serverId,
      url: domain.url,
      headers: domain.headers as unknown as Prisma.InputJsonValue,
      tokenHeader: domain.tokenHeader,
      authKind: domain.authKind,
      oauthGrant: domain.oauthGrant,
      oauthClientId: domain.oauthClientId,
      oauthScope: domain.oauthScope,
      oauthIssuer: domain.oauthIssuer,
      tokenScheme: domain.tokenScheme,
      transport: domain.transport,
      allowedTools: jsonOrDbNull(domain.allowedTools),
      timeoutMs: domain.timeoutMs,
      enabled: domain.enabled,
      instructions: domain.instructions,
      approvedTools: domain.approvedTools as unknown as Prisma.InputJsonValue,
      readOnlyTools: domain.readOnlyTools as unknown as Prisma.InputJsonValue,
      pendingTools: domain.pendingTools as unknown as Prisma.InputJsonValue,
    };
  }

  protected toPersistenceUpdate(patch: Partial<ProjectMcpServer>) {
    const data: Prisma.ProjectMcpServerUpdateInput = {};
    if (patch.url !== undefined) data.url = patch.url;
    if (patch.headers !== undefined) data.headers = patch.headers as unknown as Prisma.InputJsonValue;
    if (patch.tokenHeader !== undefined) data.tokenHeader = patch.tokenHeader;
    if (patch.authKind !== undefined) data.authKind = patch.authKind;
    if (patch.oauthGrant !== undefined) data.oauthGrant = patch.oauthGrant;
    if (patch.oauthClientId !== undefined) data.oauthClientId = patch.oauthClientId;
    if (patch.oauthScope !== undefined) data.oauthScope = patch.oauthScope;
    if (patch.oauthIssuer !== undefined) data.oauthIssuer = patch.oauthIssuer;
    if (patch.tokenScheme !== undefined) data.tokenScheme = patch.tokenScheme;
    if (patch.transport !== undefined) data.transport = patch.transport;
    if (patch.allowedTools !== undefined) data.allowedTools = jsonOrDbNull(patch.allowedTools);
    if (patch.timeoutMs !== undefined) data.timeoutMs = patch.timeoutMs;
    if (patch.enabled !== undefined) data.enabled = patch.enabled;
    if (patch.instructions !== undefined) data.instructions = patch.instructions;
    if (patch.endpointChangedAt !== undefined) data.endpointChangedAt = patch.endpointChangedAt;
    if (patch.approvedTools !== undefined) data.approvedTools = patch.approvedTools as unknown as Prisma.InputJsonValue;
    if (patch.readOnlyTools !== undefined) data.readOnlyTools = patch.readOnlyTools as unknown as Prisma.InputJsonValue;
    if (patch.pendingTools !== undefined) data.pendingTools = patch.pendingTools as unknown as Prisma.InputJsonValue;
    return data;
  }

  /**
   * The project's servers in `serverId` order. The read is bounded ({@link PROJECT_MCP_SERVERS_MAX}):
   * the table has no other cap, and a request must not answer an unbounded list. One more row than the
   * bound is asked for, so a truncated answer can say so in the log instead of silently dropping a
   * server.
   */
  async listByProject(projectId: string): Promise<ProjectMcpServer[]> {
    const rows = await this.prisma.client.projectMcpServer.findMany({
      where: { projectId },
      orderBy: { serverId: 'asc' },
      take: PROJECT_MCP_SERVERS_MAX + 1,
    });
    if (rows.length > PROJECT_MCP_SERVERS_MAX) {
      this.logger.warn(`Project ${projectId} holds more than ${PROJECT_MCP_SERVERS_MAX} MCP servers; the list answers the first ${PROJECT_MCP_SERVERS_MAX}`);
      return rows.slice(0, PROJECT_MCP_SERVERS_MAX).map((row) => this.toDomain(row));
    }
    return rows.map((row) => this.toDomain(row));
  }

  async findByServerId(projectId: string, serverId: string): Promise<ProjectMcpServer | null> {
    const row = await this.prisma.client.projectMcpServer.findUnique({
      where: { projectId_serverId: { projectId, serverId } },
    });
    return row === null ? null : this.toDomain(row);
  }

  /**
   * The row-id read the callback needs (thread-mcp US-009): a redeemed pending row names the server row, and the
   * redirect it answers needs the project's own name for the server. The generic base supplies the query.
   */
  async findByRowId(serverRowId: string): Promise<ProjectMcpServer | null> {
    return await this.findById(serverRowId);
  }

  /**
   * Review B2: the row an update compares against is read under `SELECT … FOR UPDATE`, inside the caller's
   * `txManager.run`. Two PATCHes of one server therefore serialise: the second one's "did the endpoint change"
   * decision is taken on the state the first one committed, and no approval can slip between the read and the write.
   */
  async lockByServerId(projectId: string, serverId: string): Promise<ProjectMcpServer | null> {
    const rows = await this.prisma.client.$queryRaw<ProjectMcpServerRow[]>(Prisma.sql`
      SELECT * FROM "ProjectMcpServer"
      WHERE "projectId" = ${projectId} AND "serverId" = ${serverId}
      FOR UPDATE
    `);
    const [row] = rows;
    return row === undefined ? null : this.toDomain(row);
  }

  /**
   * Review B8: the create quota's read. The project row is locked FOR UPDATE first, so two creates racing each
   * other take turns and the second sees the server the first inserted. The lock query also decides whether there
   * is a project to create under: a project that is gone, or soft-deleted between the route's resolution and this
   * write, has no row for the lock, so the create is refused — a soft-deleted parent still satisfies the foreign key,
   * and without this check the insert would succeed under a project nobody can see.
   *
   * Answers `null` for such a project, before the count and before any insert.
   */
  async lockProjectAndCountServers(projectId: string): Promise<number | null> {
    const locked = await this.prisma.client.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT "id" FROM "Project" WHERE "id" = ${projectId} AND "deletedAt" IS NULL FOR UPDATE
    `);
    if (locked.length === 0) return null;
    return this.prisma.client.projectMcpServer.count({ where: { projectId } });
  }

  /**
   * The columns the write leaves out keep their row defaults — `headers {}`, `tokenScheme bearer`,
   * `timeoutMs 60000`, `enabled true`, and the empty approval state — so a create body that names only
   * the endpoint still stores the whole server.
   */
  async insert(data: NewProjectMcpServer): Promise<ProjectMcpServer> {
    const row = await this.prisma.client.projectMcpServer.create({
      data: {
        projectId: data.projectId,
        serverId: data.serverId,
        url: data.url,
        ...(data.headers === undefined ? {} : { headers: data.headers as unknown as Prisma.InputJsonValue }),
        tokenHeader: data.tokenHeader ?? null,
        authKind: data.authKind ?? 'static',
        oauthGrant: data.authKind === 'oauth' ? data.oauthGrant ?? null : null,
        oauthClientId: data.authKind === 'oauth' ? data.oauthClientId ?? null : null,
        oauthScope: data.authKind === 'oauth' ? data.oauthScope ?? null : null,
        oauthIssuer: data.authKind === 'oauth' ? data.oauthIssuer ?? null : null,
        ...(data.tokenScheme === undefined ? {} : { tokenScheme: data.tokenScheme }),
        ...(data.transport === undefined ? {} : { transport: data.transport }),
        ...(data.allowedTools === undefined ? {} : { allowedTools: jsonOrDbNull(data.allowedTools) }),
        ...(data.timeoutMs === undefined ? {} : { timeoutMs: data.timeoutMs }),
        ...(data.enabled === undefined ? {} : { enabled: data.enabled }),
        instructions: data.instructions ?? null,
      },
    });
    return this.toDomain(row);
  }

  async patch(
    projectId: string,
    serverId: string,
    patch: ProjectMcpServerPatch,
  ): Promise<ProjectMcpServer | null> {
    try {
      const row = await this.prisma.client.projectMcpServer.update({
        where: { projectId_serverId: { projectId, serverId } },
        data: this.toPersistenceUpdate(patch),
      });
      return this.toDomain(row);
    } catch (error) {
      // A server removed between the caller's read and this write is a 404, not a 500. No patch field
      // is part of a unique key, so a conflict cannot come from here.
      if (isRecordNotFound(error)) return null;
      throw error;
    }
  }

  /**
   * Writes approval state and removes matching current pending entries in one row update. PostgreSQL
   * serializes this with concurrent ingest replacements; the pending array is read from the row being
   * updated, so no pre-update service snapshot can overwrite a newer ingest.
   */
  async approveTools(
    projectId: string,
    serverId: string,
    approvedTools: Record<string, string>,
    readOnlyTools: readonly string[],
    expectedEndpointChangedAt: Date | null,
  ): Promise<ProjectMcpServer | null> {
    const approvedJson = JSON.stringify(approvedTools);
    const readOnlyJson = JSON.stringify(readOnlyTools);
    const rows = await this.prisma.client.$queryRaw<ProjectMcpServerRow[]>(Prisma.sql`
      UPDATE "ProjectMcpServer" AS server
      SET "approvedTools" = ${approvedJson}::jsonb,
          "readOnlyTools" = ${readOnlyJson}::jsonb,
          "pendingTools" = (
            SELECT COALESCE(jsonb_agg(item.entry ORDER BY item.ordinality), '[]'::jsonb)
            FROM jsonb_array_elements(COALESCE(server."pendingTools", '[]'::jsonb))
              WITH ORDINALITY AS item(entry, ordinality)
            WHERE (${approvedJson}::jsonb ->> (item.entry ->> 'name')) IS DISTINCT FROM (item.entry ->> 'schemaHash')
          ),
          "updatedAt" = CURRENT_TIMESTAMP
      WHERE server."projectId" = ${projectId} AND server."serverId" = ${serverId}
        AND server."endpointChangedAt" IS NOT DISTINCT FROM ${expectedEndpointChangedAt}::timestamp(3)
      RETURNING server.*
    `);
    const [row] = rows;
    return row === undefined ? null : this.toDomain(row);
  }

  /**
   * Branch review B4: advances the sign-in generation by one and answers it, inside the caller's transaction.
   *
   * The typed client, so the write is the ordinary guarded path; the caller marks it as bookkeeping, because it is
   * not a domain write — no user can see a counter, and the entry that describes a Disconnect already names the
   * session it removed. Its lock on the server row is the same row the callback locks before it upserts, which is
   * what makes the fence hold.
   */
  async bumpOAuthGeneration(serverRowId: string): Promise<number> {
    const row = await this.prisma.client.projectMcpServer.update({
      where: { id: serverRowId },
      data: { oauthGeneration: { increment: 1 } },
      select: { oauthGeneration: true },
    });
    return row.oauthGeneration;
  }

  async remove(projectId: string, serverId: string): Promise<boolean> {
    // Delete is hard: a project server is configuration, not history. The route's 404 comes from the
    // count, so a second delete of the same name is a 404 rather than a silent success.
    const { count } = await this.prisma.client.projectMcpServer.deleteMany({ where: { projectId, serverId } });
    return count > 0;
  }

  /**
   * The ingest's write (US-008): replaces `pendingTools` with the supplied list minus the names this row has already
   * approved *at the hash the session reports*. Filtering and writing happen in one statement scoped to the project and
   * server, so an ingest racing an approval cannot reintroduce an approved name.
   *
   * The hash is part of the comparison (thread-mcp US-008 F2): a tool whose schema changed hashes differently from the
   * approval on file, so it stays pending and a human can re-approve the new schema. Comparing by name alone would hide
   * every schema change from the approval inbox for good.
   */
  async replacePendingTools(
    projectId: string,
    serverId: string,
    entries: readonly PendingMcpToolEntry[],
    configuredAt: Date | null,
  ): Promise<boolean> {
    const entriesJson = JSON.stringify(entries);
    const rows = await this.prisma.client.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      UPDATE "ProjectMcpServer" AS server
      SET "pendingTools" = (
            SELECT COALESCE(jsonb_agg(item.entry ORDER BY item.ordinality), '[]'::jsonb)
            FROM jsonb_array_elements(${entriesJson}::jsonb)
              WITH ORDINALITY AS item(entry, ordinality)
            WHERE (COALESCE(server."approvedTools", '{}'::jsonb) ->> (item.entry ->> 'name'))
                  IS DISTINCT FROM (item.entry ->> 'schemaHash')
          ),
          "updatedAt" = CURRENT_TIMESTAMP
      WHERE server."projectId" = ${projectId} AND server."serverId" = ${serverId}
        AND (server."endpointChangedAt" IS NULL
          OR server."endpointChangedAt" <= ${configuredAt}::timestamp(3))
      RETURNING server."id"
    `);
    return rows.length > 0;
  }
}

/** A JSON column holding an object of strings; anything else reads as empty. */
function stringRecord(value: Prisma.JsonValue | null | undefined): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const record = Object.create(null) as Record<string, string>;
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') record[key] = entry;
  }
  return record;
}

/** A nullable JSON column holding an array of strings; `null` (SQL NULL) stays null. */
function stringList(value: Prisma.JsonValue | null | undefined): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((entry): entry is string => typeof entry === 'string');
}

/** A JSON column holding an array of strings; anything else reads as empty. */
function columnsOf(value: Prisma.JsonValue | null | undefined): string[] {
  return stringList(value) ?? [];
}

/** A JSON column holding the withheld tool entries; an entry that is not one is dropped. */
function pendingOf(value: Prisma.JsonValue | null | undefined): PendingMcpToolEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: PendingMcpToolEntry[] = [];
  for (const entry of value) {
    const parsed = pendingEntry(entry);
    if (parsed !== null) entries.push(parsed);
  }
  return entries;
}

/** One stored withheld entry, or null when the column holds something else. */
function pendingEntry(value: Prisma.JsonValue): PendingMcpToolEntry | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const fields = ['name', 'reason', 'schemaHash', 'description', 'at'] as const;
  if (!fields.every((field) => typeof value[field] === 'string')) return null;
  return {
    name: value['name'] as string,
    reason: value['reason'] as string,
    schemaHash: value['schemaHash'] as string,
    description: value['description'] as string,
    at: value['at'] as string,
  };
}

/** A nullable tool list: SQL NULL for "no restriction", the array otherwise. */
function jsonOrDbNull(value: string[] | null): Prisma.NullableJsonNullValueInput | Prisma.InputJsonValue {
  return value === null ? Prisma.DbNull : (value as unknown as Prisma.InputJsonValue);
}

/**
 * thread-mcp US-002: the stored transport, read defensively.
 *
 * The column is unconstrained text, so a value this app did not write is not trusted: only `sse` is a transport
 * other than the one every server spoke before the column existed, and anything else reads as `http` — the
 * default a row without the value behaves as.
 */
function transportOf(value: string): ProjectMcpTransport {
  return value === 'sse' ? 'sse' : 'http';
}
