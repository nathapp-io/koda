import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { PrismaSecretRepository } from './prisma-secret.repository';
import { SecretValueCleaner } from './secret-value-cleaner';
import { SECRET_REPOSITORY } from './secret.domain';
import { ConfiguredSecretStoreRegistry, SECRET_STORE_REGISTRY } from './store/secret-store-registry';

/**
 * The stores, the metadata repository and the value clean-up, with no controller: a module that only
 * deletes rows holding secrets (fleet repos) imports this without the management surface.
 */
@Module({
  imports: [PrismaModule],
  providers: [
    // useClass, not an alias of a second provider, so the lifecycle hooks (token renewal) run once.
    { provide: SECRET_STORE_REGISTRY, useClass: ConfiguredSecretStoreRegistry },
    PrismaSecretRepository,
    { provide: SECRET_REPOSITORY, useExisting: PrismaSecretRepository },
    SecretValueCleaner,
  ],
  exports: [SECRET_STORE_REGISTRY, SECRET_REPOSITORY, SecretValueCleaner],
})
export class SecretsCoreModule {}
