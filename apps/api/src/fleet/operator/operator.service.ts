import { Inject, Injectable } from '@nestjs/common';
import { NotFoundAppException, type IPageOption } from '@nathapp/nestjs-common';
import { ITransactionManager, TRANSACTION_MANAGER, type IPageResult } from '@nathapp/nestjs-data';
import { bookkeeping } from '../../action-context/audit-coverage';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { remapPage } from '../../common/dto/koda-page.query';
import type { AttentionKind } from '../dashboard/dashboard.types';
import {
  OPERATOR_CHECK_IDS,
  OPERATOR_REPOSITORY,
  isOperatorCheckId,
  type FindingState,
  type IOperatorRepository,
  type OperatorCheckRecord,
} from './domain/operator.domain';
import { OperatorCheckDto, OperatorFindingDto, OperatorOverviewDto, OperatorProjectDto } from './dto/fleet-operator.dto';

/** What a page of findings asks for: the state, and the project when one is named. */
export interface ListFindingsFilter {
  state: FindingState;
  projectId?: string;
}

/** The audit key of the switch (US-005). */
const AUDIT_KEY = 'fleet.operator.check.update';
const AUDIT_RESOURCE_TYPE = 'operator-check';
/** The bookkeeping reason of the switch's uncounted writes (`BOOKKEEPING_REASONS`, US-002). */
const BOOKKEEPING_REASON = 'fleet.operator-check';

/**
 * US-004: the operator's reads. US-005 adds the switch of one check. The service is the public face
 * of the module — the controller never sees the repository.
 */
@Injectable()
export class OperatorService {
  constructor(
    @Inject(OPERATOR_REPOSITORY) private readonly repo: IOperatorRepository,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly audit: AuditRecorder,
  ) {}

  /**
   * Every check in the order of `OPERATOR_CHECK_IDS` — a check without a row is on and has never
   * run — plus the projects that have a stored finding.
   */
  async overview(now = new Date()): Promise<OperatorOverviewDto> {
    const [rows, openCounts, projects] = await Promise.all([
      this.repo.listChecks(),
      this.repo.countOpenFindings(),
      this.repo.listFindingProjects(),
    ]);
    const byId = new Map(rows.map((row) => [row.id, row] as const));
    return {
      generatedAt: now.toISOString(),
      checks: OPERATOR_CHECK_IDS.map((id) => OperatorCheckDto.from(id, byId.get(id), openCounts.get(id) ?? 0)),
      projects: projects.map((project) => OperatorProjectDto.from(project)),
    };
  }

  /** A page of findings of one state; the ones still open when none is asked for. */
  async listFindings(filter: ListFindingsFilter, page: IPageOption): Promise<IPageResult<OperatorFindingDto>> {
    const query = filter.projectId === undefined
      ? { state: filter.state }
      : { state: filter.state, projectId: filter.projectId };
    return remapPage(await this.repo.findFindingPage(query, page), (finding) => OperatorFindingDto.from(finding));
  }

  /**
   * US-005: switch one check on or off, in one transaction: lock the check's row, write the switch,
   * and — when the check goes off — close every open finding of the check with the reason `check_off`.
   * The switch and the close record one audit entry, `on` or `off, closed <n>`.
   *
   * A check that already has the value asked for keeps it: nothing is written and nothing recorded,
   * though the lock may still create a missing row. A run takes the same lock and reads `enabled`
   * again after it, so a run under way cannot open a finding of a check just switched off.
   */
  async setEnabled(id: string, enabled: boolean): Promise<OperatorCheckDto> {
    if (!isOperatorCheckId(id)) throw new NotFoundAppException({}, 'fleet.operator');
    const now = new Date();
    return this.txManager.run(async () => {
      // The row the lock creates is bookkeeping: a switch that changes nothing records no entry.
      const locked = await bookkeeping(BOOKKEEPING_REASON, () => this.repo.lockCheck(id));
      if (locked.enabled === enabled) return this.checkOf(id, locked);

      await this.repo.setEnabled(id, enabled);
      const closed = enabled ? 0 : await this.closeOpen(id, now);
      await this.audit.record({
        key: AUDIT_KEY,
        resourceType: AUDIT_RESOURCE_TYPE,
        resourceId: id,
        projectId: null,
        summary: enabled ? 'on' : `off, closed ${closed}`,
      });
      return this.checkOf(id, { ...locked, enabled });
    });
  }

  /** Closes every finding of the check still open, as the check being switched off. */
  private async closeOpen(id: AttentionKind, now: Date): Promise<number> {
    const open = await this.repo.findOpen(id);
    return this.repo.close(open.map((finding) => finding.id), now, 'check_off');
  }

  /** One check as the write answers it, with how many of its findings are still open. */
  private async checkOf(id: AttentionKind, row: OperatorCheckRecord): Promise<OperatorCheckDto> {
    const counts = await this.repo.countOpenFindings();
    return OperatorCheckDto.from(id, row, counts.get(id) ?? 0);
  }
}
