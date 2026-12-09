import { Test, type TestingModule } from '@nestjs/testing';
import { GlobalStubsModule } from '../../common/test-helpers/global-stubs.module';
import { ProjectMcpModule } from '../../projects/mcp/project-mcp.module';
import { ProjectMcpOAuthTokens } from '../../projects/mcp/oauth/project-mcp-oauth-tokens';
import { SyncModule } from './sync.module';
import { SyncService } from './sync.service';

describe('SyncModule OAuth wiring', () => {
  let module: TestingModule | undefined;
  afterEach(async () => { await module?.close(); module = undefined; });

  it('imports the public project MCP module and resolves SyncService without a database', async () => {
    module = await Test.createTestingModule({ imports: [GlobalStubsModule, SyncModule] }).compile();
    expect(Reflect.getMetadata('imports', SyncModule)).toContain(ProjectMcpModule);
    expect(module.select(SyncModule).get(SyncService, { strict: true })).toBeInstanceOf(SyncService);
    expect(module.get(ProjectMcpOAuthTokens)).toBeInstanceOf(ProjectMcpOAuthTokens);
  });
});
