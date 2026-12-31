import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { OutboxModule } from '../outbox/outbox.module';
import { ProjectAccessModule } from '../projects/project-access.module';
import { REMINDER_REPOSITORY } from './domain/reminder.domain';
import { MeRemindersController } from './me-reminders.controller';
import { PrismaReminderRepository } from './prisma-reminder.repository';
import { ReminderDueSubscriber } from './reminder-due.subscriber';
import { ReminderTicker } from './reminder.ticker';
import { RemindersService } from './reminders.service';

/**
 * US-006: the reminder rows. `PrismaReminderRepository` stays private to the module behind
 * `REMINDER_REPOSITORY`; only `RemindersService` is exported.
 *
 * US-008: the ticker that makes the due reminders due and the outbox subscriber that tells their
 * owners, so the module also imports `OutboxModule` for the publisher it registers on and the outbox
 * the ticker records its event with.
 */
@Module({
  imports: [NotificationsModule, OutboxModule, ProjectAccessModule],
  controllers: [MeRemindersController],
  providers: [
    PrismaReminderRepository,
    { provide: REMINDER_REPOSITORY, useExisting: PrismaReminderRepository },
    RemindersService,
    ReminderTicker,
    ReminderDueSubscriber,
  ],
  exports: [RemindersService],
})
export class RemindersModule {}
