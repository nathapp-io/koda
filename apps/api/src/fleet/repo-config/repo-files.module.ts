import { Module } from '@nestjs/common';
import { FLEET_CFG, IFleetConfig } from '../../config/fleet.config';
import { FleetJobsModule } from '../jobs/fleet-jobs.module';
import { GitBrokerModule } from '../git-broker/git-broker.module';
import { FakeFleetRepoFilesReader } from './fake-fleet-repo-files.reader';
import { FLEET_REPO_FILES_READER, FleetRepoFilesReader } from './fleet-repo-files.reader';
import { FleetRepoFilesRouter } from './fleet-repo-files.router';
import { GithubFleetRepoFilesReader } from './github-fleet-repo-files.reader';
import { GitlabFleetRepoFilesReader } from './gitlab-fleet-repo-files.reader';
import { DispatchPreCheckService } from './dispatch-pre-check.service';

/** The shared forge/file readers used by repo configuration and assistant dispatch pre-checks. */
@Module({
  imports: [GitBrokerModule, FleetJobsModule],
  providers: [
    GithubFleetRepoFilesReader,
    GitlabFleetRepoFilesReader,
    FleetRepoFilesRouter,
    FakeFleetRepoFilesReader,
    {
      provide: FLEET_REPO_FILES_READER,
      inject: [FLEET_CFG, FleetRepoFilesRouter, FakeFleetRepoFilesReader],
      useFactory: selectRepoFilesReader,
    },
    DispatchPreCheckService,
  ],
  exports: [FLEET_REPO_FILES_READER, FakeFleetRepoFilesReader, DispatchPreCheckService],
})
export class RepoFilesModule {}

/** The E2E fake is only enabled when both flags are on; production always gets the forge router. */
export function selectRepoFilesReader(
  cfg: Pick<IFleetConfig, 'testHooksEnabled' | 'testFakeNaxFiles'>,
  router: FleetRepoFilesReader,
  fake: FleetRepoFilesReader,
): FleetRepoFilesReader {
  return cfg.testHooksEnabled && cfg.testFakeNaxFiles ? fake : router;
}
