import { Test, type TestingModule } from '@nestjs/testing';
import { GlobalStubsModule } from '../../common/test-helpers/global-stubs.module';
import { CI_RUN_REPOSITORY } from './ci-run.domain';
import { CiTimeoutReader } from './ci-timeout.reader';
import { CiRunsCoreModule } from './ci-runs-core.module';
import { PrismaCiRunRepository } from './prisma-ci-run.repository';

describe('CiRunsCoreModule', () => {
  let module: TestingModule | undefined;

  afterEach(async () => {
    await module?.close();
    module = undefined;
  });

  it('compiles without a database and provides the repository behind its token', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, CiRunsCoreModule] }).compile();

    expect(module.get(CI_RUN_REPOSITORY)).toBeInstanceOf(PrismaCiRunRepository);
  });

  it('US-006: exports the dashboard\'s timeout read, and no repository token', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, CiRunsCoreModule] }).compile();

    expect(module.get(CiTimeoutReader)).toBeInstanceOf(CiTimeoutReader);
    expect(Reflect.getMetadata('exports', CiRunsCoreModule) ?? []).toEqual([CiTimeoutReader]);
  });
});
