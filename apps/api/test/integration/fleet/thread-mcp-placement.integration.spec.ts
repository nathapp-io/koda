import { canRunDbTests } from '../../helpers/test-environment';
import { PrismaClient } from '../../../src/generated/prisma/client';
import { PrismaFleetJobRepository } from '../../../src/fleet/jobs/prisma-fleet-job.repository';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data } from '../../helpers/http-app';
import { enrollRunner, FLEET_CAPS, FleetHttpWorld, seedFleetHttpWorld, syncBody } from '../../helpers/fleet-fixtures';
import { grantRole } from '../../../src/permissions/test-helpers/permission-fixtures';
import type { AssignPayload, RunnerCapabilities, SyncResponse } from '../../../src/fleet/common/protocol';
import { fixtureDb } from '../../helpers/action-context';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 20_000 });

const threadCaps = (over: Partial<RunnerCapabilities> = {}): RunnerCapabilities => ({
  ...FLEET_CAPS, threadBackends: { native: ['m1'], acp: ['claude'] }, threadWrite: true, ...over,
});
const ASSIGNMENT_SECRET = 'credential-value-must-never-be-assigned';

describeIntegration('thread MCP placement (US-007)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let seq = 0;
  const saved: Record<string, string | undefined> = {};
  const asDev = () => ({ Authorization: `Bearer ${world.tokens.dev}` });
  const next = (prefix: string) => `${prefix}-${++seq}`;
  const sync = async (apiKey: string, capabilities: RunnerCapabilities) => data<SyncResponse>(
    await request(server).post('/api/fleet/runner/sync').set({ Authorization: `Bearer ${apiKey}` })
      .send(syncBody({ protocolVersion: 4, bootId: 'boot-1', freeSlots: 0, capabilities })).expect(200),
  );
  const projectWithRepo = async () => {
    const slug = next('mcp-project');
    const project = await prisma.project.create({ data: { name: slug, slug, key: `M${seq}` } });
    await grantRole(prisma, { type: 'USER', id: world.ids.dev }, 'developer', project.id);
    const repo = await prisma.fleetRepo.create({ data: {
      projectId: project.id, provider: 'github', owner: 'acme', name: next('repo'), defaultBranch: 'trunk', createdById: world.ids.root,
    } });
    return { project, repo };
  };
  const createThread = async (slug: string) => data<{ id: string }>(await request(server)
    .post(`/api/projects/${slug}/threads`).set(asDev())
    .send({ kind: 'PROJECT', title: 'MCP placement', backend: { kind: 'native', model: 'm1' } }).expect(201)).id;
  /** A REPO thread on the project's repo: the only kind that reads the repository's own MCP configuration. */
  const createRepoThread = async (slug: string, repo: { id: string; defaultBranch: string }) => data<{ id: string }>(await request(server)
    .post(`/api/projects/${slug}/threads`).set(asDev())
    .send({ kind: 'REPO', repoId: repo.id, feature: next('mcp-repo'), baseRef: repo.defaultBranch, title: 'MCP placement', backend: { kind: 'native', model: 'm1' } })
    .expect(201)).id;
  const send = (slug: string, threadId: string) => request(server)
    .post(`/api/projects/${slug}/threads/${threadId}/messages`).set(asDev())
    .send({ text: 'Use project MCP', clientMessageId: next('message') }).expect(201);
  const jobFor = (threadId: string) => prisma.fleetJob.findFirstOrThrow({ where: { threadId, command: 'THREAD' }, orderBy: { queuedAt: 'desc' } });
  const payloadFor = (response: SyncResponse, jobId: string) => {
    const command = response.commands.find((entry) => entry.type === 'ASSIGN' && entry.jobId === jobId);
    expect(command).toBeDefined();
    return command?.payload as AssignPayload;
  };

  beforeAll(async () => {
    for (const key of ['FLEET_THREADS_ENABLED', 'FLEET_SYNC_WAIT_MS']) saved[key] = process.env[key];
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    process.env['FLEET_SYNC_WAIT_MS'] = '0';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
  }, 30_000);

  afterAll(async () => {
    try { await app?.close(); }
    finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('AC-8/AC-9: repository returns enabled project server mappings and instance private hosts', async () => {
    const { project } = await projectWithRepo();
    const serverId = next('docs');
    const enabled = await prisma.projectMcpServer.create({ data: {
      projectId: project.id, serverId, url: 'https://docs.example/mcp', headers: { 'X-Org': 'koda' },
      tokenHeader: 'Authorization', tokenScheme: 'bearer', allowedTools: ['search'], timeoutMs: 45_000,
      instructions: 'docs', approvedTools: { search: '0123456789abcdef' }, readOnlyTools: ['search'], pendingTools: [],
    } });
    await prisma.projectMcpServer.create({ data: { projectId: project.id, serverId: next('disabled'), url: 'https://disabled.example/mcp', enabled: false } });
    await prisma.instanceSecuritySetting.upsert({
      where: { id: 'default' },
      create: { id: 'default', mcpPrivateHosts: ['mcp.lan', '10.0.0.8:8080'] },
      update: { mcpPrivateHosts: ['mcp.lan', '10.0.0.8:8080'] },
    });

    const repository = new PrismaFleetJobRepository({ client: prisma } as never);
    const result = await repository.findProjectMcp(project.id);

    expect(result).toEqual({
      servers: [{
        id: enabled.serverId, url: enabled.url, headers: { 'X-Org': 'koda' }, tokenHeader: 'Authorization', tokenScheme: 'bearer',
        allowedTools: ['search'], timeoutMs: 45_000, instructions: 'docs', approvedTools: { search: '0123456789abcdef' }, readOnlyTools: ['search'],
      }],
      privateHosts: ['mcp.lan', '10.0.0.8:8080'],
    });
  });

  it('AC-1/AC-2/AC-3: projects OAuth auth without a token header and leaves static auth absent', async () => {
    const { project } = await projectWithRepo();
    const oauthId = next('oauth-docs');
    const staticId = next('static-docs');
    await prisma.projectMcpServer.create({ data: {
      projectId: project.id, serverId: oauthId, url: 'https://oauth.example/mcp', authKind: 'oauth', tokenHeader: null,
    } });
    await prisma.projectMcpServer.create({ data: {
      projectId: project.id, serverId: staticId, url: 'https://static.example/mcp', authKind: 'static', tokenHeader: 'Authorization',
    } });

    const repository = new PrismaFleetJobRepository({ client: prisma } as never);
    const result = await repository.findProjectMcp(project.id);
    const oauth = result.servers.find((server) => server.id === oauthId);
    const staticServer = result.servers.find((server) => server.id === staticId);

    expect(oauth).toMatchObject({ auth: 'oauth', tokenHeader: null });
    expect(staticServer).toBeDefined();
    expect(staticServer).not.toHaveProperty('auth');
  });

  /**
   * thread-mcp US-002: which transport a project server speaks, as the assign projection carries it. Only `sse` is
   * projected — an `http` server's entry keeps the shape an older runner already understands, and the field is absent
   * rather than `'http'`, because absent means streamable HTTP to every reader.
   */
  it("US-002 AC-9: findProjectMcp answers an enabled sse server's entry with transport sse", async () => {
    const { project } = await projectWithRepo();
    const serverId = next('sse-docs');
    await prisma.projectMcpServer.create({ data: {
      projectId: project.id, serverId, url: 'https://sse.example.com/mcp', transport: 'sse',
    } });

    const repository = new PrismaFleetJobRepository({ client: prisma } as never);
    const result = await repository.findProjectMcp(project.id);

    expect(result.servers).toHaveLength(1);
    expect(result.servers[0]).toMatchObject({ id: serverId, transport: 'sse' });
  });

  it('US-002 AC-10: findProjectMcp answers an enabled http server an entry with no transport property', async () => {
    const { project } = await projectWithRepo();
    const serverId = next('http-docs');
    await prisma.projectMcpServer.create({ data: {
      projectId: project.id, serverId, url: 'https://docs.example/mcp', transport: 'http',
    } });

    const repository = new PrismaFleetJobRepository({ client: prisma } as never);
    const result = await repository.findProjectMcp(project.id);

    expect(result.servers).toHaveLength(1);
    expect(result.servers[0]).not.toHaveProperty('transport');
  });

  it('AC-10/AC-13: assigns enabled project MCP settings but never a credential value', async () => {
    const { project } = await projectWithRepo();
    const threadId = await createThread(project.slug);
    const serverId = next('docs');
    await prisma.projectMcpServer.create({ data: {
      projectId: project.id, serverId, url: 'https://docs.example/mcp', tokenHeader: 'Authorization', enabled: true,
    } });
    await prisma.providerCredential.create({ data: {
      scope: 'PROJECT', scopeKey: `project:${project.id}`, projectId: project.id, repoId: null,
      providerId: `mcp-${serverId}`, name: 'MCP key', encryptedKey: ASSIGNMENT_SECRET, last4: 'cret',
      fingerprint: '0123456789ab', createdById: world.ids.root, updatedById: world.ids.root,
    } });
    // Credential storage is outside the assignment projection; this sentinel must not cross into the command.
    const runner = await enrollRunner(server, world.tokens.root, next('mcp-runner'), { capabilities: threadCaps({ threadMcp: true, projectThreads: true }) });
    await send(project.slug, threadId);
    const job = await jobFor(threadId);
    const assigned = await sync(runner.apiKey, threadCaps({ threadMcp: true, projectThreads: true }));
    const payload = payloadFor(assigned, job.id);
    expect(payload.thread?.mcp?.servers[0]?.id).toBe(serverId);
    expect(JSON.stringify(payload)).not.toContain(ASSIGNMENT_SECRET);
  });

  it('US-003 AC-5: omits SSE from ASSIGN for a runner without threadMcpComposer', async () => {
    const { project } = await projectWithRepo();
    const threadId = await createThread(project.slug);
    const httpId = next('http-docs');
    const sseId = next('sse-docs');
    await prisma.projectMcpServer.create({ data: { projectId: project.id, serverId: httpId, url: 'https://http.example/mcp', transport: 'http' } });
    await prisma.projectMcpServer.create({ data: { projectId: project.id, serverId: sseId, url: 'https://sse.example/mcp', transport: 'sse' } });
    const oldCapabilities = threadCaps({ threadMcp: true, projectThreads: true });
    const runner = await enrollRunner(server, world.tokens.root, next('old-composer-runner'), { capabilities: oldCapabilities });
    await send(project.slug, threadId);
    const job = await jobFor(threadId);
    const assigned = await sync(runner.apiKey, oldCapabilities);
    expect(payloadFor(assigned, job.id).thread?.mcp?.servers.map((server) => server.id)).toEqual([httpId]);
  });

  it('AC-11: does not attach MCP settings to a runner without threadMcp', async () => {
    const { project } = await projectWithRepo();
    const threadId = await createThread(project.slug);
    await prisma.projectMcpServer.create({ data: { projectId: project.id, serverId: next('docs'), url: 'https://docs.example/mcp' } });
    const runner = await enrollRunner(server, world.tokens.root, next('no-mcp-runner'), { capabilities: threadCaps({ projectThreads: true }) });
    await send(project.slug, threadId);
    const job = await jobFor(threadId);
    const assigned = await sync(runner.apiKey, threadCaps({ projectThreads: true }));
    expect(payloadFor(assigned, job.id).thread).not.toHaveProperty('mcp');
  });

  /**
   * Review B6 (this round): the instance allowlist is what admits a private HTTP endpoint, and a REPO thread's own
   * servers come from the repository's config. A project with no server of its own must still hand the runner the
   * allowlist, or an allowlisted repository endpoint is refused only because no unrelated project server was
   * configured.
   */
  it('B6: assigns the instance private hosts to a REPO thread whose project has no MCP server', async () => {
    const { project, repo } = await projectWithRepo();
    await prisma.instanceSecuritySetting.upsert({
      where: { id: 'default' },
      create: { id: 'default', mcpPrivateHosts: ['mcp.lan:443'] },
      update: { mcpPrivateHosts: ['mcp.lan:443'] },
    });
    const threadId = await createRepoThread(project.slug, repo);
    const runner = await enrollRunner(server, world.tokens.root, next('allowlist-runner'), { capabilities: threadCaps({ threadMcp: true, projectThreads: true }) });
    await send(project.slug, threadId);
    const job = await jobFor(threadId);
    const assigned = await sync(runner.apiKey, threadCaps({ threadMcp: true, projectThreads: true }));

    expect(payloadFor(assigned, job.id).thread?.mcp).toEqual({ servers: [], privateHosts: ['mcp.lan:443'] });
    await prisma.instanceSecuritySetting.update({ where: { id: 'default' }, data: { mcpPrivateHosts: [] } });
  });

  /**
   * Review B6 (this round): a PROJECT thread reads no repository MCP configuration, so an allowlist-only block would
   * carry nothing that session can use — the spec's rule that a project with no enabled server leaves the thread
   * unchanged holds there, and the ASSIGN carries no `mcp`.
   */
  it('B6: leaves thread.mcp off a PROJECT thread whose project has no MCP server', async () => {
    const { project } = await projectWithRepo();
    await prisma.instanceSecuritySetting.upsert({
      where: { id: 'default' },
      create: { id: 'default', mcpPrivateHosts: ['mcp.lan:443'] },
      update: { mcpPrivateHosts: ['mcp.lan:443'] },
    });
    const threadId = await createThread(project.slug);
    const runner = await enrollRunner(server, world.tokens.root, next('project-allowlist-runner'), { capabilities: threadCaps({ threadMcp: true, projectThreads: true }) });
    await send(project.slug, threadId);
    const job = await jobFor(threadId);
    const assigned = await sync(runner.apiKey, threadCaps({ threadMcp: true, projectThreads: true }));

    expect(payloadFor(assigned, job.id).thread).not.toHaveProperty('mcp');
    await prisma.instanceSecuritySetting.update({ where: { id: 'default' }, data: { mcpPrivateHosts: [] } });
  });

  /**
   * Review B5 (this round): the approval is the application's own — the settings card's `POST …/approve` route — on a
   * server created with the card's default body, which carries no tool filter (`allowedTools` null). The assignment
   * the runner receives then pins the approved hash and keeps "every tool" as the filter, which is what makes a
   * listing offer the tool: the runner's merged lock is the approved map, and nax's provider admits only a tool whose
   * live schema hashes to it. `apps/runner/test/integration/thread-mcp-http.integration.spec.ts` AC-10 opens a
   * session on exactly this assignment shape and lists `<server>__echo`.
   */
  it('B5: an approval through the approve route reaches the assignment and keeps the server unrestricted', async () => {
    const { project } = await projectWithRepo();
    const serverId = next('docs');
    const asRoot = { Authorization: `Bearer ${world.tokens.root}` };

    const created = await request(server).post(`/api/projects/${project.slug}/mcp-servers`).set(asRoot)
      .send({
        serverId, url: 'https://docs.example/mcp', headers: {}, tokenHeader: null, tokenScheme: 'bearer',
        allowedTools: null, timeoutMs: 30_000, enabled: true, instructions: null,
      })
      .expect(201);
    expect(data<{ allowedTools: unknown; approvedTools: unknown }>(created))
      .toMatchObject({ allowedTools: null, approvedTools: {} });

    const approved = await request(server).post(`/api/projects/${project.slug}/mcp-servers/${serverId}/approve`).set(asRoot)
      .send({ tools: [{ name: 'search', schemaHash: '0123456789abcdef' }], readOnly: ['search'] })
      .expect(200);
    expect(data<{ approvedTools: unknown }>(approved)).toMatchObject({ approvedTools: { search: '0123456789abcdef' } });

    const repository = new PrismaFleetJobRepository({ client: prisma } as never);
    const result = await repository.findProjectMcp(project.id);

    expect(result.servers).toEqual([{
      id: serverId, url: 'https://docs.example/mcp', headers: {}, tokenHeader: null, tokenScheme: 'bearer',
      allowedTools: null, timeoutMs: 30_000, instructions: null,
      approvedTools: { search: '0123456789abcdef' }, readOnlyTools: ['search'],
    }]);
  });
});
