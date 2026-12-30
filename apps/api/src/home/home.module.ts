import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { HomeController } from './home.controller';
import { HOME_REPOSITORY } from './home.domain';
import { HomeService } from './home.service';
import { PrismaHomeRepository } from './prisma-home.repository';

/**
 * UX redesign slice 2: the cross-project dashboard snapshot behind GET /home (MASTER-PLAN §6).
 * `HomeService` is exported for the Telegram digest (operator-telegram US-009), whose Needs you
 * section is the same answer a person sees on the dashboard.
 */
@Module({
  imports: [PrismaModule],
  controllers: [HomeController],
  providers: [PrismaHomeRepository, { provide: HOME_REPOSITORY, useExisting: PrismaHomeRepository }, HomeService],
  exports: [HomeService],
})
export class HomeModule {}
