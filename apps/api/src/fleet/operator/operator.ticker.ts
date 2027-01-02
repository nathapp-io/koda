import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { runAsSystemWriter } from '../../action-context/action-context';
import { bookkeeping } from '../../action-context/audit-coverage';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { FLEET_CFG, IFleetConfig } from '../../config/fleet.config';
import { SystemWriter } from '../../permissions/system-writer.decorator';
import type { AttentionCheck } from '../dashboard/dashboard.service';
import { FleetDashboardService } from '../dashboard/dashboard.service';
import type { AttentionItem, AttentionKind } from '../dashboard/dashboard.types';
import {
  OPERATOR_CHECK_IDS,
  OPERATOR_REPOSITORY,
  type CheckOutcome,
  type IOperatorRepository,
  type OperatorCheckRecord,
} from './domain/operator.domain';
import { planFindings } from './finding-plan';
import { OperatorActions } from './operator-actions';

const CHECK_INTERVAL_MS = 60_000;
/** Longer than this between two ticks of the timer, the process did not run: the host slept or was paused. */
const PAUSE_GAP_MS = 3 * CHECK_INTERVAL_MS;
/** A running job beats about once a minute, so a grace after a pause is never shorter than this. */
const RESUME_GRACE_MIN_SEC = 90;
/** The bookkeeping reason of the run's uncounted writes (US-002). */
const BOOKKEEPING_REASON = 'fleet.operator-check';
const AUDIT_KEY = 'system.operator.check';
const AUDIT_RESOURCE_TYPE = 'operator-check';

/** What one run opened and closed, over every check it ran. */
export interface OperatorRunResult {
  opened: number;
  closed: number;
}

type OperatorConfig = Pick<IFleetConfig, 'sweepEnabled' | 'runnerOfflineSec'>;

const nothing = (): OperatorRunResult => ({ opened: 0, closed: 0 });
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The checks that are on: a check without a row is on and has never run, so only a row that says
 * `enabled: false` switches one off.
 */
function enabledChecks(rows: readonly OperatorCheckRecord[]): AttentionKind[] {
  const off = new Set(rows.filter((row) => !row.enabled).map((row) => row.id));
  return OPERATOR_CHECK_IDS.filter((id) => !off.has(id));
}

/**
 * US-003: runs the operator's checks every 60 s, in process (one API instance), like
 * `FleetHealthDetector`. For the first `runnerOfflineSec` after boot nothing runs: every runner's
 * `lastSeenAt` is stale until it syncs again, so every runner would look unhealthy at once. The same holds
 * after the host slept: a runner syncs at once, while its healthy job still shows the heartbeat from before.
 */
