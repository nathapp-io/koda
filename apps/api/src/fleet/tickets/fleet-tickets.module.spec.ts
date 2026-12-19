import { Test, TestingModule } from '@nestjs/testing';
import { GlobalStubsModule } from '../../common/test-helpers/global-stubs.module';
import { KnowledgeModule } from '../knowledge/knowledge.module';
import { FleetTicketsModule } from './fleet-tickets.module';

/**
 * `FleetTicketsModule` stays below `FleetJobsModule` and free of the thread store: worktree-cleanup US-002 moved the
 * PR-state refresher (which also reads thread worktree PRs) to `FleetPrStateModule`, so no module cycle was added.
 * The merge hook's refresher resolves there; this module must still compile on its own and must not import
 * `KnowledgeModule` (knowledge depends on fleet, never the reverse).
 */
describe('FleetTicketsModule (module wiring)', () => {
  let module: TestingModule;

  beforeAll(async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, FleetTicketsModule] }).compile();
  });

  afterAll(async () => {
    if (module) await module.close();
  });

  it('compiles without the thread store or the knowledge module', () => {
    expect(module.get(FleetTicketsModule)).toBeInstanceOf(FleetTicketsModule);
  });

  it('does not import KnowledgeModule', () => {
    expect(Reflect.getMetadata('imports', FleetTicketsModule) as unknown[]).not.toContain(KnowledgeModule);
  });
});
