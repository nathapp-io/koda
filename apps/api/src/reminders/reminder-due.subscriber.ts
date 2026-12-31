import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ITransactionManager, TRANSACTION_MANAGER } from '@nathapp/nestjs-data';
import { NotificationWriter } from '../notifications/notification-writer';
import { TITLE_MAX, truncate, type NotificationDraft } from '../notifications/notification.types';
import { FanOutPublisher } from '../outbox/fan-out-publisher';
import { SystemWriter } from '../permissions/system-writer.decorator';
import {
  REMINDER_REPOSITORY,
  reminderSourceId,
  type IReminderRepository,
  type ReminderRecord,
} from './domain/reminder.domain';
import { REMINDER_DUE, parseReminderDuePayload } from './reminder-due.event';

/** The one reminder of a date, for its owner: the reminder's text is the title, on the reminders page. */
function draftOf(row: ReminderRecord, dueAt: Date): NotificationDraft {
  return {
    userId: row.userId,
    // Never the reminder's project: the message is the owner's, not the project's.
    projectId: null,
    category: 'REMINDERS',
    kind: 'reminder_due',
    title: truncate(row.text, TITLE_MAX),
    body: null,
    link: '/reminders',
    params: {},
    sourceType: 'reminder',
    sourceId: reminderSourceId(row.id, dueAt),
    actorId: null,
  };
}

/**
 * US-008: turns the ticker's `reminder_due` event into one notification for the reminder's owner, built
 * like `FleetHealthAlertSubscriber`. The outbox owns the action context, so this leaves it alone.
 *
 * The event is sent after the reminder's own transaction committed, so the reminder is read again here:
 * a reminder that is gone, or whose `dueAt` is no longer the date of the event, is told to nobody.
 */
@Injectable()
@SystemWriter('system.reminder.notify')
export class ReminderDueSubscriber implements OnModuleInit {
  private readonly logger = new Logger(ReminderDueSubscriber.name);

  constructor(
    private readonly registry: FanOutPublisher,
    private readonly writer: NotificationWriter,
    @Inject(REMINDER_REPOSITORY) private readonly repo: IReminderRepository,
    @Inject(TRANSACTION_MANAGER) private readonly txManager: ITransactionManager,
  ) {}

  onModuleInit(): void {
    this.registry.register(REMINDER_DUE, this.handle);
  }

  readonly handle = async (payload: unknown): Promise<void> => {
    const event = parseReminderDuePayload(payload);
    if (event === null) {
      this.logger.warn(`${REMINDER_DUE}: malformed payload skipped`);
      return;
    }
    const row = await this.repo.findById(event.reminderId);
    if (row === null || row.dueAt === null || row.dueAt.getTime() !== event.dueAt.getTime()) return;

    await this.writer.deliver([draftOf(row, event.dueAt)]);
    // Delivery commits first: if the reminder was acknowledged, deleted or went due again while the
    // message was written, reconcile under the reminder's share lock.
    await this.txManager.run(async () => {
      const after = await this.repo.shareLockedDueAt(event.reminderId);
      if (after === null || after.dueAt === null || after.dueAt.getTime() !== event.dueAt.getTime()) {
        await this.writer.resolve('reminder', [reminderSourceId(event.reminderId, event.dueAt)], new Date());
      }
    });
  };
}
