import { Injectable } from '@nestjs/common';
import { PrismaService } from '@nathapp/nestjs-prisma';
import type { PrismaClient } from '../../generated/prisma/client';

/** One version of one secret handed to one job. */
export interface NewSecretIssue {
  jobId: string;
  secretId: string;
  version: number;
}

@Injectable()
export class PrismaSecretIssueRepository {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  /** True only when the row was inserted: a replayed hand-out stores nothing. */
  async recordIssue({ jobId, secretId, version }: NewSecretIssue): Promise<boolean> {
    const { count } = await this.prisma.client.secretIssue.createMany({
      data: [{ jobId, secretId, version }],
      skipDuplicates: true,
    });
    return count === 1;
  }
}
