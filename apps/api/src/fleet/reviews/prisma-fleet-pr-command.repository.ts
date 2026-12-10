import { Inject, Injectable } from '@nestjs/common';
import { AbstractPrismaRepository, PrismaService, type PrismaModelDelegate } from '@nathapp/nestjs-prisma';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import { FleetPrCommand as CommandRow, Prisma, type PrismaClient } from '../../generated/prisma/client';
import { isUniqueViolation } from '../../common/utils/prisma-errors';
import type {
  FleetPrCommandRecord, IFleetPrCommandRepository, InsertPrCommand, PrCommandOutcome, SettlePrCommand,
} from './domain/fleet-pr-command.domain';

@Injectable()
export class PrismaFleetPrCommandRepository
  extends AbstractPrismaRepository<FleetPrCommandRecord, CommandRow, string>
  implements IFleetPrCommandRepository {
  constructor(@Inject(TRANSACTION_MANAGER) tx: ITransactionManager, private readonly prisma: PrismaService<PrismaClient>) {
    super(tx);
  }

  /** Transaction-scoped inside txManager.run (nestjs-prisma ALS proxy). */
  private get db() {
    return this.prisma.client;
  }

  protected modelDelegate(client: unknown): PrismaModelDelegate<CommandRow, string> {
    return (client as Record<string, unknown>).fleetPrCommand as PrismaModelDelegate<CommandRow, string>;
  }

  protected toDomain(model: CommandRow): FleetPrCommandRecord {
    return { ...model, outcome: model.outcome as PrCommandOutcome | null };
  }

  protected toPersistenceCreate(record: FleetPrCommandRecord) {
    return this.toPersistenceUpdate(record);
  }

  protected toPersistenceUpdate(patch: Partial<FleetPrCommandRecord>) {
    return { ...patch };
  }

  async insertCommand(command: InsertPrCommand): Promise<FleetPrCommandRecord | null> {
    try {
      const row = await this.db.fleetPrCommand.create({ data: command });
      return this.toDomain(row);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError &&
        (isUniqueViolation(error, 'repoId') && isUniqueViolation(error, 'commentId'))) return null;
      throw error;
    }
  }

  async settle(id: string, result: SettlePrCommand): Promise<void> {
    await this.db.fleetPrCommand.update({ where: { id }, data: { outcome: result.outcome, jobId: result.jobId } });
  }
}
