import { Injectable } from '@nestjs/common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import type { PrismaClient } from '../../generated/prisma/client';
import { readPrincipalNames } from '../../common/utils/event-labels';
import { readableThreadWhere } from '../common/readable-thread';

@Injectable()
export class PrismaFleetJobLabelsRepository {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  /** Requester names by principal id and thread titles the viewer may see by thread id, for one page of jobs. A null viewer reads no titles. */
  async read(jobs: ReadonlyArray<{ requestedById: string; threadId: string | null; attentionDismissedById?: string | null }>, viewerId: string | null): Promise<{ names: Map<string, string>; threads: Map<string, string> }> {
    const [names, threads] = await Promise.all([
      readPrincipalNames(this.prisma.client, jobs.flatMap((job) => [job.requestedById, ...(job.attentionDismissedById ? [job.attentionDismissedById] : [])])),
      viewerId === null ? new Map<string, string>() : this.readThreads(jobs, viewerId),
    ]);
    return { names, threads };
  }

  private async readThreads(jobs: ReadonlyArray<{ threadId: string | null }>, viewerId: string): Promise<Map<string, string>> {
    const threadIds = [...new Set(jobs.map((job) => job.threadId).filter((id): id is string => id !== null))];
    if (threadIds.length === 0) return new Map();
    const rows = await this.prisma.client.chatThread.findMany({
      where: { id: { in: threadIds }, ...readableThreadWhere(viewerId) },
      select: { id: true, title: true },
    });
    return new Map(rows.map((thread) => [thread.id, thread.title]));
  }
}
