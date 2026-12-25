import { Test, type TestingModule } from '@nestjs/testing';
import { GlobalStubsModule } from '../../common/test-helpers/global-stubs.module';
import { PrismaSecretRepository } from './prisma-secret.repository';
import { SecretValueCleaner } from './secret-value-cleaner';
import { SECRET_REPOSITORY } from './secret.domain';
import { SecretsCoreModule } from './secrets-core.module';
import { ConfiguredSecretStoreRegistry, SECRET_STORE_REGISTRY } from './store/secret-store-registry';

describe('SecretsCoreModule', () => {
  let module: TestingModule | undefined;

  afterEach(async () => {
    await module?.close();
    module = undefined;
  });

  it('compiles without a database or a store, and provides its three parts', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, SecretsCoreModule] }).compile();

    expect(module.get(SECRET_STORE_REGISTRY)).toBeInstanceOf(ConfiguredSecretStoreRegistry);
    expect(module.get(SECRET_REPOSITORY)).toBeInstanceOf(PrismaSecretRepository);
    expect(module.get(SecretValueCleaner)).toBeInstanceOf(SecretValueCleaner);
  });

  it('exports the registry, the repository token and the cleaner', () => {
    expect(Reflect.getMetadata('exports', SecretsCoreModule)).toEqual([
      SECRET_STORE_REGISTRY,
      SECRET_REPOSITORY,
      SecretValueCleaner,
    ]);
  });
});
