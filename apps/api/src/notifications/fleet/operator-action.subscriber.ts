import { SystemWriter } from '../../permissions/system-writer.decorator';
import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { FanOutPublisher } from '../../outbox/fan-out-publisher';
import { NotificationEligibility } from '../notification-eligibility';
import { NotificationWriter } from '../notification-writer';
import { operatorCiRerunDraft, operatorJobActionDraft, operatorRunnerNotRestartedDraft } from './fleet-notification-drafts';
import { FLEET_OPERATOR_ACTION, parseOperatorActionPayload, type FleetOperatorActionPayload } from './fleet-notification-events';
import { FleetNotificationReader } from './fleet-notification.reader';

/**
 * operator-actions US-010: `fleet_operator_action` -> the person who asked for the job (or every global admin
 * when an agent did), and every global admin when a stop failed or a restart never came. No reconcile step:
 * an action that ended does not change. Throws only on database failure.
 */
@Injectable()
@SystemWriter('system.notification.fleet')
export class OperatorActionSubscriber implements OnModuleInit {
  private readonly logger = new Logger(OperatorActionSubscriber.name);

  constructor(
    private readonly registry: FanOutPublisher,
    private readonly eligibility: NotificationEligibility,
    private readonly writer: NotificationWriter,
    private readonly reader: FleetNotificationReader,
  ) {}

  onModuleInit(): void {
    this.registry.register(FLEET_OPERATOR_ACTION, this.handle);
  }

  readonly handle = async (payload: unknown): Promise<void> => {
    const p = parseOperatorActionPayload(payload);
    if (!p) {
      this.logger.warn(`${FLEET_OPERATOR_ACTION}: malformed payload skipped`);
      return;
    }
    if (p.outcome === 'not_restarted') {
      const adminIds = await this.eligibility.findGlobalAdminIds();
      await this.writer.deliver(adminIds.map((userId) => operatorRunnerNotRestartedDraft(p, userId)));
      return;
    }
    if (p.kind === 'rerun_ci') {
      // CI rerun notices are global-admin broadcasts, but still require the project to exist.
      if (p.projectId === null || await this.reader.projectSlug(p.projectId) === null) return;
      const adminIds = await this.eligibility.findGlobalAdminIds();
      await this.writer.deliver(adminIds.map((userId) => operatorCiRerunDraft(p, userId)));
      return;
    }
    // A job's stop links to the job's page, so a deleted project has nobody to send to.
    const slug = p.projectId === null ? null : await this.reader.projectSlug(p.projectId);
    if (slug === null) return;
    const userIds = p.kind === 'stop_leftovers'
      ? await this.eligibility.findGlobalAdminIds()
      : await this.recipientsOf(p);
    await this.writer.deliver(userIds.map((userId) => operatorJobActionDraft(p, slug, userId)));
  };

  /** Who hears about a job's stop: the person who asked for it, or every global admin when an agent did. */
  private async recipientsOf(p: FleetOperatorActionPayload): Promise<readonly string[]> {
    if (p.outcome === 'stopped' && p.requestedByType === 'USER' && p.requestedById !== null) {
      return [p.requestedById];
    }
    return this.eligibility.findGlobalAdminIds();
  }
}
