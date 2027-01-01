import { Reflector } from '@nestjs/core';
import { PERMISSION_CATALOG, PENDING_SURFACE_KEYS } from './catalog';
import { SYSTEM_WRITER_METADATA, SystemWriter } from './system-writer.decorator';
import { EmailDispatcher } from '../email/email-dispatcher';
import { ApprovalRequestExpirySweeper } from '../approvals/approval-request-expiry.sweeper';
import { BudgetSweeper } from '../fleet/budgets/budget-sweeper';
import { BundleIngestSweeper } from '../fleet/ingest/bundle-ingest.sweeper';
import { KnowledgePoller } from '../fleet/knowledge/knowledge-poller';
import { KnowledgeIndexQueue } from '../fleet/knowledge/knowledge-index.queue';
import { FleetLogRetentionProcessor } from '../fleet/logs/fleet-log-retention.processor';
import { EnrollmentRetentionProcessor } from '../fleet/runners/enrollment-retention.processor';
import { ScheduleTicker } from '../fleet/schedules/schedule-ticker';
import { ReviewEventMinter } from '../fleet/reviews/review-event.minter';
import { FleetPrReviewPass } from '../fleet/reviews/fleet-pr-review.pass';
import { FixFollowUpSubscriber } from '../fleet/reviews/fix-follow-up.subscriber';
import { ProjectDeletionJobsListener } from '../fleet/jobs/project-deletion-jobs.listener';
import { VcsProjectDeletionListener } from '../vcs/vcs-project-deletion.listener';
import { FleetSweeper } from '../fleet/sync/fleet-sweeper';
import { FleetPrStateRefresher } from '../fleet/tickets/fleet-pr-state.refresher';
import { FleetHealthDetector } from '../notifications/fleet/fleet-health.detector';
import { MemoryGovernanceProcessor } from '../memory/memory-governance.processor';
import { NotificationRetentionProcessor } from '../notifications/notification-retention.processor';
import { OutboxRetentionProcessor } from '../outbox/outbox-retention.processor';
import { AuditRetentionProcessor } from '../audit/audit-retention.processor';
import { WebhookDeliveryRetentionProcessor } from '../webhook-security/webhook-delivery-retention.processor';
import { ApprovalRetentionProcessor } from '../approvals/approval-retention.processor';
import { ThreadImageRetentionProcessor } from '../fleet/threads/images/thread-image-retention.processor';
import { CiSyncSubscriber } from '../fleet/ci-sync/ci-sync.subscriber';
import { CiSyncSweeper } from '../fleet/ci-sync/ci-sync.sweeper';
import { CronOptimizeStrategy } from '../rag/strategies/cron-optimize.strategy';
import { CounterOptimizeStrategy } from '../rag/strategies/counter-optimize.strategy';
import { ManualOptimizeStrategy } from '../rag/strategies/manual-optimize.strategy';
import { VcsPollingService } from '../vcs/vcs-polling.service';
import { VcsPrSyncService } from '../vcs/vcs-pr-sync.service';
import { VcsWebhookService } from '../vcs/vcs-webhook.service';
import { CiWebhookService } from '../ci-webhook/ci-webhook.service';
import { WebhookDeliveryHandler } from '../webhook/webhook-delivery.handler';
import { MemoryOutboxSubscriber } from '../memory/memory-outbox.subscriber';
import { KbTicketLifecycleSubscriber } from '../rag/kb-ticket-lifecycle.subscriber';
import { EntityGraphOutboxSubscriber } from '../entity-graph/entity-graph-outbox.subscriber';
import { CodeIntelOutboxSubscriber } from '../code-intel/code-intel-outbox.subscriber';
import { TicketNotificationSubscriber } from '../notifications/ticket-notification.subscriber';
import { FleetBudgetIncidentSubscriber } from '../notifications/fleet/fleet-budget-incident.subscriber';
import { FleetHealthAlertSubscriber } from '../notifications/fleet/fleet-health-alert.subscriber';
import { FleetJobOutcomeSubscriber } from '../notifications/fleet/fleet-job-outcome.subscriber';
import { FleetFlowStoppedSubscriber } from '../notifications/fleet/fleet-flow-stopped.subscriber';
import { FleetMissionNoticeSubscriber } from '../notifications/fleet/fleet-mission-notice.subscriber';
import { OperatorActionSubscriber } from '../notifications/fleet/operator-action.subscriber';
import { AssistantActionOutcomeSubscriber } from '../fleet/assistant/requests/assistant-action-outcome.subscriber';
import { ThreadIngestHook } from '../fleet/threads/ingest/thread-ingest.module';
import { FanOutPublisher } from '../outbox/fan-out-publisher';
import { FleetFlowPublishListener } from '../fleet/flows/fleet-flow-publish.listener';
import { MissionTicker } from '../fleet/missions/mission.ticker';
import { MissionCheckpointCommentSubscriber } from '../fleet/missions/mission-checkpoint-comment.subscriber';
import { FleetFlowTicker } from '../fleet/flows/fleet-flow.ticker';
import { FleetFlowStopTicketSubscriber } from '../fleet/flows/fleet-flow-stop-ticket.subscriber';
import { TicketPrLinkRetrySubscriber } from '../tickets/ticket-pr-link-retry.subscriber';
import { ThreadPrReviewListener } from '../fleet/threads/thread-pr-review.listener';
import { ThreadWaitingListener } from '../fleet/threads/thread-waiting.listener';
import { ThreadWaitingSweeper } from '../fleet/threads/thread-waiting.sweeper';
import { PrCommandService } from '../fleet/reviews/pr-command.service';
import { OperatorTicker } from '../fleet/operator/operator.ticker';
import { OperatorActions } from '../fleet/operator/operator-actions';
import { ReminderTicker } from '../reminders/reminder.ticker';
import { ReminderDueSubscriber } from '../reminders/reminder-due.subscriber';
import { OperatorRetentionProcessor } from '../fleet/operator/operator-retention.processor';
import { TelegramLinkPoller } from '../telegram/telegram-link.poller';
import { CiRunPoller } from '../fleet/ci-runs/ci-run.poller';
import { ReleaseWatchPoller } from '../fleet/release-watch/release-watch.poller';
import { TelegramDispatcher } from '../telegram/telegram-dispatcher';

