import { Injectable } from '@nestjs/common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import type { PrismaClient } from '../generated/prisma/client';
import { accessibleProjectIds } from '../permissions/membership.queries';
import { visibleRequestWhere } from '../approvals/approval-visibility';
import { readPrincipalNames, readTicketLabels } from '../common/utils/event-labels';
import { fleetTypeOfKey } from '../fleet/approvals/domain/approval.domain';
import { jobFeatureFor, readableThreadWhere } from '../fleet/common/readable-thread';
import { findAttentionFailureIds } from '../fleet/jobs/attention-failures.query';
import {
  ACTIVE_JOB_STATES, OPEN_TICKET_STATUSES, type HomeActivityRow, type HomeApprovalRow, type HomeApprovalScope,
  type HomeCaller, type HomeJobRow, type HomeMissionRow, type HomeProjectRow, type HomeTicketRow,
} from './home.types';

const NEWEST_FIRST = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];
const JOB_NEWEST = (field: 'queuedAt' | 'finishedAt') => [{ [field]: 'desc' as const }, { id: 'desc' as const }];

@Injectable()
export class PrismaHomeRepository {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  /**
   * The caller's projects: every live project for a global admin (mirrors
   * ProjectsService.findAllForPrincipal); otherwise the live projects the
   * caller's PROJECT-scope bindings name, where a `projectId`-null project binding reaches
   * every live project (US-002).
   */
  async findProjects(caller: HomeCaller): Promise<HomeProjectRow[]> {
    const accessibleIds = caller.globalAdmin
      ? null
      : await accessibleProjectIds(this.prisma.client, { type: 'USER', id: caller.id });
    return this.prisma.client.project.findMany({
      where: {
        deletedAt: null,
        ...(accessibleIds === null ? {} : { id: { in: accessibleIds } }),
      },
      select: { id: true, name: true, key: true, slug: true, description: true },
      orderBy: { name: 'asc' },
    });
  }

