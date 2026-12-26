import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { IdentityProofModule } from '../../auth/identity-proof/identity-proof.module';
import { OutboxCoreModule } from '../../outbox/outbox-core.module';
import { ProjectAccessModule } from '../../projects/project-access.module';
import { FleetActivityModule } from '../activity/fleet-activity.module';
import { GitBrokerModule } from '../git-broker/git-broker.module';
import { FleetReposModule } from '../repos/fleet-repos.module';
import { PrismaSecretRepository } from '../secrets/prisma-secret.repository';
import { SECRET_REPOSITORY } from '../secrets/secret.domain';
import { SecretsCoreModule } from '../secrets/secrets-core.module';
import { CiForgeChangeReader } from './ci-forge-change.reader';
import { CiSyncCoreModule } from './ci-sync-core.module';
import { CiSyncWindow } from './ci-sync-window';
import { CiSyncSubscriber } from './ci-sync.subscriber';
import { CiSyncSweeper } from './ci-sync.sweeper';
import { CI_TARGET_REPOSITORY } from './ci-target.domain';
import { CiTargetReconciler } from './ci-target.reconciler';
import { CiTargetsService } from './ci-targets.service';
import { CiTokensService } from './ci-tokens.service';
import { FleetCiTargetsController } from './fleet-ci-targets.controller';
import { GitHubCiSecretsClient } from './github-ci-secrets.client';
import { GitLabCiVariablesClient } from './gitlab-ci-variables.client';
import { GitLabSyncTokenService } from './gitlab-sync-token.service';
import { PrismaCiTargetRepository } from './prisma-ci-target.repository';
import { ProjectCiTargetsController } from './project-ci-targets.controller';
import { ProjectCiTokenController } from './project-ci-token.controller';

/**
 * The forge side of CI sync: the clients that write the copies, the token GitLab needs for it, what
 * keeps the copies up to date (the reconciler, its outbox handler and the sweep), and the routes that manage
 * targets and sync tokens. The repositories are
 * private to each module that uses them, so they are provided here too; they hold no state.
 */
@Module({
  imports: [
    PrismaModule, OutboxCoreModule, GitBrokerModule, CiSyncCoreModule, FleetReposModule, SecretsCoreModule,
    FleetActivityModule, IdentityProofModule, ProjectAccessModule,
  ],
  controllers: [ProjectCiTargetsController, FleetCiTargetsController, ProjectCiTokenController],
  providers: [
    PrismaCiTargetRepository,
    { provide: CI_TARGET_REPOSITORY, useExisting: PrismaCiTargetRepository },
    GitHubCiSecretsClient,
    GitLabCiVariablesClient,
    GitLabSyncTokenService,
    PrismaSecretRepository,
    { provide: SECRET_REPOSITORY, useExisting: PrismaSecretRepository },
    CiTargetReconciler,
    CiSyncSubscriber,
    CiSyncSweeper,
    CiForgeChangeReader,
    CiSyncWindow,
    CiTargetsService,
    CiTokensService,
  ],
})
export class CiSyncModule {}