const writers = new Map<Function, string>([
  [EmailDispatcher, 'system.email.dispatch'],
  // US-012: the approval engine's own expiry sweep is the only declarer of the key.
  [ApprovalRequestExpirySweeper, 'system.approval.expire'],
  [BudgetSweeper, 'system.budget.window-reset'],
  [BundleIngestSweeper, 'system.ingest.drain'],
  [KnowledgePoller, 'system.knowledge.poll'],
  [KnowledgeIndexQueue, 'system.knowledge.index'],
  [FleetLogRetentionProcessor, 'system.log.retention'],
  [EnrollmentRetentionProcessor, 'system.enrollment.retention'],
  [ScheduleTicker, 'system.schedule.dispatch'],
  [FleetPrReviewPass, 'system.pr-review.dispatch'],
  [FixFollowUpSubscriber, 'system.pr-fix.follow-up'],
  // Review P2 US-001: a soft-deleted project's unstarted fleet jobs end under this writer.
  [ProjectDeletionJobsListener, 'system.project.quiesce'],
  // Review P2 US-002: the same key also deactivates the project's active VCS connections.
  [VcsProjectDeletionListener, 'system.project.quiesce'],
  [ReviewEventMinter, 'system.review.decision'],
  [FleetSweeper, 'system.job.crash-silent-runner'],
  [FleetPrStateRefresher, 'system.ticket-link.pr-refresh'],
  [FleetHealthDetector, 'system.health.detect'],
  [MemoryGovernanceProcessor, 'system.memory.govern'],
  [NotificationRetentionProcessor, 'system.notification.retention'],
  [OutboxRetentionProcessor, 'system.outbox.retention'],
  // review-1119 US-002: the nightly webhook-delivery and audit purges.
  [WebhookDeliveryRetentionProcessor, 'system.webhook-delivery.retention'],
  [AuditRetentionProcessor, 'system.audit.retention'],
  // review-1119 US-003: the nightly settled-approval-request purge.
  [ApprovalRetentionProcessor, 'system.approval.retention'],
  // thread-images US-010: the nightly attached-image expiry and stale-upload sweep.
  [ThreadImageRetentionProcessor, 'system.thread-image.retention'],
  [CiSyncSubscriber, 'system.secret.ci-sync'],
  [CiSyncSweeper, 'system.secret.ci-sync'],
  [CronOptimizeStrategy, 'system.rag.optimize'],
  [CounterOptimizeStrategy, 'system.rag.optimize'],
  [ManualOptimizeStrategy, 'system.rag.optimize'],
  [VcsPollingService, 'system.vcs.poll-issues'],
  [VcsPrSyncService, 'system.vcs.pr-merge-transition'],
  [VcsWebhookService, 'system.vcs.webhook-intake'],
  [CiWebhookService, 'system.ci.ticket-create'],
  [WebhookDeliveryHandler, 'system.webhook.deliver'],
  [MemoryOutboxSubscriber, 'system.memory.extract-from-event'],
  [KbTicketLifecycleSubscriber, 'system.kb.ticket-index'],
  [EntityGraphOutboxSubscriber, 'system.entity-graph.write'],
  [CodeIntelOutboxSubscriber, 'system.codeintel.index-commit'],
  [TicketNotificationSubscriber, 'system.notification.ticket'],
  [FleetBudgetIncidentSubscriber, 'system.notification.fleet'],
  [FleetHealthAlertSubscriber, 'system.notification.fleet'],
  [FleetJobOutcomeSubscriber, 'system.notification.fleet'],
  [FleetFlowStoppedSubscriber, 'system.notification.fleet'],
  [FleetMissionNoticeSubscriber, 'system.notification.fleet'],
  // operator-actions US-010: the notification of a settled operator action.
  [OperatorActionSubscriber, 'system.notification.fleet'],
  [ThreadIngestHook, 'system.thread.ingest'],
  [AssistantActionOutcomeSubscriber, 'system.thread.ingest'],
  [FanOutPublisher, 'system.outbox.dispatch'],
  [FleetFlowPublishListener, 'system.flow.respec'],
  [FleetFlowTicker, 'system.flow.advance'],
  [MissionTicker, 'system.mission.advance'],
  // missions-attention US-006: the handler that posts a checkpoint's comment on the mission's pull request.
  [MissionCheckpointCommentSubscriber, 'system.mission.advance'],
  [FleetFlowStopTicketSubscriber, 'system.flow.ticket'],
  // Review B2: the durable retry of a classic auto-PR link write after the forge PR exists.
  [TicketPrLinkRetrySubscriber, 'system.ticket-link.pr-refresh'],
  // thread-publish-pr US-005: the one bot review a thread's first draft PR starts, dispatched on the
  // publisher's behalf after the publish result is committed.
  [ThreadPrReviewListener, 'system.thread-pr-review.dispatch'],
  // thread-steer US-004: the listener that starts a thread's waiting turn after the check commits.
  [ThreadWaitingListener, 'system.thread-waiting.start'],
  // pre-release-fixes US-002: the bounded sweep that starts the turns a lost check left stranded.
  [ThreadWaitingSweeper, 'system.thread-waiting.start'],
  // pr-commands-and-review-fixes US-004: the awaited acceptance seam a PR comment delivery reaches. Its
  // ledger insert commits inside the webhook request, so it declares its own system key.
  [PrCommandService, 'system.pr-command.dispatch'],
  // operator-findings US-003: the run over the operator's checks every minute.
  [OperatorTicker, 'system.operator.check'],
  // operator-actions US-005: the operator's own actions — stopping a silent job.
  [OperatorActions, 'system.operator.act'],
  // operator-findings US-008: the nightly purge of closed operator findings.
  [OperatorRetentionProcessor, 'system.operator.retention'],
  // operator-ci-rerun US-004: the CI watch over the watched repositories.
  [CiRunPoller, 'system.ci.watch'],
  [ReleaseWatchPoller, 'system.release.watch'],
  // operator-telegram US-004: the poller that takes a connect code sent to the bot.
  [TelegramLinkPoller, 'system.telegram.link'],
  // operator-telegram US-007: the dispatcher of queued Telegram messages.
  [TelegramDispatcher, 'system.telegram.dispatch'],
  // operator-heartbeats-reminders US-008: the reminder ticker and the notification of a due reminder.
  [ReminderTicker, 'system.reminder.due'],
  [ReminderDueSubscriber, 'system.reminder.notify'],
]);

