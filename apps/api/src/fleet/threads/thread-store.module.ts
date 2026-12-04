import { LiveModule } from '../../live/live.module';
import { ConfigModule } from '@nestjs/config';
import { emailConfig } from '../../config/email.config';
import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { FleetActivityModule } from '../activity/fleet-activity.module';
import { BudgetStoreModule } from '../budgets/budget-store.module';
import { FleetJobsModule } from '../jobs/fleet-jobs.module';
import { CHAT_THREAD_REPOSITORY } from './domain/chat-thread.domain';
import { PrismaChatThreadRepository } from './prisma-chat-thread.repository';

/** Plan D160-style store module: thread storage importable by ThreadsModule, SyncModule and,
 *  through ThreadsModule, FleetJobsModule's siblings — without a cycle. */
@Module({
  imports: [LiveModule, PrismaModule, FleetJobsModule, FleetActivityModule, BudgetStoreModule, ConfigModule.forFeature(emailConfig)],
  providers: [PrismaChatThreadRepository, { provide: CHAT_THREAD_REPOSITORY, useExisting: PrismaChatThreadRepository }],
  exports: [CHAT_THREAD_REPOSITORY, FleetJobsModule],
})
export class ThreadStoreModule {}
