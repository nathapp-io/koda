import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { JobVariableReader } from './job-variable.reader';
import { PrismaSecretRepository } from './prisma-secret.repository';
import { SecretIssueRecorder } from './secret-issue.recorder';
import { PrismaSecretIssueRepository } from './secret-issue.repository';
import { SecretValueCleaner } from './secret-value-cleaner';
import { SECRET_REPOSITORY } from './secret.domain';
import { StoredValueWriter } from './stored-value.writer';
import { ConfiguredSecretStoreRegistry, SECRET_STORE_REGISTRY } from './store/secret-store-registry';

/**
 * The stores, the metadata repository, the value write and clean-up, the job-variable reader and the hand-out record, with no controller:
 * a module that only deletes rows holding secrets (fleet repos), or only hands their values to jobs,
 * imports this without the management surface.
 */
@Module({
  imports: [PrismaModule],
  providers: [
    // useClass, not an alias of a second provider, so the lifecycle hooks (token renewal) run once.
    { provide: SECRET_STORE_REGISTRY, useClass: ConfiguredSecretStoreRegistry },
    PrismaSecretRepository,
    { provide: SECRET_REPOSITORY, useExisting: PrismaSecretRepository },
    SecretValueCleaner,
    JobVariableReader,
    PrismaSecretIssueRepository,
    SecretIssueRecorder,
    StoredValueWriter,
  ],
  exports: [SECRET_STORE_REGISTRY, SecretValueCleaner, JobVariableReader, SecretIssueRecorder, StoredValueWriter],
})
export class SecretsCoreModule {}
