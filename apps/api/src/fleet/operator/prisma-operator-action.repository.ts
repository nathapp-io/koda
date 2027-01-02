import { Injectable } from '@nestjs/common';
import type { IPageOption } from '@nathapp/nestjs-common';
import type { IPageResult } from '@nathapp/nestjs-data';
import { Paginate, PrismaService } from '@nathapp/nestjs-prisma';
import { Prisma, PrismaClient } from '../../generated/prisma/client';
import {
  OPERATOR_ACTION_KINDS,
  type IOperatorActionRepository,
  type NewOperatorAction,
  type OperatorActionEvidence,
  type OperatorActionFilter,
  type OperatorActionKind,
  type OperatorActionOutcome,
  type OperatorActionRecord,
  type OperatorActionSwitchRecord,
  type SettledOperatorActionOutcome,
} from './domain/operator-action.domain';

interface ActionRow {
  id: string;
  kind: string;
  key: string;
  subjectId: string;
  subjectName: string;
  projectId: string | null;
  evidence: Prisma.JsonValue;
  outcome: string;
  startedAt: Date;
  finishedAt: Date | null;
  project: { slug: string } | null;
}

/** Everything an action read answers, plus the project whose slug of today it carries. */
const ACTION_SELECT = {
  id: true,
  kind: true,
  key: true,
  subjectId: true,
  subjectName: true,
  projectId: true,
  evidence: true,
  outcome: true,
  startedAt: true,
  finishedAt: true,
  project: { select: { slug: true } },
} as const satisfies Prisma.OperatorActionSelect;

const toActionRecord = (row: ActionRow): OperatorActionRecord => ({
  id: row.id,
  kind: row.kind as OperatorActionKind,
  key: row.key,
  subjectId: row.subjectId,
  subjectName: row.subjectName,
  projectId: row.projectId,
  projectSlug: row.project?.slug ?? null,
  evidence: row.evidence as unknown as OperatorActionEvidence,
  outcome: row.outcome as OperatorActionOutcome,
  startedAt: row.startedAt,
  finishedAt: row.finishedAt,
});

/**
 * US-003: the operator's actions and their switches. Transaction-scoped inside `txManager.run`
 * (nestjs-prisma ALS proxy), like `PrismaOperatorRepository`. Not an `AbstractPrismaRepository`: every
 * method is a conditional write, a row lock, a filtered page or a purge.
 */
@Injectable()
export class PrismaOperatorActionRepository implements IOperatorActionRepository {
  constructor(private readonly prisma: PrismaService<PrismaClient>) {}

  private get db() {
    return this.prisma.client;
  }

  async listSwitches(): Promise<OperatorActionSwitchRecord[]> {
    const rows = await this.db.operatorActionSwitch.findMany({ select: { id: true, enabled: true } });
    const byId = new Map(rows.map((row) => [row.id, row.enabled] as const));
    return OPERATOR_ACTION_KINDS.map((id) => ({ id, enabled: byId.get(id) ?? true }));
  }

  async lockSwitch(kind: OperatorActionKind): Promise<boolean> {
    // The typed insert is the row write (contextless-write and audit coverage see it); the lock is the
    // raw statement, which is only meaningful inside the caller's transaction.
    await this.db.operatorActionSwitch.createMany({ data: [{ id: kind }], skipDuplicates: true });
    const rows = await this.db.$queryRaw<Array<{ enabled: boolean }>>`
      SELECT "enabled" FROM "OperatorActionSwitch" WHERE "id" = ${kind} FOR UPDATE`;
    const row = rows[0];
    if (row === undefined) throw new Error(`operator action switch ${kind} vanished under its lock`);
    return row.enabled;
  }

  async setSwitch(kind: OperatorActionKind, enabled: boolean): Promise<void> {
    await this.db.operatorActionSwitch.upsert({
      where: { id: kind },
      create: { id: kind, enabled },
      update: { enabled },
    });
  }

  async create(data: NewOperatorAction): Promise<string | null> {
    // `skipDuplicates` keeps a second action for the same problem from aborting the caller's
    // transaction: the unique index on `key` skips the insert and no row answers.
    const rows = await this.db.operatorAction.createManyAndReturn({
      data: [{
        ...data,
        evidence: data.evidence as unknown as Prisma.InputJsonValue,
        outcome: 'pending',
        finishedAt: null,
      }],
      skipDuplicates: true,
      select: { id: true },
    });
    return rows[0]?.id ?? null;
  }

  async findPending(limit: number): Promise<OperatorActionRecord[]> {
    const rows = await this.db.operatorAction.findMany({
      where: { outcome: 'pending' },
      orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: ACTION_SELECT,
    });
    return rows.map(toActionRecord);
  }

  async finish(id: string, outcome: SettledOperatorActionOutcome, now: Date): Promise<boolean> {
    const rows = await this.db.operatorAction.updateManyAndReturn({
      where: { id, outcome: 'pending' },
      data: { outcome, finishedAt: now },
      select: { id: true },
    });
    return rows.length > 0;
  }

  async discard(id: string): Promise<boolean> {
    const result = await this.db.operatorAction.deleteMany({ where: { id, outcome: 'pending' } });
    return result.count > 0;
  }

  /**
   * operator-actions US-009: the newest restart of that runner. Review B4: the action log is purged after 30 days
   * while a cancel can stay ignored far longer, so the runner's own `lastRestartAt` watermark answers when the row
   * is gone; the newest of the two wins, so a restart recorded only in the log counts as well.
   */
  async lastRestartAt(runnerId: string): Promise<Date | null> {
    const [row, runner] = await Promise.all([
      this.db.operatorAction.findFirst({
        where: { kind: 'restart_runner', subjectId: runnerId },
        orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
        select: { startedAt: true },
      }),
      this.db.runner.findUnique({ where: { id: runnerId }, select: { lastRestartAt: true } }),
    ]);
    const logged = row?.startedAt ?? null;
    const watermark = runner?.lastRestartAt ?? null;
    if (logged === null) return watermark;
    if (watermark === null) return logged;
    return logged.getTime() >= watermark.getTime() ? logged : watermark;
  }

  async findPage(
    filter: OperatorActionFilter,
    page: IPageOption,
  ): Promise<IPageResult<OperatorActionRecord>> {
    const where: Prisma.OperatorActionWhereInput = {
      ...(filter.projectId !== undefined ? { projectId: filter.projectId } : {}),
      // An action of a deleted project is in no read; one without a project stays in the list.
      OR: [{ projectId: null }, { project: { deletedAt: null } }],
    };
    // The newest start first, then by id, so a page holds still while others start.
    const rows = await Paginate(this.db.operatorAction, page, {
      where,
      orderBy: [{ startedAt: 'desc' }, { id: 'asc' }],
      select: ACTION_SELECT,
    });
    return rows.remap(toActionRecord);
  }

  async purgeFinished(before: Date): Promise<number> {
    const result = await this.db.operatorAction.deleteMany({ where: { finishedAt: { lt: before } } });
    return result.count;
  }
}
