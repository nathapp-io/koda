import { Test, type TestingModule } from '@nestjs/testing';
import { GlobalStubsModule } from '../../common/test-helpers/global-stubs.module';
import { JobVariableReader } from './job-variable.reader';
import { PrismaSecretRepository } from './prisma-secret.repository';
import { SecretIssueRecorder } from './secret-issue.recorder';
import { SecretValueCleaner } from './secret-value-cleaner';
import { SECRET_REPOSITORY } from './secret.domain';
import { StoredValueWriter } from './stored-value.writer';
import { SecretsCoreModule } from './secrets-core.module';
import { ConfiguredSecretStoreRegistry, SECRET_STORE_REGISTRY } from './store/secret-store-registry';

describe('SecretsCoreModule', () => {
  let module: TestingModule | undefined;

  afterEach(async () => {
    await module?.close();
    module = undefined;
  });

  it('compiles without a database or a store, and provides its parts', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, SecretsCoreModule] }).compile();

    expect(module.get(SECRET_STORE_REGISTRY)).toBeInstanceOf(ConfiguredSecretStoreRegistry);
    expect(module.get(SECRET_REPOSITORY)).toBeInstanceOf(PrismaSecretRepository);
    expect(module.get(SecretValueCleaner)).toBeInstanceOf(SecretValueCleaner);
    expect(module.get(JobVariableReader)).toBeInstanceOf(JobVariableReader);
    expect(module.get(SecretIssueRecorder)).toBeInstanceOf(SecretIssueRecorder);
    expect(module.get(StoredValueWriter)).toBeInstanceOf(StoredValueWriter);
  });

  it('exports the registry, the cleaner and the reader, the issue recorder and the writer, never a repository token', () => {
    expect(Reflect.getMetadata('exports', SecretsCoreModule)).toEqual([
      SECRET_STORE_REGISTRY,
      SecretValueCleaner,
      JobVariableReader,
      SecretIssueRecorder,
      StoredValueWriter,
    ]);
  });
});
