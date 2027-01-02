import type { PrRepo } from '../fleet/common/pr-url';
import { Injectable } from '@nestjs/common';
import { PrismaClient } from '../generated/prisma/client';
import { PrismaService } from '@nathapp/nestjs-prisma';
import { TicketLinkDomain } from './domain/ticket-link.domain';

/** More repositories than any project connects; it only bounds the read. */
const MAX_PROJECT_REPOS = 500;

@Injectable()
export class PrismaTicketLinkRepository {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  private get db() {
    return this.prisma.client;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private toDomain(m: any): TicketLinkDomain {
    return {
      id: m.id,
      ticketId: m.ticketId,
      url: m.url,
      provider: m.provider,
      externalRef: m.externalRef ?? null,
      prState: m.prState ?? null,
      prNumber: m.prNumber ?? null,
      prUpdatedAt: m.prUpdatedAt ?? null,
      linkType: m.linkType,
      source: m.source,
      jobId: m.jobId ?? null,
      createdByUserId: m.createdByUserId ?? null,
      createdByAgentId: m.createdByAgentId ?? null,
      createdAt: m.createdAt,
    };
  }

  async findProjectBySlug(slug: string): Promise<{ id: string; key: string } | null> {
    return this.db.project.findFirst({
      where: { slug, deletedAt: null },
      select: { id: true, key: true },
    });
  }

  async findTicketByNumber(
    projectId: string,
    number: number,
  ): Promise<{ id: string } | null> {
    return this.db.ticket.findFirst({
      where: { projectId, number, deletedAt: null },
      select: { id: true },
    });
  }

  async findTicketById(
    id: string,
    projectId: string,
  ): Promise<{ id: string; number: number } | null> {
    return this.db.ticket.findFirst({
      where: { id, projectId, deletedAt: null },
      select: { id: true, number: true },
    });
  }

  /** The repositories connected to the project, as a PR URL is compared with them. */
  async findFleetRepos(projectId: string): Promise<Array<PrRepo & { host: string }>> {
    const rows = await this.db.fleetRepo.findMany({
      where: { projectId },
      select: { provider: true, owner: true, name: true, host: true },
      take: MAX_PROJECT_REPOS,
    });
    return rows.map((row) => ({ ...row, provider: row.provider as PrRepo['provider'] }));
  }

  async findLinkByUrl(
    ticketId: string,
    url: string,
  ): Promise<TicketLinkDomain | null> {
    const m = await this.db.ticketLink.findFirst({
      where: { ticketId, url },
    });
    return m ? this.toDomain(m) : null;
  }

  async createLink(data: {
    ticketId: string;
    url: string;
    provider: string;
    externalRef: string | null;
    linkType: string;
    prNumber: number | null;
    prState: string | null;
    prUpdatedAt: Date | null;
    createdByUserId: string | null;
    createdByAgentId: string | null;
  }): Promise<TicketLinkDomain> {
    const m = await this.db.ticketLink.create({ data });
    return this.toDomain(m);
  }

  async findLinksByTicket(ticketId: string): Promise<TicketLinkDomain[]> {
    const rows = await this.db.ticketLink.findMany({
      where: { ticketId },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map(m => this.toDomain(m));
  }

  async findLinkByIdAndTicket(
    id: string,
    ticketId: string,
  ): Promise<TicketLinkDomain | null> {
    const m = await this.db.ticketLink.findFirst({
      where: { id, ticketId },
    });
    return m ? this.toDomain(m) : null;
  }

  async deleteLink(id: string): Promise<void> {
    await this.db.ticketLink.delete({ where: { id } });
  }

  async findByPrNumber(
    prNumber: number,
    projectId: string,
  ): Promise<TicketLinkDomain | null> {
    const m = await this.db.ticketLink.findFirst({
      where: { prNumber, ticket: { projectId } },
    });
    return m ? this.toDomain(m) : null;
  }
}
