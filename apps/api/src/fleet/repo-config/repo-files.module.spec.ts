import { Test, TestingModule } from '@nestjs/testing';
import { GlobalStubsModule } from '../../common/test-helpers/global-stubs.module';
import { FakeFleetRepoFilesReader } from './fake-fleet-repo-files.reader';
import { FLEET_REPO_FILES_READER } from './fleet-repo-files.reader';
import { DispatchPreCheckService } from './dispatch-pre-check.service';
import { FleetConfigTestHooksController } from './fleet-config-test-hooks.controller';
import { ConfigJobsService } from './config-jobs.service';
import { RepoConfigModule, selectRepoFilesReader } from './repo-config.module';
import { RepoFilesModule } from './repo-files.module';
import { FleetRepoFilesRouter } from './fleet-repo-files.router';

describe('RepoFilesModule', () => {
  let module: TestingModule;

  afterEach(async () => {
    await module?.close();
  });

  it('AC-9 compiles with its public providers resolvable', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, RepoFilesModule] }).compile();
    expect(module.get(DispatchPreCheckService)).toBeInstanceOf(DispatchPreCheckService);
    expect(module.get(FLEET_REPO_FILES_READER)).toBeDefined();
    expect(module.get(FakeFleetRepoFilesReader)).toBeInstanceOf(FakeFleetRepoFilesReader);
  });

  it('AC-10 compiles RepoConfigModule with its controller and jobs service resolvable', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, RepoConfigModule] }).compile();
    expect(module.get(FleetConfigTestHooksController)).toBeDefined();
    expect(module.get(ConfigJobsService)).toBeDefined();
  });

  it('AC-11 uses the fake only when both test safety flags are enabled', () => {
    const router = {} as FleetRepoFilesRouter;
    const fake = new FakeFleetRepoFilesReader();
    expect(selectRepoFilesReader({ testHooksEnabled: true, testFakeNaxFiles: true }, router, fake)).toBe(fake);
    expect(selectRepoFilesReader({ testHooksEnabled: true, testFakeNaxFiles: false }, router, fake)).toBe(router);
    expect(selectRepoFilesReader({ testHooksEnabled: false, testFakeNaxFiles: true }, router, fake)).toBe(router);
    expect(selectRepoFilesReader({ testHooksEnabled: false, testFakeNaxFiles: false }, router, fake)).toBe(router);
  });
});
