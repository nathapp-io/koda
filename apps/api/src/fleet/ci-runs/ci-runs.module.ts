import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { GitBrokerModule } from '../git-broker/git-broker.module';
import { CI_RUN_REPOSITORY } from './ci-run.domain';
import { CiRerunService } from './ci-rerun.service';
import { CiRunPoller } from './ci-run.poller';
import { GithubCiRunsClient } from './github-ci-runs.client';
import { PrismaCiRunRepository } from './prisma-ci-run.repository';

/**
 * The CI rerun operator's forge side: the GitHub Actions client, the watch that reads the watched
 * repositories, and the rerun of a timed-out run. The repository token is private to each module that uses
 * it — `CiRunsCoreModule` exports services only — so the repository is provided again here, as
 * `CiSyncModule` does.
 */
@Module({
  imports: [PrismaModule, GitBrokerModule],
  providers: [
    PrismaCiRunRepository,
    { provide: CI_RUN_REPOSITORY, useExisting: PrismaCiRunRepository },
    GithubCiRunsClient,
    CiRunPoller,
    CiRerunService,
  ],
  exports: [CiRerunService],
})
export class CiRunsModule {}
