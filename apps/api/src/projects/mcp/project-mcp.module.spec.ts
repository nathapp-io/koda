import { Test, type TestingModule } from '@nestjs/testing';
import { GlobalStubsModule } from '../../common/test-helpers/global-stubs.module';
import { ProjectMcpModule } from './project-mcp.module';
import { PrismaProjectMcpRepository } from './prisma-project-mcp.repository';
import { PROJECT_MCP_OAUTH_REPOSITORY, PROJECT_MCP_REPOSITORY } from './project-mcp.domain';
import { ProjectMcpService } from './project-mcp.service';
import { ProjectMcpOAuthTokens } from './oauth/project-mcp-oauth-tokens';
import { PrismaProjectMcpOAuthRepository } from './oauth/prisma-project-mcp-oauth.repository';

/**
 * thread-mcp US-003: the project MCP module must compile on a database-free unit run and must not hand
 * its repositories to other modules — repositories stay module-private, the service is the public face
 * (`.nax/rules/api-data.md`). `GlobalStubsModule` stands in for the global PrismaModule, the
 * transaction manager, the audit recorder and the config namespaces, and the provider-credential vault
 * (thread-mcp US-002) resolves from the same stubs, which is why those mocks are provided globally
 * rather than per test module.
 */
describe('ProjectMcpModule', () => {
  let module: TestingModule | undefined;

  afterEach(async () => {
    await module?.close();
    module = undefined;
  });

  const compile = async (): Promise<TestingModule> =>
    Test.createTestingModule({ imports: [GlobalStubsModule, ProjectMcpModule] }).compile();

  it('resolves ProjectMcpService with a mocked PrismaService and TRANSACTION_MANAGER', async () => {
    module = await compile();

    expect(module.get(ProjectMcpService)).toBeInstanceOf(ProjectMcpService);
    expect(module.get<IProjectMcpRepositoryShape>(PROJECT_MCP_REPOSITORY))
      .toBeInstanceOf(PrismaProjectMcpRepository);
  });

  /** thread-mcp US-002: the OAuth repository is wired the same way, behind its own module-private token. */
  it('resolves the OAuth repository behind PROJECT_MCP_OAUTH_REPOSITORY', async () => {
    module = await compile();

    expect(module.get<IProjectMcpRepositoryShape>(PROJECT_MCP_OAUTH_REPOSITORY))
      .toBeInstanceOf(PrismaProjectMcpOAuthRepository);
  });

  it('keeps the repository token inside the module', async () => {
    module = await compile();

    expect(() => module?.get(PROJECT_MCP_REPOSITORY, { strict: true })).toThrow();
    expect(module.select(ProjectMcpModule).get(PROJECT_MCP_REPOSITORY, { strict: true })).toBe(
      module.select(ProjectMcpModule).get(PrismaProjectMcpRepository, { strict: true }),
    );
  });

  it('keeps the OAuth repository token inside the module', async () => {
    module = await compile();

    expect(() => module?.get(PROJECT_MCP_OAUTH_REPOSITORY, { strict: true })).toThrow();
    expect(module.select(ProjectMcpModule).get(PROJECT_MCP_OAUTH_REPOSITORY, { strict: true })).toBe(
      module.select(ProjectMcpModule).get(PrismaProjectMcpOAuthRepository, { strict: true }),
    );
  });

  it('exports the service and never the repository', async () => {
    module = await compile();

    const exported = (Reflect.getMetadata('exports', ProjectMcpModule) ?? []) as unknown[];
    expect(exported).toEqual([ProjectMcpService, ProjectMcpOAuthTokens]);
    expect(module.get(ProjectMcpOAuthTokens)).toBeInstanceOf(ProjectMcpOAuthTokens);
    expect(exported).not.toContain(PROJECT_MCP_REPOSITORY);
    expect(exported).not.toContain(PrismaProjectMcpRepository);
    expect(exported).not.toContain(PROJECT_MCP_OAUTH_REPOSITORY);
    expect(exported).not.toContain(PrismaProjectMcpOAuthRepository);
  });
});

/** The repository resolves behind the token; the shape is only here to type `get`. */
type IProjectMcpRepositoryShape = object;
