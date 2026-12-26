import { Test, type TestingModule } from '@nestjs/testing';
import { GlobalStubsModule } from '../../common/test-helpers/global-stubs.module';
import { CiSyncCoreModule } from './ci-sync-core.module';
import { CiSyncFailureReader } from './ci-sync-failure.reader';
import { CI_TARGET_REPOSITORY } from './ci-target.domain';
import { CiSyncTokenRefReader } from './ci-sync-token-ref.reader';
import { CiTargetQueue } from './ci-target.queue';
import { PrismaCiTargetRepository } from './prisma-ci-target.repository';
import { SecretTargetsService } from './secret-targets.service';

describe('CiSyncCoreModule', () => {
  let module: TestingModule | undefined;

  afterEach(async () => {
    await module?.close();
    module = undefined;
  });

  it('compiles without a database and provides the repository', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, CiSyncCoreModule] }).compile();

    expect(module.get(CI_TARGET_REPOSITORY)).toBeInstanceOf(PrismaCiTargetRepository);
  });

  it('exports the token reference reader, the queue, the secret targets and the failure reader, and no repository token', () => {
    expect(Reflect.getMetadata('exports', CiSyncCoreModule)).toEqual([CiSyncTokenRefReader, CiTargetQueue, SecretTargetsService, CiSyncFailureReader]);
  });
});
