import { Injectable, Logger } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { Agent, AgentCapabilityEntry, PrismaClient } from '../generated/prisma/client';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { TicketStatus } from '../common/enums';
import { KodaError } from '../common/koda-error';
import { lockProjectAgents } from '../common/utils/advisory-lock';
import { accessibleProjectIds, agentHasProjectAccess, listProjectMemberships } from '../permissions/membership.queries';
import { MAX_OPEN_TICKET_REFS } from '../permissions/open-agent-tickets.queries';
import { noProjectAccess, type AgentProjectAccess } from './domain/agent.domain';
import type { ProjectAgentRecord } from './dto/project-agent.dto';

/** An agent row with its capability rows: what a delete answers after re-reading the tombstone. */
export type AgentWithCapabilities = Agent & { capabilities: AgentCapabilityEntry[] };

/**
 * Most binding and project rows one `findProjectAccess` call reads. Listing an installation's project
 * access beyond it is out of scope for this feature (the answer is truncated and a warning is logged,
 * not paginated), so the cap is the same number for both reads.
 */
export const AGENT_PROJECT_ACCESS_READ_CAP = 10_000;

/** The role scope that makes a binding a project grant: a GLOBAL-scope binding is not one. */
const PROJECT_SCOPE = 'PROJECT';

@Injectable()
export class PrismaAgentRepository {
  private readonly logger = new Logger(PrismaAgentRepository.name);

  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  private get db() {
    return this.prisma.client;
  }

  /**
   * Agent accounts US-002: the projects each listed agent may act in, for the whole list in two
   * queries. One binding read (every agent's PROJECT-scope bindings) and one project read (the bound
   * ids, non-deleted only), so listing N agents is not N project queries.
   *
   * Every id in `agentIds` has an entry; an agent with no binding answers
   * `{ projects: [], allProjects: false }`. `projects` is ordered by `name` ascending, and a binding
   * in a soft-deleted project contributes nothing.
   */
  async findProjectAccess(agentIds: readonly string[]): Promise<Map<string, AgentProjectAccess>> {
    const access = new Map<string, AgentProjectAccess>();
    for (const id of agentIds) access.set(id, noProjectAccess());
    if (agentIds.length === 0) return access;

    const bindings = await this.db.roleBinding.findMany({
      where: {
        principalType: 'AGENT',
        principalId: { in: [...agentIds] },
        role: { scope: PROJECT_SCOPE },
      },
      select: { principalId: true, projectId: true },
      take: AGENT_PROJECT_ACCESS_READ_CAP,
    });
    if (bindings.length >= AGENT_PROJECT_ACCESS_READ_CAP) {
      this.logger.warn(
        `findProjectAccess read its ${AGENT_PROJECT_ACCESS_READ_CAP}-row cap for ${agentIds.length} agents and answered a truncated project list`,
      );
    }

    const boundProjectIds = new Map<string, Set<string>>();
    for (const binding of bindings) {
      const entry = access.get(binding.principalId);
      // A binding of an id we were not asked about cannot happen with the `in` filter; guard anyway.
      if (!entry) continue;
      if (binding.projectId === null) {
        entry.allProjects = true;
        continue;
      }
      const bound = boundProjectIds.get(binding.principalId) ?? new Set<string>();
      bound.add(binding.projectId);
      boundProjectIds.set(binding.principalId, bound);
    }

    const projectIds = [...new Set([...boundProjectIds.values()].flatMap((ids) => [...ids]))];
    if (projectIds.length === 0) return access;

    const projects = await this.db.project.findMany({
      where: { id: { in: projectIds }, deletedAt: null },
      select: { id: true, slug: true, name: true },
      // `name` is the order the account row shows; `id` breaks ties so the answer is stable.
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: AGENT_PROJECT_ACCESS_READ_CAP,
    });
    if (projects.length >= AGENT_PROJECT_ACCESS_READ_CAP) {
      this.logger.warn(
        `findProjectAccess read its ${AGENT_PROJECT_ACCESS_READ_CAP}-row project cap for ${agentIds.length} agents and answered a truncated project list`,
      );
    }

    // Invert the bindings once (project → the agents bound to it) so distributing the project rows
    // costs one pass over the name-ordered list instead of scanning that whole list once per agent.
    const agentsByProject = new Map<string, string[]>();
    for (const [agentId, bound] of boundProjectIds) {
      for (const projectId of bound) {
        const owners = agentsByProject.get(projectId);
        if (owners) owners.push(agentId);
        else agentsByProject.set(projectId, [agentId]);
      }
    }

    for (const project of projects) {
      const owners = agentsByProject.get(project.id);
      if (!owners) continue;
      for (const agentId of owners) {
        // `projects` is walked in name order, so each agent's list keeps that order.
        access.get(agentId)?.projects.push({ id: project.id, slug: project.slug, name: project.name });
      }
    }
    return access;
  }

