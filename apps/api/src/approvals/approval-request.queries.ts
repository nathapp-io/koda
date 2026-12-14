import { Injectable, Logger } from '@nestjs/common';
import type { IPageResult } from '@nathapp/nestjs-data';
import type { IPageOption } from '@nathapp/nestjs-common';
import { PermissionService, type DecidePatterns, type DecideScopes } from '../permissions/permission.service';
import type { PrincipalRef } from '../permissions/permissions.types';
import type { ApprovalRequestRecord, ApprovalRequestStatus, ApprovalDecisionRecord } from './domain/approval.domain';
import { ApprovalRequestNotFoundError } from './domain/approval.errors';
import { matchesDecidePattern } from './approval-eligibility';
import { ApprovalCommandRegistry } from './approval-command.registry';
import { PrismaApprovalRequestRepository } from './prisma-approval-request.repository';
import type { KodaPrincipal } from '../auth/principal/koda-principal.types';
import { ProjectAccessService } from '../projects/project-access.service';
import { ticketSnapshotPlan } from './approval-ticket-snapshot';

export interface ApprovalRequestFilter {
  status?: ApprovalRequestStatus;
  projectId?: string;
  permissionKey?: string;
  jobId?: string;
  /** Only requests whose actor or on-behalf-of principal is the caller. */
  mine?: boolean;
}
export interface ApprovalRequestCounts {
  total: number;
  unscoped: number;
  projects: Array<{ projectId: string; slug: string | null; pending: number }>;
}
export interface ApprovalRequestDetail { request: ApprovalRequestRecord; decisions: ApprovalDecisionRecord[]; details?: Record<string, unknown> | null }

@Injectable()
export class ApprovalRequestQueries {
  private readonly logger = new Logger(ApprovalRequestQueries.name);

  constructor(
    private readonly requests: PrismaApprovalRequestRepository,
    private readonly permissions: PermissionService,
    private readonly registry: ApprovalCommandRegistry,
    private readonly projectAccess: ProjectAccessService,
  ) {}

  async list(principal: PrincipalRef, filter: ApprovalRequestFilter, page: IPageOption): Promise<IPageResult<ApprovalRequestRecord>> {
    const scopes = await this.permissions.approvalDecideScopes(principal);
    return this.requests.findVisiblePage({ principal, scopes }, filter, page);
  }

  async counts(principal: PrincipalRef): Promise<ApprovalRequestCounts> {
    const scopes = await this.permissions.approvalDecideScopes(principal);
    const counts = await this.requests.countVisiblePending({ principal, scopes });
    return { ...counts, total: counts.unscoped + counts.projects.reduce((sum, project) => sum + project.pending, 0) };
  }

  /** Missing and invisible requests deliberately have the same error. */
  async get(principal: PrincipalRef, id: string): Promise<ApprovalRequestDetail> {
    const request = await this.requests.findById(id);
    if (!request) throw new ApprovalRequestNotFoundError(id);
    const scopes = await this.permissions.approvalDecideScopes(principal);
    if (!isVisible(request, principal, scopes)) throw new ApprovalRequestNotFoundError(id);
    return { request, decisions: await this.requests.findDecisions(id) };
  }

  /** Visibility completes before any command-owned or historical enrichment is attempted. */
  async getDetail(principal: PrincipalRef, id: string, viewer?: KodaPrincipal): Promise<ApprovalRequestDetail> {
    const detail = await this.get(principal, id);
    const command = this.registry.get(detail.request.permissionKey, detail.request.variant);
    let details: Record<string, unknown> | null;
    try {
      details = await command?.details?.(detail.request) ?? null;
    } catch {
      // Do not log command errors: they may contain frozen input or credentials.
      this.logger.warn(`Approval request details unavailable: ${id}`);
      details = null;
    }

    const projectId = detail.request.projectId;
    const plan = ticketSnapshotPlan(detail.request);
    if (viewer === undefined || projectId === null || plan === null) {
      return { ...detail, details };
    }
    try {
      await this.projectAccess.assertProjectMembership(projectId, viewer);
      const permission = await this.permissions.can(viewer, 'ticket.read', { projectId });
      if (!permission.allowed) return { ...detail, details };

      const snapshot = await this.requests.readTicketBefore(id, projectId);
      if (snapshot === null || snapshot.projectId !== projectId || !isSnapshotBefore(snapshot.before, plan.fields)) {
        return { ...detail, details };
      }
      return { ...detail, details: { ...(details ?? {}), ticketBefore: snapshot.before } };
    } catch {
      // Historical evidence is optional; access and persistence failures never hide readable request detail.
      return { ...detail, details };
    }
  }

  /** Decision response data after the controller has already checked request visibility. */
  decisionsFor(id: string): Promise<ApprovalDecisionRecord[]> {
    return this.requests.findDecisions(id);
  }

  /** Unscoped, for system readers such as the notification subscriber. */
  findById(id: string): Promise<ApprovalRequestRecord | null> {
    return this.requests.findById(id);
  }
}

function isSnapshotBefore(value: unknown, fields: readonly string[]): value is Record<string, string | null> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return fields.length > 0
    && fields.every((field) => Object.hasOwn(record, field) && (typeof record[field] === 'string' || record[field] === null))
    && Object.keys(record).every((field) => fields.includes(field));
}

function matches(patterns: DecidePatterns, key: string): boolean {
  return patterns === 'all' || patterns.some((pattern) => matchesDecidePattern(pattern, key));
}

function isVisible(request: ApprovalRequestRecord, principal: PrincipalRef, scopes: DecideScopes): boolean {
  return (request.actor.type === principal.type && request.actor.id === principal.id)
    || (request.onBehalfOf?.type === principal.type && request.onBehalfOf.id === principal.id)
    || scopes.everywhere
    || matches(scopes.global, request.permissionKey)
    || scopes.projects.some(({ projectId, patterns }) => projectId === request.projectId && matches(patterns, request.permissionKey));
}
