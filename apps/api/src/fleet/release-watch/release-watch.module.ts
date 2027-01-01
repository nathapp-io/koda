import { Module } from '@nestjs/common';
import { PrismaModule } from '@nathapp/nestjs-prisma';
import { OutboundGuardModule } from '../../webhook/outbound/outbound-guard.module';
import { GitBrokerModule } from '../git-broker/git-broker.module';
import { EnvironmentVersionClient } from './environment-version.client';
import { GithubReleasesClient } from './github-releases.client';
import { PrismaReleaseWatchRepository } from './prisma-release-watch.repository';
import { RELEASE_WATCH_REPOSITORY } from './release-watch.domain';
import { ReleaseWatchPoller } from './release-watch.poller';

/** Forge reads and the timer. Like CiRunsModule, the store is provided locally, never exported. */
@Module({
  imports: [PrismaModule, GitBrokerModule, OutboundGuardModule],
  providers: [
    PrismaReleaseWatchRepository,
    { provide: RELEASE_WATCH_REPOSITORY, useExisting: PrismaReleaseWatchRepository },
    GithubReleasesClient,
    EnvironmentVersionClient,
    ReleaseWatchPoller,
  ],
})
export class ReleaseWatchModule {}
