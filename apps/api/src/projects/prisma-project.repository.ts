import { Injectable } from '@nestjs/common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { Project, PrismaClient } from '../generated/prisma/client';
import {
  accessibleProjectIds,
  agentHasProjectAccess,
  userProjectRole,
} from '../permissions/membership.queries';
import type { PrincipalRef } from '../permissions/permissions.types';
import { ProjectDomain, CreateProjectData } from './domain/project.domain';

@Injectable()
export class PrismaProjectRepository {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  private toDomain(m: Project): ProjectDomain {
    return {
      id: m.id,
      name: m.name,
      slug: m.slug,
      key: m.key,
      description: m.description,
      brief: m.brief,
      gitRemoteUrl: m.gitRemoteUrl,
      autoIndexOnClose: m.autoIndexOnClose,
      autoAssign: m.autoAssign,
      graphifyEnabled: m.graphifyEnabled,
      graphifyLastImportedAt: m.graphifyLastImportedAt,
      ciWebhookToken: m.ciWebhookToken,
      webEnabled: m.webEnabled,
      webSearchBackend: m.webSearchBackend,
      webSearchBaseUrl: m.webSearchBaseUrl,
      threadPrKodaLink: m.threadPrKodaLink,
      recommendedProfiles: m.recommendedProfiles,
      deletedAt: m.deletedAt,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
    };
  }

  async findLiveById(id: string): Promise<ProjectDomain | null> {
    const model = await this.prisma.client.project.findFirst({ where: { id, deletedAt: null } });
    return model ? this.toDomain(model) : null;
  }

  async isAccessible(principal: PrincipalRef, projectId: string): Promise<boolean> {
    const ids = await accessibleProjectIds(this.prisma.client, principal);
    return ids.includes(projectId);
  }

  async findBySlug(slug: string): Promise<ProjectDomain | null> {
    const model = await this.prisma.client.project.findUnique({ where: { slug } });
    return model ? this.toDomain(model) : null;
  }

  /**
   * thread-web-tools US-002 (review B3): the project read under `SELECT … FOR UPDATE`, so the stored
   * web settings a patch validates against cannot be changed by a concurrent PATCH before that patch
   * writes. Call it inside `txManager.run` — the lock is held until the transaction ends, and the
   * read after it is the state the writer commits from.
   */
  async lockBySlug(slug: string): Promise<ProjectDomain | null> {
    const rows = await this.prisma.client.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "Project" WHERE "slug" = ${slug} FOR UPDATE`;
    if (rows.length === 0) return null;
    return this.findBySlug(slug);
  }

  async findByKey(key: string): Promise<ProjectDomain | null> {
    const model = await this.prisma.client.project.findUnique({ where: { key } });
    return model ? this.toDomain(model) : null;
  }

  async findAll(): Promise<ProjectDomain[]> {
    const models = await this.prisma.client.project.findMany({
      where: { deletedAt: null },
    });
    return models.map((m) => this.toDomain(m));
  }

  async createProject(data: CreateProjectData): Promise<ProjectDomain> {
    const model = await this.prisma.client.project.create({ data });
    return this.toDomain(model);
  }

  async updateBySlug(
    slug: string,
    data: Partial<Omit<ProjectDomain, 'id' | 'createdAt' | 'updatedAt'>>,
  ): Promise<ProjectDomain> {
    const model = await this.prisma.client.project.update({ where: { slug }, data });
    return this.toDomain(model);
  }

  /** One statement binds the deletion to the authorized identity, even if its slug changes. */
  async softDeleteById(id: string): Promise<ProjectDomain | null> {
    const [model] = await this.prisma.client.project.updateManyAndReturn({
      where: { id, deletedAt: null },
      data: { deletedAt: new Date() },
    });
    return model ? this.toDomain(model) : null;
  }

  async findAllIds(): Promise<{ id: string }[]> {
    return this.prisma.client.project.findMany({ where: { deletedAt: null }, select: { id: true } });
  }

  /**
   * US-002: list every non-deleted project the given user principal may act in.
   * Soft-deleted projects never appear, even for a member.
   */
  async findAllForUser(userId: string): Promise<ProjectDomain[]> {
    return this.findAllAccessible({ type: 'USER', id: userId });
  }

  /**
   * The caller's display project role over its PROJECT-scope bindings, in this project
   * and `projectId`-null. `null` when it has none.
   */
  async findMembershipRole(projectId: string, userId: string): Promise<string | null> {
    return userProjectRole(this.prisma.client, userId, projectId);
  }

  /**
   * Agent reach comes from PROJECT-scope bindings in the project or globally.
   * Global project bindings count only in live projects.
   */
  async isAgentOnRoster(projectId: string, agentId: string): Promise<boolean> {
    return agentHasProjectAccess(this.prisma.client, agentId, projectId);
  }

  /**
   * S4c US-001: every non-deleted project the agent may act in, in
   * `accessibleProjectIds` order.
   */
  async findAllForAgent(agentId: string): Promise<ProjectDomain[]> {
    return this.findAllAccessible({ type: 'AGENT', id: agentId });
  }

  /**
   * US-002: the access-source read both list methods share. The ids come from
   * the binding-only queries (every
   * non-deleted project for a `projectId`-null PROJECT binding), and the rows
   * are then read in ascending id order.
   */
  private async findAllAccessible(principal: PrincipalRef): Promise<ProjectDomain[]> {
    const ids = await accessibleProjectIds(this.prisma.client, principal);
    const models = await this.prisma.client.project.findMany({
      where: { deletedAt: null, id: { in: ids } },
      orderBy: { id: 'asc' },
    });
    return models.map((m) => this.toDomain(m));
  }
}
