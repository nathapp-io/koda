import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { NotificationsRepository } from '../notifications.repository';
import { MissionNoticesRepository } from './mission-notices.repository';
import { MissionNoticeTracker } from './mission-notice-tracker.service';

/**
 * missions-attention US-003: the mission notice rows and their rules, importable by the missions module without a
 * cycle (as `BudgetStoreModule` is), and by the notifications module. `NotificationsRepository` is provided for
 * this module alone; only the tracker is exported.
 */
@Module({
  imports: [PrismaModule],
  providers: [MissionNoticesRepository, NotificationsRepository, MissionNoticeTracker],
  exports: [MissionNoticeTracker],
})
export class MissionNoticeStoreModule {}
