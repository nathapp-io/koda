import { Injectable } from '@nestjs/common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import type { PrismaClient } from '../generated/prisma/client';
import { readTicketLabels } from '../common/utils/event-labels';
import type { MemoryItem } from './memory-item-repository';

const TICKET_SUBJECT = 'ticket:';

/** R3-41: a listed memory row, plus the ref of the ticket its subject names (`<KEY>-<number>`). */
export type MemoryListItem = MemoryItem & { ticketRef: string | null };

/**
 * R3-41: names `ticket:<id>` subjects by their ticket ref, so the memory page never shows a raw id.
 * Only the listed project's own tickets are named: a subject that points elsewhere keeps `null`.
 */
@Injectable()
export class MemoryTicketRefReader {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  async label(projectId: string, items: readonly MemoryItem[]): Promise<MemoryListItem[]> {
    const ids = items.flatMap((item) => ticketId(item.subject) ?? []);
    const labels = await readTicketLabels(this.prisma.client, ids, projectId);
    return items.map((item) => {
      const id = ticketId(item.subject);
      return { ...item, ticketRef: id === null ? null : labels.get(id)?.ref ?? null };
    });
  }
}

function ticketId(subject: string): string | null {
  if (!subject.startsWith(TICKET_SUBJECT)) return null;
  const id = subject.slice(TICKET_SUBJECT.length);
  return id.length > 0 ? id : null;
}
