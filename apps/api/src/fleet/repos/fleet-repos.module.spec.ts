import { Test, type TestingModule } from '@nestjs/testing';
import { GlobalStubsModule } from '../../common/test-helpers/global-stubs.module';
import { FleetReposModule } from './fleet-repos.module';
import { FleetReviewSettingsController } from './fleet-review-settings.controller';
import { FleetReviewSettingsService } from './fleet-review-settings.service';
import { PrismaFleetReviewSettingRepository } from './prisma-fleet-review-setting.repository';
import { FLEET_REVIEW_SETTING_REPOSITORY } from './domain/fleet-review-setting.domain';

/**
 * The instance review timing lives in the repos module and is exported from it, so `FleetReviewsModule`
 * (which imports this module) reads the same value without importing this module's repository or
 * closing a cycle. A missing provider or a missing export must fail here, database-free, rather than
 * when the app boots.
 */
describe('FleetReposModule', () => {
  let moduleRef: TestingModule;
  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [GlobalStubsModule, FleetReposModule] }).compile();
  });
  afterAll(async () => { await moduleRef?.close(); });

  it('resolves and exports the review-settings service the review pass reads', () => {
    expect(moduleRef.get(FleetReviewSettingsService)).toBeInstanceOf(FleetReviewSettingsService);
  });

  it('registers the settings routes and keeps the setting repository module-private', () => {
    expect(moduleRef.get(FleetReviewSettingsController)).toBeInstanceOf(FleetReviewSettingsController);
    expect(moduleRef.get(FLEET_REVIEW_SETTING_REPOSITORY)).toBeInstanceOf(PrismaFleetReviewSettingRepository);

    const exported = Reflect.getMetadata('exports', FleetReposModule) as unknown[];
    expect(exported).toContain(FleetReviewSettingsService);
    // A repository is module-internal: only the service is a consumer contract.
    expect(exported).not.toContain(FLEET_REVIEW_SETTING_REPOSITORY);
    expect(exported).not.toContain(PrismaFleetReviewSettingRepository);
  });
});
