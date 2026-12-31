import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { runAsSystemWriter } from '../../action-context/action-context';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import { OPERATOR_ACTION_REPOSITORY, type IOperatorActionRepository } from './domain/operator-action.domain';
import { OPERATOR_REPOSITORY, type IOperatorRepository } from './domain/operator.domain';

const RETENTION_MS = 30 * 86_400_000;
const AUDIT_KEY = 'system.operator.retention';

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

/**
 * Permanently removes closed operator findings and settled operator actions after their 30-day
 * retention window. The two are separate steps: one failing leaves the other to run and be recorded.
 */
@Injectable()
@SystemWriter(AUDIT_KEY)
export class OperatorRetentionProcessor {
  private readonly logger = new Logger(OperatorRetentionProcessor.name);

  constructor(
    @Inject(OPERATOR_REPOSITORY) private readonly repo: IOperatorRepository,
    private readonly audit: AuditRecorder,
    @Inject(OPERATOR_ACTION_REPOSITORY) private readonly actions: IOperatorActionRepository,
  ) {}

  @Cron('40 4 * * *')
  async scheduledPurge(): Promise<void> {
    await runAsSystemWriter(this, () => this.purge(new Date()));
  }

  async purge(now: Date): Promise<void> {
    const before = new Date(now.getTime() - RETENTION_MS);
    await this.purgeFindings(before);
    await this.purgeActions(before);
  }

  private async purgeFindings(before: Date): Promise<void> {
    try {
      const deleted = await this.audit.audited(
        () => this.repo.purgeClosed(before),
        (count) => count === 0 ? [] : [{
          key: AUDIT_KEY,
          resourceType: 'operator-finding',
          resourceId: 'all',
          projectId: null,
          summary: `purged ${count} closed findings`,
        }],
      );
      this.logger.log(`Purged ${deleted} closed operator finding(s)`);
    } catch (error) {
      this.logger.error(`Operator finding purge failed, will retry next run: ${messageOf(error)}`);
    }
  }

  private async purgeActions(before: Date): Promise<void> {
    try {
      const deleted = await this.audit.audited(
        () => this.actions.purgeFinished(before),
        (count) => count === 0 ? [] : [{
          key: AUDIT_KEY,
          resourceType: 'operator-action',
          resourceId: 'all',
          projectId: null,
          summary: `purged ${count} finished actions`,
        }],
      );
      this.logger.log(`Purged ${deleted} finished operator action(s)`);
    } catch (error) {
      this.logger.error(`Operator action purge failed, will retry next run: ${messageOf(error)}`);
    }
  }
}
