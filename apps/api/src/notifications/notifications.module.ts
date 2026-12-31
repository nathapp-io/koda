import { Module } from '@nestjs/common';
import { ApprovalEngineModule } from '../approvals/approval-engine.module';
import { AuthRepositoryModule } from '../auth/auth-repository.module';
import { TicketWatchRouteCommands } from './ticket-watch-route.commands';
import { ApprovalRequestedSubscriber } from './approvals/approval-requested.subscriber';
import { LiveModule } from '../live/live.module';
import { OutboxModule } from '../outbox/outbox.module';
import { ProjectAccessModule } from '../projects/project-access.module';
import { EmailContentBuilder } from '../email/email-content.builder';
import { EmailDispatcher } from '../email/email-dispatcher';
import { NotificationEmailRecipients } from '../email/notification-email-recipients';
import { NotificationEligibility } from './notification-eligibility';
import { NotificationPreferencesService } from './notification-preferences.service';
import { NotificationRetentionProcessor } from './notification-retention.processor';
import { MeNotificationsController } from './me-notifications.controller';
import { MeNotificationsService } from './me-notifications.service';
import { NotificationWriter } from './notification-writer';
import { NotificationsRepository } from './notifications.repository';
import { TicketMentionResolver } from './ticket-mention.resolver';
import { TicketNotificationReadsRepository } from './ticket-notification-reads.repository';
import { TicketNotificationSubscriber } from './ticket-notification.subscriber';
import { TicketWatchController } from './ticket-watch.controller';
import { TicketWatchService } from './ticket-watch.service';
import { TicketWatchersRepository } from './ticket-watchers.repository';
import { BudgetStoreModule } from '../fleet/budgets/budget-store.module';
import { HeartbeatsModule } from '../fleet/heartbeats/heartbeats.module';
import { MissionNoticeStoreModule } from './fleet/mission-notice-store.module';
import { FleetBudgetIncidentSubscriber } from './fleet/fleet-budget-incident.subscriber';
import { FleetCiTargetAddedSubscriber } from './fleet/fleet-ci-target-added.subscriber';
import { FleetHealthAlertSubscriber } from './fleet/fleet-health-alert.subscriber';
import { FleetHealthAlertsRepository } from './fleet/fleet-health-alerts.repository';
import { FleetHealthDetector } from './fleet/fleet-health.detector';
import { FleetJobOutcomeSubscriber } from './fleet/fleet-job-outcome.subscriber';
import { FleetFlowStoppedSubscriber } from './fleet/fleet-flow-stopped.subscriber';
import { FleetMissionNoticeSubscriber } from './fleet/fleet-mission-notice.subscriber';
import { OperatorActionSubscriber } from './fleet/operator-action.subscriber';
import { FleetNotificationReader } from './fleet/fleet-notification.reader';

/**
 * Fleet S4a: in-app notifications. Producers are outbox fan-out handlers (D500); the writer is the
 * only path that inserts rows. Controllers are added in Tasks A8-A9.
 *
 * US-005: the health detector reads the heartbeats through `HeartbeatsModule`'s `HeartbeatReader`.
 */
@Module({
  imports: [OutboxModule, LiveModule, ProjectAccessModule, BudgetStoreModule, MissionNoticeStoreModule, HeartbeatsModule, ApprovalEngineModule, AuthRepositoryModule],
  controllers: [MeNotificationsController, TicketWatchController],
  providers: [
    MeNotificationsService,
    TicketWatchService,
    TicketWatchRouteCommands,
    NotificationsRepository,
    TicketWatchersRepository,
    NotificationPreferencesService,
    NotificationEligibility,
    NotificationWriter,
    // Fleet S4b US-002: scheduling and delivery
    NotificationEmailRecipients,
    EmailContentBuilder,
    EmailDispatcher,
    NotificationRetentionProcessor,
    TicketNotificationReadsRepository,
    TicketMentionResolver,
    TicketNotificationSubscriber,
    ApprovalRequestedSubscriber,
    // Fleet S4a §2.4 (Part D)
    FleetNotificationReader,
    FleetHealthAlertsRepository,
    FleetJobOutcomeSubscriber,
    FleetFlowStoppedSubscriber,
    FleetMissionNoticeSubscriber,
    FleetBudgetIncidentSubscriber,
    FleetCiTargetAddedSubscriber,
    FleetHealthDetector,
    FleetHealthAlertSubscriber,
    OperatorActionSubscriber,
  ],
  // `NotificationPreferencesService` is exported for the Telegram dispatcher (operator-telegram US-007),
  // which decides a row's CATEGORY_OFF with the same switch the writer queued it by.
  exports: [
    NotificationWriter,
    NotificationEligibility,
    EmailDispatcher,
    EmailContentBuilder,
    NotificationPreferencesService,
  ],
})
export class NotificationsModule {}
