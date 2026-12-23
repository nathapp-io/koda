import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { LiveModule } from '../../live/live.module';
import { ArtifactStoreModule } from '../artifacts/artifact-store.module';
import { MOCK_REPOSITORY } from './mock.repository';
import { MocksService } from './mocks.service';
import { PrismaMockRepository } from './prisma-mock.repository';

/** Versioned HTML mocks. The agent tools and HTTP routes consume `MocksService`. */
@Module({
  imports: [PrismaModule, LiveModule, ArtifactStoreModule],
  providers: [PrismaMockRepository, { provide: MOCK_REPOSITORY, useExisting: PrismaMockRepository }, MocksService],
  exports: [MocksService],
})
export class MocksModule {}
