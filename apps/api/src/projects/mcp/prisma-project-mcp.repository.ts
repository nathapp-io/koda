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
      tokenScheme: row.tokenScheme as ProjectMcpTokenScheme,
      allowedTools: stringList(row.allowedTools),
      timeoutMs: row.timeoutMs,
      enabled: row.enabled,
      instructions: row.instructions,
      approvedTools: stringRecord(row.approvedTools),
      readOnlyTools: columnsOf(row.readOnlyTools),
      pendingTools: pendingOf(row.pendingTools),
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
      tokenScheme: domain.tokenScheme,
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
    if (patch.tokenScheme !== undefined) data.tokenScheme = patch.tokenScheme;
    if (patch.allowedTools !== undefined) data.allowedTools = jsonOrDbNull(patch.allowedTools);
    if (patch.timeoutMs !== undefined) data.timeoutMs = patch.timeoutMs;
    if (patch.enabled !== undefined) data.enabled = patch.enabled;
    if (patch.instructions !== undefined) data.instructions = patch.instructions;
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
        ...(data.tokenScheme === undefined ? {} : { tokenScheme: data.tokenScheme }),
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

  async remove(projectId: string, serverId: string): Promise<boolean> {
    // Delete is hard: a project server is configuration, not history. The route's 404 comes from the
    // count, so a second delete of the same name is a 404 rather than a silent success.
    const { count } = await this.prisma.client.projectMcpServer.deleteMany({ where: { projectId, serverId } });
    return count > 0;
  }

  /**
   * The ingest's write (US-008): `pendingTools` is the whole array, replaced in one statement scoped to
   * the project and the server. A project without that server answers false and touches nothing —
   * a runner's withheld list is untrusted input, never a create.
   */
  async replacePendingTools(
    projectId: string,
    serverId: string,
    entries: readonly PendingMcpToolEntry[],
  ): Promise<boolean> {
    const { count } = await this.prisma.client.projectMcpServer.updateMany({
      where: { projectId, serverId },
      data: { pendingTools: entries as unknown as Prisma.InputJsonValue },
    });
    return count > 0;
  }
}

/** A JSON column holding an object of strings; anything else reads as empty. */
function stringRecord(value: Prisma.JsonValue | null | undefined): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const record: Record<string, string> = {};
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
