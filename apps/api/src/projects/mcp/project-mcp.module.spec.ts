import { Test, type TestingModule } from '@nestjs/testing';
import { GlobalStubsModule } from '../../common/test-helpers/global-stubs.module';
import { ProjectMcpModule } from './project-mcp.module';
import { PrismaProjectMcpRepository } from './prisma-project-mcp.repository';
import { PROJECT_MCP_REPOSITORY } from './project-mcp.domain';
import { ProjectMcpService } from './project-mcp.service';

/**
 * thread-mcp US-003: the project MCP module must compile on a database-free unit run and must not hand
 * its repository to other modules — repositories stay module-private, the service is the public face
 * (`.nax/rules/api-data.md`). `GlobalStubsModule` stands in for the global PrismaModule, the
 * transaction manager, the audit recorder and the config namespaces, which is why those mocks are
 * provided globally rather than per test module.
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

  it('keeps the repository token inside the module', async () => {
    module = await compile();

    expect(() => module?.get(PROJECT_MCP_REPOSITORY, { strict: true })).toThrow();
    expect(module.select(ProjectMcpModule).get(PROJECT_MCP_REPOSITORY, { strict: true })).toBe(
      module.select(ProjectMcpModule).get(PrismaProjectMcpRepository, { strict: true }),
    );
  });

  it('exports the service and never the repository', async () => {
    module = await compile();

    const exported = (Reflect.getMetadata('exports', ProjectMcpModule) ?? []) as unknown[];
    expect(exported).toEqual([ProjectMcpService]);
    expect(exported).not.toContain(PROJECT_MCP_REPOSITORY);
    expect(exported).not.toContain(PrismaProjectMcpRepository);
  });
});

/** The repository resolves behind the token; the shape is only here to type `get`. */
type IProjectMcpRepositoryShape = object;