const reflector = new Reflector();

describe('@SystemWriter', () => {
  it('AC-1: puts the system catalog key on a decorated class', () => {
    class Writer {}
    SystemWriter('system.outbox.retention')(Writer);
    expect(reflector.get(SYSTEM_WRITER_METADATA, Writer)).toBe('system.outbox.retention');
  });

  it('AC-2: rejects a role key at decoration factory time', () => {
    expect(() => SystemWriter('ticket.read')).toThrow(expect.objectContaining({ message: expect.stringContaining('ticket.read') }));
  });

  it('AC-3: rejects an unknown system key at decoration factory time', () => {
    expect(() => SystemWriter('system.no-such-writer')).toThrow(
      expect.objectContaining({ message: expect.stringContaining('system.no-such-writer') }),
    );
  });

  it('AC-4: reads the complete class-to-key declaration map', () => {
    const actual = new Map([...writers].map(([writer]) => [writer.name, reflector.get<string>(SYSTEM_WRITER_METADATA, writer)]));
    const expected = new Map([...writers].map(([writer, key]) => [writer.name, key]));
    expect(writers).toHaveLength(67);
    expect(actual).toEqual(expected);
  });

  it('US-012: the respec listener declares the now-live system writer', () => {
    expect(PENDING_SURFACE_KEYS.has('system.flow.respec')).toBe(false);
    expect(writers.get(FleetFlowPublishListener)).toBe('system.flow.respec');
  });

  it('US-017: the flow ticker declares the now-live advance writer', () => {
    expect(PENDING_SURFACE_KEYS.has('system.flow.advance')).toBe(false);
    expect(writers.get(FleetFlowTicker)).toBe('system.flow.advance');
  });

  it('AC-5: declares every non-pending system catalog key and no other key', () => {
    const declared = new Set([...writers.values()]);
    const systemKeys = new Set(
      PERMISSION_CATALOG
        .filter(({ access, key }) => access === 'system' && !PENDING_SURFACE_KEYS.has(key))
        .map(({ key }) => key),
    );
    expect(declared).toEqual(systemKeys);
  });
});
