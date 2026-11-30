import { Injectable } from '@nestjs/common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import type { PrismaClient } from '../generated/prisma/client';
import { readPrincipalNames } from '../common/utils/event-labels';
import type { ApprovalDecisionRecord, ApprovalRequestRecord } from './domain/approval.domain';

/**
 * R3-40: the readable names an approval response carries, so a client never shows a raw principal or
 * project id. Missing rows resolve to `null` (a deleted agent, a SYSTEM actor), never to the id.
 */
export interface ApprovalLabels {
  principal(type: string, id: string): string | null;
  projectSlug(id: string | null): string | null;
}

/** Labels that resolve nothing: the shape a response without a lookup (a gate's 202 answer) uses. */
export const NO_APPROVAL_LABELS: ApprovalLabels = { principal: () => null, projectSlug: () => null };

@Injectable()
export class ApprovalLabelReader {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  /**
   * One bounded read per table for the requesters, deciders and projects the given rows name. Names come
   * from `readPrincipalNames`, the shared display-name rule: a user's name, else the email's local part,
   * never a whole email address.
   */
  async read(requests: readonly ApprovalRequestRecord[], decisions: readonly ApprovalDecisionRecord[] = []): Promise<ApprovalLabels> {
    const principalIds = [
      ...requests.filter((request) => request.actor.type !== 'SYSTEM').map((request) => request.actor.id),
      ...decisions.map((decision) => decision.deciderId),
    ];
    const projectIds = [...new Set(requests.map((request) => request.projectId).filter((id): id is string => id !== null))];

    const client = this.prisma.client;
    const [names, projects] = await Promise.all([
      readPrincipalNames(client, principalIds),
      projectIds.length === 0
        ? Promise.resolve([] as Array<{ id: string; slug: string }>)
        : client.project.findMany({ where: { id: { in: projectIds } }, select: { id: true, slug: true } }),
    ]);
    const slugs = new Map(projects.map((project): [string, string] => [project.id, project.slug]));
    return {
      principal: (type, id) => (type === 'SYSTEM' ? null : names.get(id) ?? null),
      projectSlug: (id) => (id === null ? null : slugs.get(id) ?? null),
    };
  }
}
