import { Test, type TestingModule } from '@nestjs/testing';
import { GlobalStubsModule } from '../../common/test-helpers/global-stubs.module';
import { FleetModule } from '../fleet.module';
import { GitHubAppClient } from '../git-broker/github-app-client';
import { GithubReleasesClient } from './github-releases.client';
import { PrismaReleaseWatchRepository } from './prisma-release-watch.repository';
import { RELEASE_WATCH_REPOSITORY } from './release-watch.domain';
import { ReleaseWatchCoreModule } from './release-watch-core.module';
import { ReleaseWatchModule } from './release-watch.module';
import { ReleaseWatchPoller } from './release-watch.poller';

describe('release watch modules', () => {
  let module: TestingModule | undefined;
  afterEach(async () => { await module?.close(); module = undefined; });

  it('core compiles without a forge client and keeps its repository private', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, ReleaseWatchCoreModule] }).compile();
    expect(module.get(RELEASE_WATCH_REPOSITORY)).toBeInstanceOf(PrismaReleaseWatchRepository);
    expect(() => module?.get(GitHubAppClient)).toThrow();
    expect(Reflect.getMetadata('exports', ReleaseWatchCoreModule) ?? []).not.toContain(RELEASE_WATCH_REPOSITORY);
  });

  it('FleetModule imports the working poller module with private store and forge clients', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, ReleaseWatchModule] }).compile();
    expect(module.get(ReleaseWatchPoller)).toBeInstanceOf(ReleaseWatchPoller);
    expect(module.get(GithubReleasesClient)).toBeInstanceOf(GithubReleasesClient);
    expect(module.get(RELEASE_WATCH_REPOSITORY)).toBeInstanceOf(PrismaReleaseWatchRepository);
    expect(Reflect.getMetadata('exports', ReleaseWatchModule) ?? []).not.toContain(RELEASE_WATCH_REPOSITORY);
    expect(Reflect.getMetadata('imports', FleetModule)).toContain(ReleaseWatchModule);
  });
});
