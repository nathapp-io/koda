import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { ProjectAccessModule } from '../projects/project-access.module';
import { REMINDER_REPOSITORY } from './domain/reminder.domain';
import { MeRemindersController } from './me-reminders.controller';
import { PrismaReminderRepository } from './prisma-reminder.repository';
import { RemindersService } from './reminders.service';

@Module({
  imports: [NotificationsModule, ProjectAccessModule],
  controllers: [MeRemindersController],
  providers: [
    PrismaReminderRepository,
    { provide: REMINDER_REPOSITORY, useExisting: PrismaReminderRepository },
    RemindersService,
  ],
  exports: [RemindersService],
})
export class RemindersModule {}
