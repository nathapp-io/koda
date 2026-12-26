import { Test, type TestingModule } from '@nestjs/testing';
import { GlobalStubsModule } from '../../common/test-helpers/global-stubs.module';
import { FanOutPublisher } from '../../outbox/fan-out-publisher';
import { CiSyncModule } from './ci-sync.module';
import { CiSyncSubscriber } from './ci-sync.subscriber';
import { CiSyncSweeper } from './ci-sync.sweeper';
import { CiTargetReconciler } from './ci-target.reconciler';
import { FleetCiTargetsController } from './fleet-ci-targets.controller';
import { GitHubCiSecretsClient } from './github-ci-secrets.client';
import { GitLabCiVariablesClient } from './gitlab-ci-variables.client';
import { GitLabSyncTokenService } from './gitlab-sync-token.service';
import { ProjectCiTargetsController } from './project-ci-targets.controller';
import { ProjectCiTokenController } from './project-ci-token.controller';

describe('CiSyncModule', () => {
  let module: TestingModule | undefined;

  afterEach(async () => {
    await module?.close();
    module = undefined;
  });

  it('compiles without a database and provides the forge clients and the sync token service', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, CiSyncModule] }).compile();

    expect(module.get(GitHubCiSecretsClient)).toBeInstanceOf(GitHubCiSecretsClient);
    expect(module.get(GitLabCiVariablesClient)).toBeInstanceOf(GitLabCiVariablesClient);
    expect(module.get(GitLabSyncTokenService)).toBeInstanceOf(GitLabSyncTokenService);
  });

  it('serves the target and sync token routes', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, CiSyncModule] }).compile();

    for (const controller of [ProjectCiTargetsController, FleetCiTargetsController, ProjectCiTokenController]) {
      expect(module.get(controller)).toBeInstanceOf(controller);
    }
  });

  it('registers the handler of secret_ci_sync and provides the reconciler and the sweep', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, CiSyncModule] }).compile();
    await module.init();

    expect(module.get(CiTargetReconciler)).toBeInstanceOf(CiTargetReconciler);
    expect(module.get(CiSyncSubscriber)).toBeInstanceOf(CiSyncSubscriber);
    expect(module.get(CiSyncSweeper)).toBeInstanceOf(CiSyncSweeper);
    expect(module.get(FanOutPublisher, { strict: false }).getHandlers('secret_ci_sync')).toHaveLength(1);
  });
});
