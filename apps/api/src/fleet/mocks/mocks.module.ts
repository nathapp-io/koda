import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { LiveModule } from '../../live/live.module';
import { ProjectAccessModule } from '../../projects/project-access.module';
import { ArtifactStoreModule } from '../artifacts/artifact-store.module';
import { ThreadStoreModule } from '../threads/thread-store.module';
import { MockContentController } from './mock-content.controller';
import { MockReadService } from './mock-read.service';
import { MOCK_REPOSITORY } from './mock.repository';
import { MocksController } from './mocks.controller';
import { MocksService } from './mocks.service';
import { PrismaMockRepository } from './prisma-mock.repository';

/** Versioned HTML mocks. The agent tools and HTTP routes consume `MocksService`; the routes go through `MockReadService`. */
@Module({
  imports: [PrismaModule, LiveModule, ArtifactStoreModule, ThreadStoreModule, ProjectAccessModule],
  controllers: [MocksController, MockContentController],
  providers: [PrismaMockRepository, { provide: MOCK_REPOSITORY, useExisting: PrismaMockRepository }, MocksService, MockReadService],
  exports: [MocksService],
})
export class MocksModule {}