@Injectable()
@SystemWriter('system.operator.check')
export class OperatorTicker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OperatorTicker.name);
  private readonly bootedAtMs = Date.now();
  /** When the timer last ticked, also while an earlier poll still ran. */
  private lastTickMs = this.bootedAtMs;
  /** No check runs before this moment; moved on when the process was paused. */
  private resumeGraceUntilMs = 0;
  private timer: NodeJS.Timeout | null = null;
  private polling = false;

  constructor(
    @Inject(OPERATOR_REPOSITORY) private readonly repo: IOperatorRepository,
    private readonly dashboard: FleetDashboardService,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    @Inject(FLEET_CFG) private readonly config: OperatorConfig,
    private readonly audit: AuditRecorder,
    private readonly actions: OperatorActions,
  ) {}

  onModuleInit(): void {
    if (!this.config.sweepEnabled) return;
    this.timer = setInterval(() => {
      this.poll().catch((error: unknown) => this.logger.error(`Operator check run failed: ${messageOf(error)}`));
    }, CHECK_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * One tick of the timer. Answers at once while an earlier poll still runs: a poll waiting on the
   * dashboard must not have a second run stacked behind it.
   */
  async poll(): Promise<void> {
    // Before the guard: a pause during a running poll must be seen too.
    this.notePause(Date.now());
    if (this.polling) return;
    this.polling = true;
    try {
      await this.run(new Date());
    } finally {
      this.polling = false;
    }
  }

  /** Starts a new grace when the time since the last tick says that this process was not running. */
  private notePause(nowMs: number): void {
    const gapMs = nowMs - this.lastTickMs;
    this.lastTickMs = nowMs;
    if (gapMs <= PAUSE_GAP_MS) return;
    const graceSec = Math.max(this.config.runnerOfflineSec, RESUME_GRACE_MIN_SEC);
    this.resumeGraceUntilMs = nowMs + graceSec * 1000;
    this.logger.warn(`Operator checks wait ${graceSec}s: nothing ran here for ${Math.round(gapMs / 1000)}s`);
  }

  /** One run of the checks as the `operator` system component (the permission key names the actor). */
  run(now = new Date()): Promise<OperatorRunResult> {
    return runAsSystemWriter(this, () => this.runChecks(now));
  }

  private async runChecks(now: Date): Promise<OperatorRunResult> {
    // Compared against the `now` the run was given, never against the clock: the tests drive this.
    if (now.getTime() < this.bootedAtMs + this.config.runnerOfflineSec * 1000) return nothing();

    if (now.getTime() < this.resumeGraceUntilMs) return nothing();

    const on = enabledChecks(await this.repo.listChecks());
    if (on.length === 0) return nothing();

    let check: AttentionCheck;
    try {
      check = await this.dashboard.attentionCheck(now);
    } catch (error) {
      this.logger.error(`Operator checks could not read the dashboard: ${messageOf(error)}`);
      for (const id of on) await this.saveFailure(id, now);
      return nothing();
    }

    const result = nothing();
    for (const id of on) {
      try {
        const counted = await this.runCheck(id, check.items, check.partialKinds.has(id), now);
        result.opened += counted.opened;
        result.closed += counted.closed;
      } catch (error) {
        // This check's transaction rolled back on its own: the checks after it still run.
        this.logger.error(`Operator check ${id} failed: ${messageOf(error)}`);
        await this.saveFailure(id, now);
      }
    }

    // US-005: the actions follow the checks, in every run that read the dashboard. Their failure is
    // logged and not the run's: the outcomes the checks saved stand, and the next tick tries again.
    try {
      await this.actions.run(check, new Set(on), now);
    } catch (error) {
      this.logger.error(`Operator actions failed: ${messageOf(error)}`);
    }
    return result;
  }

  /**
   * One check in a transaction of its own: lock the check, plan against the open findings of the
   * check, write. A transaction that opened or closed a finding records one audit entry; one that
   * changed nothing writes only bookkeeping.
   */
  private runCheck(
    id: AttentionKind,
    items: readonly AttentionItem[],
    partial: boolean,
    now: Date,
  ): Promise<OperatorRunResult> {
    const outcome: CheckOutcome = partial ? 'partial' : 'ok';
    return this.txManager.run(async () => {
      // The row the lock creates is bookkeeping: nobody knows yet whether an entry follows it.
      const locked = await bookkeeping(BOOKKEEPING_REASON, () => this.repo.lockCheck(id));
      if (!locked.enabled) return nothing();

      const plan = planFindings({ checkId: id, items, open: await this.repo.findOpen(id), partial });
      if (plan.opened === 0 && plan.close.length === 0) {
        // Nothing opened and nothing closed: the last run of the check and the refreshed evidence of
        // the findings already open are bookkeeping.
        await bookkeeping(BOOKKEEPING_REASON, async () => {
          await this.repo.saveSeen(id, plan.seen, now);
          await this.repo.saveRun(id, now, outcome);
        });
        return nothing();
      }

      await this.repo.saveSeen(id, plan.seen, now);
      const closed = await this.repo.close(plan.close, now, 'cleared');
      await this.repo.saveRun(id, now, outcome);
      // A close another writer won leaves `closed` at 0; the refresh this transaction ran before it is
      // counted, so the entry is recorded either way.
      await this.audit.record({
        key: AUDIT_KEY, resourceType: AUDIT_RESOURCE_TYPE, resourceId: id, projectId: null,
        summary: `opened ${plan.opened}, closed ${closed}`,
      });
      return { opened: plan.opened, closed };
    });
  }

  /** A failed outcome is always bookkeeping; a write that throws here is logged, not thrown. */
  private async saveFailure(id: AttentionKind, now: Date): Promise<void> {
    try {
      await bookkeeping(BOOKKEEPING_REASON, () => this.repo.saveRun(id, now, 'failed'));
    } catch (error) {
      this.logger.error(`Operator check ${id} failed outcome could not be saved: ${messageOf(error)}`);
    }
  }
}
