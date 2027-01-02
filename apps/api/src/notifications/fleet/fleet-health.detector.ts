import { SystemWriter } from '../../permissions/system-writer.decorator';
import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { OutboxService } from '@nathapp/nestjs-outbox';
import { FLEET_CFG, IFleetConfig } from '../../config/fleet.config';
import { isRunnerOnline } from '../../fleet/common/runner-online';
import { readCapabilities } from '../../fleet/dashboard/dashboard-view';
import { PauseWatch } from '../../fleet/common/pause-watch';
import { fellDueInPause, heartbeatStatus } from '../../fleet/heartbeats/domain/heartbeat.domain';
import { HeartbeatReader } from '../../fleet/heartbeats/heartbeat.reader';
import { runAsSystemWriter } from '../../action-context/action-context';
import { AuditRecorder } from '../../audit/audit-recorder.service';
import { NotificationsRepository } from '../notifications.repository';
import { FleetHealthAlertsRepository } from './fleet-health-alerts.repository';
import { planHealthChanges } from './fleet-health-plan';
import { FLEET_HEALTH_ALERT, FleetHealthAlertPayload } from './fleet-notification-events';

const DETECT_INTERVAL_MS = 60_000;
/** The grace after the host slept is never shorter than this, whatever `runnerOfflineSec` says. */
const RESUME_GRACE_MIN_SEC = 90;
type HealthConfig = Pick<IFleetConfig, 'sweepEnabled' | 'runnerOfflineSec' | 'credentialExpiryWarnDays'>;

/**
 * Fleet S4a §2.4 (D507, D515): opens and closes runner-offline and credential-expiring episodes every 60 s,
 * in process (single API instance), like FleetSweeper. Each opened episode and its fleet_health_alert event
 * commit in one transaction. For the first runnerOfflineSec after boot, offline checks are skipped: every
 * runner's lastSeenAt is stale after an API restart until it syncs again. The same holds after the host slept.
 *
 * US-005: the same episodes cover the heartbeats, read through `HeartbeatReader`. A heartbeat read that fails
 * rejects the whole run, so nothing is opened or closed and the next tick tries again.
 */
@Injectable()
@SystemWriter('system.health.detect')
export class FleetHealthDetector implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(FleetHealthDetector.name);
  private readonly pauses: PauseWatch;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly repo: FleetHealthAlertsRepository,
    private readonly outbox: OutboxService,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
    @Inject(FLEET_CFG) private readonly cfg: HealthConfig,
    private readonly audit: AuditRecorder,
    private readonly notifications: NotificationsRepository,
    private readonly heartbeats: HeartbeatReader,
  ) {
    this.pauses = new PauseWatch({
      intervalMs: DETECT_INTERVAL_MS,
      bootedAtMs: Date.now(),
      bootGraceMs: cfg.runnerOfflineSec * 1000,
      resumeGraceMs: Math.max(cfg.runnerOfflineSec, RESUME_GRACE_MIN_SEC) * 1000,
    });
  }

  onModuleInit(): void {
    if (!this.cfg.sweepEnabled) return;
    this.timer = setInterval(() => {
      this.pauses.tick();
      this.detect().catch((error: unknown) => this.logger.error(`Fleet health detect failed: ${error instanceof Error ? error.message : String(error)}`));
    }, DETECT_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Permissions P2 US-005: the interval callback is the background entry; the detect runs as `health`. */
  detect(now = new Date()): Promise<{ opened: number; closed: number }> {
    return runAsSystemWriter(this, () => this.runDetect(now));
  }

  private async runDetect(now: Date): Promise<{ opened: number; closed: number }> {
    // US-005: a failing heartbeat read rejects here, before anything is opened or closed.
    const [rows, openAlerts, heartbeats] = await Promise.all([this.repo.findRunners(), this.repo.findOpen(), this.heartbeats.list()]);
    const plan = planHealthChanges({
      runners: rows.map((r) => ({
        id: r.id, name: r.name, enabled: r.enabled,
        online: isRunnerOnline(r.lastSeenAt, now, this.cfg.runnerOfflineSec),
        capabilities: readCapabilities(r.capabilities),
      })),
      heartbeats: heartbeats.map((h) => ({ id: h.id, name: h.name, state: heartbeatStatus(h, now).state, heldByPause: fellDueInPause(h, now, this.pauses.recentPauses) })),
      openAlerts,
      now,
      warnDays: this.cfg.credentialExpiryWarnDays,
      inBootGrace: this.pauses.inGrace(now),
    });
    let opened = 0;
    for (const req of plan.open) {
      const done = await this.txManager.run(async () => {
        const alertId = await this.repo.open(req.kind, req.subjectKey, now);
        if (!alertId) return false;
        const payload: FleetHealthAlertPayload = {
          alertId, kind: req.kind, runner: req.runner, provider: req.provider, expiresAt: req.expiresAt, heartbeat: req.heartbeat,
        };
        await this.outbox.record({ type: FLEET_HEALTH_ALERT, payload, metadata: { eventId: alertId } });
        // Permissions P2 US-004: the entry belongs to the episode's own transaction, so a rejected
        // record rolls the alert and its event back and detect rejects for the next tick to retry.
        await this.audit.record({
          key: 'system.health.detect',
          resourceType: 'fleet-health-alert',
          resourceId: alertId,
          projectId: null,
          summary: `opened ${req.kind}`,
        });
        return true;
      });
      if (done) opened += 1;
    }
    // Permissions P2 US-004: one entry per run that closed episodes, with the same rollback rule.
    const closed = plan.close.length > 0
      ? await this.audit.audited(
        async () => {
          const closedIds = await this.repo.close(plan.close, now);
          // Resolve only this transaction's successful closes, even when a replica won part of the batch.
          if (closedIds.length > 0) await this.notifications.resolveBySource('fleet_health_alert', closedIds, now);
          return closedIds.length;
        },
        (count) => count === 0 ? [] : [{
          key: 'system.health.detect',
          resourceType: 'fleet-health-alert',
          resourceId: 'all',
          projectId: null,
          summary: `closed ${count}`,
        }],
      )
      : 0;
    return { opened, closed };
  }
}