  async findAll() {
    return this.db.agent.findMany({
      where: { deletedAt: null },
      include: { capabilities: true },
    });
  }

  async findBySlug(slug: string) {
    return this.db.agent.findUnique({
      where: { slug, deletedAt: null },
      include: { capabilities: true },
    });
  }

  async findById(id: string) {
    return this.db.agent.findUnique({
      where: { id, deletedAt: null },
      include: { capabilities: true },
    });
  }

  async findBySlugWithCapabilities(slug: string) {
    return this.db.agent.findUnique({
      where: { slug, deletedAt: null },
      include: { capabilities: true },
    });
  }

  async findBySlugScalar(slug: string) {
    return this.db.agent.findUnique({ where: { slug, deletedAt: null } });
  }

  /** `lock` is used inside the caller's transaction to fence capability writes against soft delete. */
  async findByIdScalar(id: string, options?: { lock: boolean }) {
    if (options?.lock) {
      // softDeleteById's UPDATE takes the same row lock. If deletion wins, READ COMMITTED
      // rechecks deletedAt after waiting and answers no live row; otherwise deletion waits
      // until replacement, response loading and audit have all committed.
      const live = await this.db.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "Agent" WHERE "id" = ${id} AND "deletedAt" IS NULL FOR UPDATE
      `;
      if (live.length === 0) return null;
    }
    return this.db.agent.findUnique({ where: { id, deletedAt: null } });
  }

  async create(data: {
    name: string;
    slug: string;
    apiKeyHash: string;
    maxConcurrentTickets?: number;
  }) {
    return this.db.agent.create({ data });
  }

  async updateApiKeyHash(id: string, apiKeyHash: string) {
    return this.db.agent.update({
      where: { id },
      data: { apiKeyHash },
      include: { capabilities: true },
    });
  }

  async updateById(id: string, data: Partial<{ name: string; status: string; maxConcurrentTickets: number }>) {
    return this.db.agent.update({ where: { id }, data, include: { capabilities: true } });
  }

  async update(slug: string, data: Partial<{ name: string; status: string; maxConcurrentTickets: number }>) {
    return this.db.agent.update({
      where: { slug },
      data,
      include: { capabilities: true },
    });
  }

  /**
   * Review P2 remainder (US-007): tombstone the agent instead of deleting the row, so its comments
   * and tickets keep their author. Runs on the caller's transaction (`txManager.run`).
   *
   * The slug is read first and the write is conditional on `deletedAt: null`, so two concurrent
   * deletes cannot both win: the loser's `updateMany` matches no row and answers null. The write
   * renames the slug (`<slug>~deleted-<id>`, which frees the original one) and replaces the key hash
   * with a dead `deleted:` value — no key can hash to it, because lookup is a deterministic HMAC.
   *
   * `updateManyAndReturn` cannot `include` a relation, so the row is re-read for its capabilities.
   * The re-read row carries the renamed slug; the answer restores the slug read before the write, so
   * the caller (response DTO, audit summary) still names the agent as it was when it was deleted.
   */
  async softDeleteById(id: string): Promise<AgentWithCapabilities | null> {
    const existing = await this.db.agent.findFirst({ where: { id, deletedAt: null } });
    if (!existing) return null;

    const written = await this.db.agent.updateMany({
      where: { id, deletedAt: null },
      data: {
        deletedAt: new Date(),
        status: 'OFFLINE',
        slug: `${existing.slug}~deleted-${id}`,
        apiKeyHash: `deleted:${randomBytes(32).toString('hex')}`,
      },
    });
    if (written.count === 0) return null;

    const tombstone = await this.db.agent.findUnique({ where: { id }, include: { capabilities: true } });
    return tombstone ? { ...tombstone, slug: existing.slug } : null;
  }

  /**
   * Permissions P1l (US-005): creation writes capabilities only — an agent's roles are role bindings,
   * so no `AgentRoleEntry` row is created any more.
   *
   * US-003: writes them with one `createMany` call on the ambient client so a failure rolls back as
   * part of the caller's `txManager.run` — never wraps it in a nested `$transaction([...])`, which the
   * caller's transaction manager cannot roll back.
   */
  async createCapabilities(agentId: string, capabilities: string[]) {
    if (capabilities.length === 0) return;
    await this.db.agentCapabilityEntry.createMany({
      data: capabilities.map((capability) => ({ agentId, capability })),
    });
  }

  async replaceCapabilities(agentId: string, capabilities: string[]) {
    await this.db.agentCapabilityEntry.deleteMany({ where: { agentId } });
    if (capabilities.length > 0) {
      await this.db.agentCapabilityEntry.createMany({
        data: capabilities.map((capability) => ({ agentId, capability })),
      });
    }
  }

  async findProjectBySlug(slug: string) {
    return this.db.project.findUnique({ where: { slug } });
  }

  /** Access sources include project-specific and global PROJECT bindings. */
  async isOnProjectRoster(agentId: string, projectId: string): Promise<boolean> {
    return agentHasProjectAccess(this.prisma.client, agentId, projectId);
  }

  /**
   * Serializes roster removal against ticket assignment for the project.
   * Call inside txManager.run only.
   */
  async lockProjectAgents(projectId: string): Promise<void> {
    await lockProjectAgents(this.db, projectId);
  }

  /**
   * S4c US-001: the agent's non-deleted roster projects, ordered by slug.
   * Feeds GET /agents/me; soft-deleted projects never appear.
   */
  async findRosterProjects(agentId: string): Promise<{ slug: string; name: string }[]> {
    const ids = await accessibleProjectIds(this.prisma.client, { type: 'AGENT', id: agentId });
    if (ids.length === 0) return [];
    return this.prisma.client.project.findMany({
      where: { id: { in: ids }, deletedAt: null },
      select: { slug: true, name: true },
      orderBy: { slug: 'asc' },
      take: ids.length,
    });
  }

  async findByProjectSlug(projectSlug: string) {
    const project = await this.db.project.findUnique({
      where: { slug: projectSlug },
      select: { id: true, slug: true },
    });
    if (!project) return null;

    const agents = await this.db.agent.findMany({
      where: {
        deletedAt: null,
        assignedTickets: {
          some: {
            projectId: project.id,
            deletedAt: null,
          },
        },
      },
      include: { capabilities: true },
    });

    return { project, agents };
  }

  async findVerifiedUnassignedTickets(projectId: string) {
    return this.db.ticket.findMany({
      where: {
        projectId,
        status: 'VERIFIED',
        assignedToAgentId: null,
        assignedToUserId: null,
        deletedAt: null,
      },
      include: {
        labels: { include: { label: true } },
      },
    });
  }

  /**
   * US-002: the project's local agent roster — one row per locally bound principal,
   * ordered by agent name, with its capabilities, the adding user's id and
   * name, and a grouped open-ticket summary. Permissions P1l US-006: no `AgentRoleEntry` row is read
   * — an agent's roles are role bindings. "Open" excludes CLOSED, REJECTED,
   * and soft-deleted tickets (soft-deleted rows are filtered server-side, not
   * counted and not surfaced as refs).
   *
   * The open-ticket counts and the ref list come from one grouped query per
   * list call: refs are sorted by `createdAt ASC` and capped at 10 so the
   * total count and the ref list are consistent inside a single snapshot.
   */
  async findProjectRoster(projectId: string): Promise<ProjectAgentRecord[]> {
    const memberships = await listProjectMemberships(this.prisma.client, projectId, 'AGENT');
    if (memberships.length === 0) return [];
    const byId = new Map(memberships.map((row) => [row.principalId, row]));
    const userIds = [...new Set(memberships.flatMap((row) => row.addedByUserId ? [row.addedByUserId] : []))];
    const [agents, users] = await Promise.all([
      this.prisma.client.agent.findMany({
        where: { id: { in: memberships.map((row) => row.principalId) } },
        orderBy: { name: 'asc' },
        select: {
          id: true, slug: true, name: true, status: true,
          lastUsedAt: true,
          capabilities: { select: { capability: true } },
        },
        take: memberships.length,
      }),
      userIds.length === 0 ? Promise.resolve([]) : this.prisma.client.user.findMany({
        where: { id: { in: userIds } }, select: { id: true, name: true }, take: userIds.length,
      }),
    ]);
    const userNames = new Map(users.map((user) => [user.id, user.name]));
    const rosterRows = agents.map((agent) => {
      const membership = byId.get(agent.id);
      if (!membership) {
        throw new KodaError('MEMBERSHIP_NOT_FOUND', `agent ${agent.id} has no source in project ${projectId}`);
      }
      return {
        agent,
        createdAt: membership.since,
        addedById: membership.addedByUserId,
        addedByName: membership.addedByUserId ? userNames.get(membership.addedByUserId) ?? null : null,
      };
    });
    const agentSlugs = rosterRows.map((row) => row.agent.slug);

    const openTickets = await this.db.ticket.findMany({
      where: {
        projectId,
        assignedToAgent: { slug: { in: agentSlugs } },
        status: { notIn: [TicketStatus.CLOSED, TicketStatus.REJECTED] },
        deletedAt: null,
      },
      select: {
        number: true,
        createdAt: true,
        assignedToAgent: { select: { slug: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    const projectKeyRow = await this.db.project.findUnique({
      where: { id: projectId },
      select: { key: true },
    });
    if (!projectKeyRow) {
      throw new KodaError('PROJECT_NOT_FOUND', `project ${projectId} disappeared while reading its agent roster`);
    }
    const projectKey = projectKeyRow.key;

    const byAgent = new Map<string, { count: number; refs: string[] }>();
    for (const slug of agentSlugs) byAgent.set(slug, { count: 0, refs: [] });

    for (const ticket of openTickets) {
      const slug = ticket.assignedToAgent?.slug;
      if (!slug) continue;
      const bucket = byAgent.get(slug);
      if (!bucket) continue;
      bucket.count += 1;
      if (bucket.refs.length < MAX_OPEN_TICKET_REFS) {
        bucket.refs.push(`${projectKey}-${ticket.number}`);
      }
    }

    return rosterRows.map((row) => {
      const bucket = byAgent.get(row.agent.slug) ?? { count: 0, refs: [] };
      return {
        id: row.agent.id,
        slug: row.agent.slug,
        name: row.agent.name,
        status: row.agent.status,
        capabilities: row.agent.capabilities.map((c) => c.capability),
        openTicketCount: bucket.count,
        openTicketRefs: bucket.refs,
        addedAt: row.createdAt,
        addedById: row.addedById,
        addedByName: row.addedByName,
        lastUsedAt: row.agent.lastUsedAt,
      };
    });
  }
}
