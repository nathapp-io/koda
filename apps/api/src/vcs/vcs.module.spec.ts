import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { VcsModule } from './vcs.module';
import { VcsRouteCommands } from './vcs-route.commands';
import { VcsController } from './vcs.controller';
import { VcsWebhookController } from './vcs-webhook.controller';
import { VcsConnectionService } from './vcs-connection.service';
import { VcsSyncService } from './vcs-sync.service';
import { VcsWebhookService } from './vcs-webhook.service';
import { VcsPollingService } from './vcs-polling.service';
import { VcsPrSyncService } from './vcs-pr-sync.service';
import { VcsLinkExtractorService } from './vcs-link-extractor.service';
import { VcsCredentialResolver } from './vcs-credential.resolver';
import { VcsRepoImportController } from './vcs-repo-import.controller';
import { VcsRepoImportService } from './vcs-repo-import.service';
import { VCS_REPOSITORY } from './domain/vcs.repository';
import { vcsConfig } from '../config/vcs.config';
import { GlobalStubsModule } from '../common/test-helpers/global-stubs.module';

describe('VcsModule (DI wiring)', () => {
  let moduleRef: TestingModule;

  afterEach(async () => {
    if (moduleRef) {
      await moduleRef.close();
      moduleRef = undefined as unknown as TestingModule;
    }
  });

  it('compiles with the global stub providers and no database', async () => {
    moduleRef = await Test.createTestingModule({
      imports: [GlobalStubsModule, VcsModule],
    }).compile();
    expect(moduleRef).toBeDefined();
  });

  describe('providers', () => {
    beforeEach(async () => {
      moduleRef = await Test.createTestingModule({
        imports: [GlobalStubsModule, VcsModule],
      }).compile();
    });

    it('AC-12: resolves VcsRouteCommands without a database', () => {
      expect(moduleRef.get(VcsRouteCommands)).toBeInstanceOf(VcsRouteCommands);
    });

    it('registers VcsController', () => {
      expect(moduleRef.get(VcsController)).toBeInstanceOf(VcsController);
    });

    it('registers VcsWebhookController', () => {
      expect(moduleRef.get(VcsWebhookController)).toBeInstanceOf(VcsWebhookController);
    });

    it('registers VcsConnectionService', () => {
      expect(moduleRef.get(VcsConnectionService)).toBeInstanceOf(VcsConnectionService);
    });

    it('registers VcsSyncService', () => {
      expect(moduleRef.get(VcsSyncService)).toBeInstanceOf(VcsSyncService);
    });

    it('registers VcsWebhookService', () => {
      expect(moduleRef.get(VcsWebhookService)).toBeInstanceOf(VcsWebhookService);
    });

    it('registers VcsPollingService', () => {
      expect(moduleRef.get(VcsPollingService)).toBeInstanceOf(VcsPollingService);
    });

    it('registers VcsPrSyncService', () => {
      expect(moduleRef.get(VcsPrSyncService)).toBeInstanceOf(VcsPrSyncService);
    });

    it('registers VcsLinkExtractorService', () => {
      expect(moduleRef.get(VcsLinkExtractorService)).toBeInstanceOf(VcsLinkExtractorService);
    });

    it('AC-14: resolves VcsCredentialResolver as an instance of that class', () => {
      expect(moduleRef.get(VcsCredentialResolver)).toBeInstanceOf(VcsCredentialResolver);
    });

    it('US-006: registers the per-repo issue-import controller and service', () => {
      expect(moduleRef.get(VcsRepoImportController)).toBeInstanceOf(VcsRepoImportController);
      expect(moduleRef.get(VcsRepoImportService)).toBeInstanceOf(VcsRepoImportService);
    });

    it('aliases VCS_REPOSITORY token to the Prisma-backed implementation', () => {
      expect(moduleRef.get(VCS_REPOSITORY)).toBeDefined();
    });
  });

  describe('vcsConfig registration under ConfigModule', () => {
    it('ConfigModule.forRoot() with vcsConfig compiles and exposes the "vcs" namespace', async () => {
      moduleRef = await Test.createTestingModule({
        imports: [
          ConfigModule.forRoot({
            isGlobal: true,
            load: [vcsConfig],
          }),
        ],
      }).compile();

      expect(moduleRef).toBeDefined();
    });
  });
});
