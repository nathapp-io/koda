import { Test, type TestingModule } from '@nestjs/testing';
import { GlobalStubsModule } from '../../common/test-helpers/global-stubs.module';
import { FleetSecretStoresController } from './fleet-secret-stores.controller';
import { FleetSecretsController } from './fleet-secrets.controller';
import { ProjectSecretsController } from './project-secrets.controller';
import { SecretsModule } from './secrets.module';
import { SecretsService } from './secrets.service';

describe('SecretsModule', () => {
  let module: TestingModule | undefined;

  afterEach(async () => {
    await module?.close();
    module = undefined;
  });

  it('compiles without a database or a store, and resolves the service and every controller', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, SecretsModule] }).compile();

    expect(module.get(SecretsService)).toBeInstanceOf(SecretsService);
    expect(module.get(FleetSecretsController)).toBeInstanceOf(FleetSecretsController);
    expect(module.get(ProjectSecretsController)).toBeInstanceOf(ProjectSecretsController);
    expect(module.get(FleetSecretStoresController)).toBeInstanceOf(FleetSecretStoresController);
  });

  it('exports only the service', () => {
    expect(Reflect.getMetadata('exports', SecretsModule)).toEqual([SecretsService]);
  });
});
