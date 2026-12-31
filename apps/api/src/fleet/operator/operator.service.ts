import { Inject, Injectable } from '@nestjs/common';
import { NotFoundAppException, type IPageOption } from '@nathapp/nestjs-common';
import { ITransactionManager, TRANSACTION_MANAGER, type IPageResult } from '@nathapp/nestjs-data';
import { bookkeeping } from '../../action-context/audit-coverage';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { remapPage } from '../../common/dto/koda-page.query';
import type { AttentionKind } from '../dashboard/dashboard.types';
import {
  OPERATOR_ACTION_REPOSITORY,
  isOperatorActionKind,
  type IOperatorActionRepository,
} from './domain/operator-action.domain';
import {
  OPERATOR_CHECK_IDS,
  OPERATOR_REPOSITORY,
  isOperatorCheckId,
  type FindingState,
  type IOperatorRepository,
  type OperatorCheckRecord,
} from './domain/operator.domain';
import { OperatorCheckDto, OperatorFindingDto, OperatorOverviewDto, OperatorProjectDto } from './dto/fleet-operator.dto';
import { OperatorActionDto, OperatorActionSwitchDto } from './dto/operator-action.dto';

/** What a page of findings asks for: the state, and the project when one is named. */
export interface ListFindingsFilter {
  state: FindingState;
  projectId?: string;
}

/** What a page of actions asks for: the project when one is named. */
export interface ListActionsFilter {
  projectId?: string;
}

/** The audit key of the check's switch (US-005). */
const AUDIT_KEY = 'fleet.operator.check.update';
const AUDIT_RESOURCE_TYPE = 'operator-check';
/** The bookkeeping reason of the check switch's uncounted writes (`BOOKKEEPING_REASONS`, US-002). */
const BOOKKEEPING_REASON = 'fleet.operator-check';
/** The audit key of an action's switch (US-011). */
const ACTION_AUDIT_KEY = 'fleet.operator.action.update';
const ACTION_AUDIT_RESOURCE_TYPE = 'operator-action';
/** The bookkeeping reason of the switch row an action's lock creates (US-003). */
const ACTION_BOOKKEEPING_REASON = 'fleet.operator-action';

/**
 * US-004: the operator's reads. US-005 adds the switch of one check and US-011 the switches of the
 * actions. The service is the public face of the module — the controller never sees the repository.
 */
@Injectable()
export class OperatorService {
  constructor(
    @Inject(OPERATOR_REPOSITORY) private readonly repo: IOperatorRepository,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    private readonly audit: AuditRecorder,
    @Inject(OPERATOR_ACTION_REPOSITORY) private readonly actions: IOperatorActionRepository,
  ) {}

  /**
   * Every check in the order of `OPERATOR_CHECK_IDS` — a check without a row is on and has never
   * run — every action's switch in the order of `OPERATOR_ACTION_KINDS`, and the projects that have
   * a stored finding.
   */
  async overview(now = new Date()): Promise<OperatorOverviewDto> {
    const [rows, openCounts, projects, switches] = await Promise.all([
      this.repo.listChecks(),
      this.repo.countOpenFindings(),
      this.repo.listFindingProjects(),
      this.actions.listSwitches(),
    ]);
    const byId = new Map(rows.map((row) => [row.id, row] as const));
    return {
      generatedAt: now.toISOString(),
      checks: OPERATOR_CHECK_IDS.map((id) => OperatorCheckDto.from(id, byId.get(id), openCounts.get(id) ?? 0)),
      actions: switches.map((record) => OperatorActionSwitchDto.from(record)),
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

  /** US-011: a page of actions, the newest first; the ones of one project when one is named. */
  async listActions(filter: ListActionsFilter, page: IPageOption): Promise<IPageResult<OperatorActionDto>> {
    const query = filter.projectId === undefined ? {} : { projectId: filter.projectId };
    return remapPage(await this.actions.findPage(query, page), (action) => OperatorActionDto.from(action));
  }

  /**
   * US-011: switch one action on or off, in one transaction: lock the action's switch and write it.
   * A switch that already has the value asked for keeps it: nothing is written and nothing recorded,
   * though the lock may still create a missing row. Switching off starts nothing new; a pending
   * action is still settled.
   */
  async setActionEnabled(id: string, enabled: boolean): Promise<OperatorActionSwitchDto> {
    if (!isOperatorActionKind(id)) throw new NotFoundAppException({}, 'fleet.operator');
    return this.txManager.run(async () => {
      // The row the lock creates is bookkeeping: a switch that changes nothing records no entry.
      const locked = await bookkeeping(ACTION_BOOKKEEPING_REASON, () => this.actions.lockSwitch(id));
      if (locked === enabled) return OperatorActionSwitchDto.from({ id, enabled: locked });

      await this.actions.setSwitch(id, enabled);
      await this.audit.record({
        key: ACTION_AUDIT_KEY,
        resourceType: ACTION_AUDIT_RESOURCE_TYPE,
        resourceId: id,
        projectId: null,
        summary: enabled ? 'on' : 'off',
      });
      return OperatorActionSwitchDto.from({ id, enabled });
    });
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