  async findMyTickets(userId: string, projectIds: string[], take: number): Promise<HomeTicketRow[]> {
    return this.prisma.client.ticket.findMany({
      where: {
        assignedToUserId: userId,
        deletedAt: null,
        projectId: { in: projectIds },
        status: { in: [...OPEN_TICKET_STATUSES] },
      },
      select: {
        id: true, projectId: true, number: true, type: true, title: true, status: true, priority: true, updatedAt: true,
        project: { select: { key: true, slug: true } },
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take,
    });
  }

  async countMyTickets(userId: string, projectIds: string[]): Promise<number> {
    return this.prisma.client.ticket.count({
      where: {
        assignedToUserId: userId,
        deletedAt: null,
        projectId: { in: projectIds },
        status: { in: [...OPEN_TICKET_STATUSES] },
      },
    });
  }


  async findPendingApprovals(scope: HomeApprovalScope, take: number): Promise<HomeApprovalRow[]> {
    const rows = await this.prisma.client.approvalRequest.findMany({
      where: visibleRequestWhere(scope.visibility, { status: 'pending' }),
      select: {
        id: true, permissionKey: true, projectId: true, createdAt: true, expiresAt: true,
        fleetAsk: { select: { jobId: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take,
    });
    return rows.map((row) => ({
      id: row.id, permissionKey: row.permissionKey, type: fleetTypeOfKey(row.permissionKey),
      projectId: row.projectId, jobId: row.fleetAsk?.jobId ?? null,
      requestedAt: row.createdAt, expiresAt: row.expiresAt,
    }));
  }

  async countPendingApprovals(scope: HomeApprovalScope): Promise<number> {
    return this.prisma.client.approvalRequest.count({ where: visibleRequestWhere(scope.visibility, { status: 'pending' }) });
  }

  private static toJobRow = (r: {
    id: string; projectId: string; feature: string; command: string; state: string; stateReason: string | null;
    costSpentUsd: { toString(): string }; resultPrUrl: string | null; queuedAt: Date; finishedAt: Date | null;
    project: { slug: string }; thread: { title: string } | null;
  }): HomeJobRow => {
    const { thread, ...row } = r;
    return { ...row, feature: jobFeatureFor(r, thread !== null), threadTitle: thread?.title ?? null, costSpentUsd: r.costSpentUsd.toString() };
  };

  async findFailedJobs(projectIds: string[], since: Date, take: number, viewerId: string): Promise<HomeJobRow[]> {
    const failureIds = await findAttentionFailureIds(this.prisma.client, { projectIds, finishedSince: since });
    if (!failureIds.length) return [];
    const rows = await this.prisma.client.fleetJob.findMany({
      where: { id: { in: failureIds } },
      select: {
        id: true, projectId: true, feature: true, command: true, state: true, stateReason: true, costSpentUsd: true,
        resultPrUrl: true, queuedAt: true, finishedAt: true,
        project: { select: { slug: true } },
        thread: { where: readableThreadWhere(viewerId), select: { title: true } },
      },
      orderBy: JOB_NEWEST('finishedAt'),
      take,
    });
    return rows.map(PrismaHomeRepository.toJobRow);
  }

  async countFailedJobs(projectIds: string[], since: Date): Promise<number> {
    const failureIds = await findAttentionFailureIds(this.prisma.client, { projectIds, finishedSince: since });
    if (!failureIds.length) return 0;
    return this.prisma.client.fleetJob.count({ where: { id: { in: failureIds } } });
  }

  async findBlockedJobs(jobIds: string[], take: number, viewerId: string): Promise<HomeJobRow[]> {
    if (!jobIds.length) return [];
    const rows = await this.prisma.client.fleetJob.findMany({
      where: { id: { in: jobIds }, state: { in: [...ACTIVE_JOB_STATES] } },
      select: {
        id: true, projectId: true, feature: true, command: true, state: true, stateReason: true, costSpentUsd: true,
        resultPrUrl: true, queuedAt: true, finishedAt: true,
        project: { select: { slug: true } },
        thread: { where: readableThreadWhere(viewerId), select: { title: true } },
      },
      orderBy: JOB_NEWEST('queuedAt'),
      take,
    });
    return rows.map(PrismaHomeRepository.toJobRow);
  }

  async countBlockedJobs(jobIds: string[]): Promise<number> {
    if (!jobIds.length) return 0;
    return this.prisma.client.fleetJob.count({
      where: { id: { in: jobIds }, state: { in: [...ACTIVE_JOB_STATES] } },
    });
  }

  async countOpenTicketsByProject(projectIds: string[]): Promise<Map<string, number>> {
    if (!projectIds.length) return new Map();
    const rows = await this.prisma.client.ticket.groupBy({
      by: ['projectId'],
      where: { deletedAt: null, projectId: { in: projectIds }, status: { in: [...OPEN_TICKET_STATUSES] } },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.projectId, r._count._all]));
  }

  /** Attention jobs per project: recent failures plus jobs still waiting on a pending approval. */
  async countAttentionJobsByProject(projectIds: string[], since: Date, blockedJobIds: string[]): Promise<Map<string, number>> {
    if (!projectIds.length) return new Map();
    const failureIds = await findAttentionFailureIds(this.prisma.client, { projectIds, finishedSince: since });
    const or: Array<Record<string, unknown>> = [];
    if (failureIds.length) or.push({ id: { in: failureIds } });
    if (blockedJobIds.length) or.push({ id: { in: blockedJobIds }, state: { in: [...ACTIVE_JOB_STATES] } });
    if (!or.length) return new Map();
    const rows = await this.prisma.client.fleetJob.groupBy({
      by: ['projectId'],
      where: { projectId: { in: projectIds }, OR: or },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.projectId, r._count._all]));
  }

  private missionNeedingYouWhere(projectIds: string[]) {
    return {
      projectId: { in: projectIds },
      OR: [
        { state: 'PAUSED', OR: [{ stopReason: { not: null } }, { stopDetail: { not: null } }] },
        { state: { in: ['RUNNING', 'PAUSED'] }, items: { some: { answer: null } } },
      ],
    };
  }

  async findMissionsNeedingYou(projectIds: string[], take: number): Promise<HomeMissionRow[]> {
    if (!projectIds.length) return [];
    const rows = await this.prisma.client.fleetMission.findMany({
      where: this.missionNeedingYouWhere(projectIds),
      select: {
        id: true, projectId: true, name: true, state: true, stopReason: true, stopDetail: true, createdAt: true,
        project: { select: { slug: true } },
        _count: { select: { items: { where: { answer: null } } } },
      },
      orderBy: [{ state: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }],
      take,
    });
    return rows.map((row) => ({
      id: row.id, projectId: row.projectId, name: row.name, state: row.state as HomeMissionRow['state'],
      stopReason: row.stopReason, stopDetail: row.stopDetail, createdAt: row.createdAt,
      project: row.project, openItems: row._count.items,
    }));
  }

  async countMissionsNeedingYou(projectIds: string[]): Promise<number> {
    if (!projectIds.length) return 0;
    return this.prisma.client.fleetMission.count({ where: this.missionNeedingYouWhere(projectIds) });
  }

  async findRecentActivity(projectIds: string[], takePerTable: number): Promise<{
    ticketEvents: HomeActivityRow[];
    agentEvents: HomeActivityRow[];
    decisionEvents: HomeActivityRow[];
  }> {
    if (!projectIds.length) return { ticketEvents: [], agentEvents: [], decisionEvents: [] };
    const where = { projectId: { in: projectIds } };
    const [ticketEvents, agentEvents, decisionEvents] = await Promise.all([
      this.prisma.client.ticketEvent.findMany({
        where, select: { id: true, projectId: true, action: true, actorId: true, ticketId: true, createdAt: true },
        orderBy: NEWEST_FIRST, take: takePerTable,
      }),
      this.prisma.client.agentEvent.findMany({
        where, select: { id: true, projectId: true, action: true, actorId: true, createdAt: true },
        orderBy: NEWEST_FIRST, take: takePerTable,
      }),
      this.prisma.client.decisionEvent.findMany({
        where, select: { id: true, projectId: true, action: true, agentId: true, createdAt: true },
        orderBy: NEWEST_FIRST, take: takePerTable,
      }),
    ]);
    const actorIds = [
      ...ticketEvents.map((event) => event.actorId),
      ...agentEvents.map((event) => event.actorId),
      ...decisionEvents.map((event) => event.agentId),
    ];
    const ticketIds = ticketEvents.flatMap((event) => event.ticketId ? [event.ticketId] : []);
    const [principalNames, ticketLabels] = await Promise.all([
      readPrincipalNames(this.prisma.client, actorIds),
      readTicketLabels(this.prisma.client, ticketIds),
    ]);
    const actorName = (id: string) => principalNames.get(id) ?? null;
    const ticketLabel = (id: string | null) => (id ? ticketLabels.get(id) : undefined);

    return {
      ticketEvents: ticketEvents.map((e) => {
        const label = ticketLabel(e.ticketId);
        return { ...e, eventType: 'ticket_event' as const, actorName: actorName(e.actorId), ticketRef: label?.ref ?? null, ticketTitle: label?.title ?? null, ticketDeleted: label?.deleted ?? false };
      }),
      agentEvents: agentEvents.map((e) => ({
        ...e, eventType: 'agent_event' as const, ticketId: null, actorName: actorName(e.actorId), ticketRef: null, ticketTitle: null, ticketDeleted: false,
      })),
      decisionEvents: decisionEvents.map((e) => ({
        id: e.id, projectId: e.projectId, eventType: 'decision_event' as const, action: e.action,
        actorId: e.agentId, ticketId: null, actorName: actorName(e.agentId), ticketRef: null, ticketTitle: null, ticketDeleted: false, createdAt: e.createdAt,
      })),
    };
  }
}
