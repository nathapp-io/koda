import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-mcp US-003 — project MCP servers over real HTTP + Postgres.
 *
 * The routes live under `projects/:slug/mcp-servers`, guarded like the fleet schedule routes:
 * `GET` reads with `project.read`, and the `POST` / `PATCH` / `DELETE` writes need `project.update`
 * behind the approval gate. The `serverId` rules are the domain's, answered as a 400 that names the
 * field, and the per-project uniqueness is the table's own `@@unique([projectId, serverId])`.
 *
 * One booted application for the whole file: the first registration is the installation's Owner (it
 * holds every key, `project.update` included), and the 403 case is an ordinary `developer` project
 * member. Every test creates the project it writes into, so no test reads another's rows.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/projects/project-mcp-servers.integration.spec.ts
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { createMemberWithToken } from '../../helpers/user-fixtures';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { fixtureDb, withTestActor } from '../../helpers/action-context';
import { backendPid, waitForBlockedWrite } from '../../helpers/wait-for-blocked-write';
import { PrismaProjectMcpRepository } from '../../../src/projects/mcp/prisma-project-mcp.repository';
import { ProjectMcpService } from '../../../src/projects/mcp/project-mcp.service';
import { AuditRecorder } from '../../../src/audit/audit-recorder.service';
import type { PendingMcpToolEntry } from '../../../src/projects/mcp/project-mcp.domain';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const TEST_TIMEOUT_MS = 30_000;

/** `GlobalExceptionsFilter` renders a `ValidationAppException` at `<prefix>.-2`. */
const CODE_VALIDATION = -2;
/** And a `ConflictAppException` at `<prefix>.409`. */
const CODE_CONFLICT = 409;

interface ProjectBody {
  id: string;
  slug: string;
  name: string;
}

interface ServerBody {
  serverId: string;
  url: string;
  headers: Record<string, string>;
  tokenHeader: string | null;
  authKind: string;
  oauthGrant: string | null;
  oauthClientId: string | null;
  oauthScope: string | null;
  oauthIssuer: string | null;
  oauthStatus: { state: string; connectedByName: string | null; connectedAt: string | null; lastError: string | null } | null;
  tokenScheme: string;
  /** thread-mcp US-002: `http` (streamable HTTP) or `sse`. */
  transport: string;
  allowedTools: string[] | null;
  timeoutMs: number;
  enabled: boolean;
  instructions: string | null;
  approvedTools: Record<string, string>;
  readOnlyTools: string[];
  pendingTools: PendingMcpToolEntry[];
  /** thread-mcp US-002: the endpoint marker, ISO 8601, or null when the endpoint never changed. */
  endpointChangedAt: string | null;
  updatedAt: string;
}

/** The message at `projects.<path>` in one locale; a leaf, never an object. */
function readProjectTranslation(locale: 'en' | 'zh', path: string): string {
  const translations = JSON.parse(
    readFileSync(join(__dirname, `../../../src/i18n/${locale}/projects.json`), 'utf8'),
  ) as Record<string, unknown>;
  const node = path
    .split('.')
    .reduce<unknown>(
      (current, segment) =>
        typeof current === 'object' && current !== null
          ? (current as Record<string, unknown>)[segment]
          : undefined,
      translations,
    );
  if (typeof node !== 'string') throw new Error(`projects.${path} is not declared in src/i18n/${locale}/projects.json`);
  return node;
}

/** The sentence `GlobalExceptionsFilter` renders for `projects.<path>.<code>`, with its arguments. */
function sentence(locale: 'en' | 'zh', path: string, code: number, args: Record<string, string> = {}): string {
  return readProjectTranslation(locale, `${path}.${code}`).replace(/\{(\w+)\}/g, (whole, name: string) => args[name] ?? whole);
}

describeIntegration('thread-mcp US-003: project MCP servers (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let service: ProjectMcpService;
  const tokens: Record<string, string> = {};

  const server = () => app.getHttpServer();
  const auth = (who: 'root' | 'member') => ({ Authorization: `Bearer ${tokens[who]}` });

  /** A fresh project per test: each of these cases owns the rows it writes. */
  const createProject = async (slug: string, key: string): Promise<ProjectBody> => {
    resetThrottle(app);
    const res = await request(server())
      .post('/api/projects').set(auth('root'))
      .send({ name: slug, slug, key })
      .expect(201);
    return data<ProjectBody>(res);
  };

  /** One project server row written straight to persistence, for a case that is not about creation. */
  const givenServer = async (projectId: string, serverId = 'docs', url = 'https://mcp.example.com/mcp'): Promise<void> => {
    await db.projectMcpServer.create({ data: { projectId, serverId, url } });
  };

  const givenOAuthServer = async (projectId: string, serverId = 'docs') => db.projectMcpServer.create({
    data: { projectId, serverId, url: 'https://mcp.example.com/mcp', authKind: 'oauth', oauthGrant: 'authorization_code' },
  });
  const givenSession = async (serverRowId: string, over: Record<string, unknown> = {}) => db.projectMcpOAuthSession.create({
    data: { serverRowId, status: 'connected', ...over },
  });

  const stored = (projectId: string, serverId: string) =>
    db.projectMcpServer.findUnique({ where: { projectId_serverId: { projectId, serverId } } });

  const serverIds = (projectId: string) =>
    db.projectMcpServer.findMany({ where: { projectId }, orderBy: { serverId: 'asc' }, select: { serverId: true } });

  const createServer = (slug: string, body: Record<string, unknown>, who: 'root' | 'member' = 'root'): request.Test =>
    request(server()).post(`/api/projects/${slug}/mcp-servers`).set(auth(who)).send(body);

  const patchServer = (slug: string, serverId: string, body: Record<string, unknown>, who: 'root' | 'member' = 'root'): request.Test =>
    request(server()).patch(`/api/projects/${slug}/mcp-servers/${serverId}`).set(auth(who)).send(body);

  const deleteServer = (slug: string, serverId: string, who: 'root' | 'member' = 'root'): request.Test =>
    request(server()).delete(`/api/projects/${slug}/mcp-servers/${serverId}`).set(auth(who));

  const listServers = (slug: string, who: 'root' | 'member' = 'root'): request.Test =>
    request(server()).get(`/api/projects/${slug}/mcp-servers`).set(auth(who));

  /** Adds the shared plain member to `slug` as a `developer`: it reads the project, it cannot change it. */
  const joinProject = async (slug: string): Promise<void> => {
    resetThrottle(app);
    await request(server())
      .post(`/api/projects/${slug}/members`).set(auth('root'))
      .send({ email: 'developer@koda.test', roleKey: 'developer' })
      .expect(201);
  };

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    service = app.get(ProjectMcpService);

    // The first registration takes the installation's Owner seat, so root holds every key.
    const root = await request(server())
      .post('/api/auth/register')
      .send({ email: 'root@koda.test', name: 'Root', password: TEST_PASSWORD })
      .expect(201);
    tokens['root'] = data<{ accessToken: string }>(root).accessToken;

    // A plain member: `developer` holds `*.read` and the ticket writes, never `project.update`.
    resetThrottle(app);
    const member = await createMemberWithToken(server(), db, { email: 'developer@koda.test', name: 'developer' });
    tokens['member'] = member.token;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
  });

  it('AC-1: POST with an endpoint answers 201 with the whole server, its defaults included', async () => {
    const project = await createProject('mcp-create', 'MCR');

    const res = await createServer('mcp-create', { serverId: 'docs', url: 'https://mcp.example.com/mcp' }).expect(201);

    expect(data<ServerBody>(res)).toEqual({
      serverId: 'docs',
      url: 'https://mcp.example.com/mcp',
      headers: {},
      tokenHeader: null,
      authKind: 'static',
      oauthGrant: null,
      oauthClientId: null,
      oauthScope: null,
      oauthIssuer: null,
      oauthStatus: null,
      tokenScheme: 'bearer',
      transport: 'http',
      allowedTools: null,
      timeoutMs: 60_000,
      enabled: true,
      instructions: null,
      approvedTools: {},
      readOnlyTools: [],
      pendingTools: [],
      endpointChangedAt: null,
      updatedAt: expect.any(String),
    });
    expect(await stored(project.id, 'docs')).toMatchObject({ url: 'https://mcp.example.com/mcp', enabled: true });
  }, TEST_TIMEOUT_MS);

  it('AC-2: POST with OAuth authKind and no grant answers 400 naming oauthGrant', async () => {
    await createProject('mcp-oauth-missing-grant', 'OMG');
    const res = await createServer('mcp-oauth-missing-grant', {
      serverId: 'docs', url: 'https://mcp.example.com/mcp', authKind: 'oauth', tokenHeader: null,
    }).expect(400);
    expect(res.body.message).toBe(sentence('en', 'mcpConfigurationInvalid', CODE_VALIDATION, { field: 'oauthGrant' }));
  }, TEST_TIMEOUT_MS);

  it('AC-10: POST with an unsupported authKind answers 400 common.validation.isIn', async () => {
    await createProject('mcp-oauth-invalid-kind', 'OIK');
    const res = await createServer('mcp-oauth-invalid-kind', {
      serverId: 'docs', url: 'https://mcp.example.com/mcp', authKind: 'bearer',
    }).expect(400);
    expect(res.body.message).toBe('Must be one of the allowed values');
    expect(JSON.stringify(res.body)).toContain('authKind');
  }, TEST_TIMEOUT_MS);

  it('US-004: creates OAuth servers and clears OAuth settings for static configuration', async () => {
    const project = await createProject('mcp-oauth-settings', 'MOS');
    const authCode = await createServer('mcp-oauth-settings', {
      serverId: 'oauth-code', url: 'https://mcp.example.com/mcp', authKind: 'oauth',
      oauthGrant: 'authorization_code', tokenHeader: null,
    }).expect(201);
    expect(data<ServerBody>(authCode)).toMatchObject({ authKind: 'oauth', oauthGrant: 'authorization_code' });

    const client = await createServer('mcp-oauth-settings', {
      serverId: 'oauth-client', url: 'https://mcp.example.com/mcp', authKind: 'oauth',
      oauthGrant: 'client_credentials', oauthClientId: 'svc', oauthIssuer: 'https://auth.example.com',
    }).expect(201);
    expect(data<ServerBody>(client).oauthIssuer).toBe('https://auth.example.com');

    const staticServer = await createServer('mcp-oauth-settings', {
      serverId: 'static-srv', url: 'https://mcp.example.com/mcp', authKind: 'static', oauthScope: 'read',
    }).expect(201);
    expect(data<ServerBody>(staticServer).oauthScope).toBeNull();
    expect(await stored(project.id, 'static-srv')).toMatchObject({ authKind: 'static', oauthScope: null });
  }, TEST_TIMEOUT_MS);

  it('US-004: applies sparse OAuth PATCH fields and clears OAuth values when switching to static', async () => {
    await createProject('mcp-oauth-patch', 'MOP');
    await createServer('mcp-oauth-patch', {
      serverId: 'docs', url: 'https://mcp.example.com/mcp', authKind: 'oauth', oauthGrant: 'authorization_code',
    }).expect(201);
    expect(data<ServerBody>(await patchServer('mcp-oauth-patch', 'docs', { oauthScope: 'tools:read' }).expect(200)).oauthScope)
      .toBe('tools:read');
    expect(data<ServerBody>(await patchServer('mcp-oauth-patch', 'docs', { authKind: 'static' }).expect(200)).oauthGrant)
      .toBeNull();
  }, TEST_TIMEOUT_MS);

  it('AC-2: GET by a project member with project.read answers the project\'s servers in serverId order', async () => {
    const project = await createProject('mcp-list', 'MLS');
    await joinProject('mcp-list');
    await createServer('mcp-list', { serverId: 'zeta', url: 'https://zeta.example.com/mcp' }).expect(201);
    await createServer('mcp-list', { serverId: 'alpha', url: 'https://alpha.example.com/mcp' }).expect(201);

    const res = await listServers('mcp-list', 'member').expect(200);

    expect(data<ServerBody[]>(res).map((entry) => entry.serverId)).toEqual(['alpha', 'zeta']);
    expect(await serverIds(project.id)).toEqual([{ serverId: 'alpha' }, { serverId: 'zeta' }]);
  }, TEST_TIMEOUT_MS);

  it("AC-3: GET answers none of another project's servers", async () => {
    const mine = await createProject('mcp-mine', 'MMN');
    const theirs = await createProject('mcp-theirs', 'MTH');
    await createServer('mcp-mine', { serverId: 'docs', url: 'https://mine.example.com/mcp' }).expect(201);
    await createServer('mcp-theirs', { serverId: 'hidden', url: 'https://theirs.example.com/mcp' }).expect(201);

    const res = await listServers('mcp-mine').expect(200);

    expect(data<ServerBody[]>(res).map((entry) => entry.serverId)).toEqual(['docs']);
    expect(await serverIds(theirs.id)).toEqual([{ serverId: 'hidden' }]);
    expect(mine.slug).toBe('mcp-mine');
  }, TEST_TIMEOUT_MS);

  it('AC-4: POST with a serverId the project already has answers 409', async () => {
    const project = await createProject('mcp-duplicate', 'MDP');
    await createServer('mcp-duplicate', { serverId: 'docs', url: 'https://mcp.example.com/mcp' }).expect(201);

    const res = await createServer('mcp-duplicate', { serverId: 'docs', url: 'https://other.example.com/mcp' })
      .expect(409);

    expect(res.body.message).toBe(sentence('en', 'mcpServerDuplicate', CODE_CONFLICT, { serverId: 'docs' }));
    expect(await db.projectMcpServer.count({ where: { projectId: project.id } })).toBe(1);
    expect((await stored(project.id, 'docs'))?.url).toBe('https://mcp.example.com/mcp');
  }, TEST_TIMEOUT_MS);

  it("AC-5: POST with serverId 'web' answers 400 and stores nothing", async () => {
    const project = await createProject('mcp-reserved-web', 'MRW');

    const res = await createServer('mcp-reserved-web', { serverId: 'web', url: 'https://mcp.example.com/mcp' })
      .expect(400);

    expect(res.body.message).toBe(sentence('en', 'mcpServerIdReserved', CODE_VALIDATION, { serverId: 'web' }));
    expect(await db.projectMcpServer.count({ where: { projectId: project.id } })).toBe(0);
  }, TEST_TIMEOUT_MS);

  it("AC-6: POST with serverId 'koda' answers 400 and stores nothing", async () => {
    const project = await createProject('mcp-reserved-koda', 'MRK');

    const res = await createServer('mcp-reserved-koda', { serverId: 'koda', url: 'https://mcp.example.com/mcp' })
      .expect(400);

    expect(res.body.message).toBe(sentence('en', 'mcpServerIdReserved', CODE_VALIDATION, { serverId: 'koda' }));
    expect(await db.projectMcpServer.count({ where: { projectId: project.id } })).toBe(0);
  }, TEST_TIMEOUT_MS);

  it("AC-7: POST with serverId 'a__b' answers 400 and stores nothing", async () => {
    const project = await createProject('mcp-separator', 'MSP');

    const res = await createServer('mcp-separator', { serverId: 'a__b', url: 'https://mcp.example.com/mcp' })
      .expect(400);

    expect(res.body.message).toBe(sentence('en', 'mcpServerIdInvalid', CODE_VALIDATION, { serverId: 'a__b' }));
    expect(await db.projectMcpServer.count({ where: { projectId: project.id } })).toBe(0);
  }, TEST_TIMEOUT_MS);

  it("AC-8: POST with serverId 'Docs' answers 400 and stores nothing", async () => {
    const project = await createProject('mcp-uppercase', 'MUP');

    const res = await createServer('mcp-uppercase', { serverId: 'Docs', url: 'https://mcp.example.com/mcp' })
      .expect(400);

    expect(res.body.message).toBe(sentence('en', 'mcpServerIdInvalid', CODE_VALIDATION, { serverId: 'Docs' }));
    expect(await db.projectMcpServer.count({ where: { projectId: project.id } })).toBe(0);
  }, TEST_TIMEOUT_MS);

  it('AC-9: PATCH with enabled false answers 200 with enabled false', async () => {
    const project = await createProject('mcp-disable', 'MDI');
    await givenServer(project.id);

    const res = await patchServer('mcp-disable', 'docs', { enabled: false }).expect(200);

    expect(data<ServerBody>(res)).toMatchObject({ serverId: 'docs', enabled: false });
    expect((await stored(project.id, 'docs'))?.enabled).toBe(false);
  }, TEST_TIMEOUT_MS);

  it('AC-10: after DELETE, GET lists no server docs', async () => {
    const project = await createProject('mcp-delete', 'MDL');
    await givenServer(project.id);
    await givenServer(project.id, 'graph', 'https://graph.example.com/mcp');

    await deleteServer('mcp-delete', 'docs').expect(204);

    const res = await listServers('mcp-delete').expect(200);
    expect(data<ServerBody[]>(res).map((entry) => entry.serverId)).toEqual(['graph']);
    expect(await stored(project.id, 'docs')).toBeNull();
  }, TEST_TIMEOUT_MS);

  it('AC-11: PATCH with a serverId field answers 400 and changes nothing', async () => {
    const project = await createProject('mcp-immutable', 'MIM');
    await givenServer(project.id);

    const res = await patchServer('mcp-immutable', 'docs', { serverId: 'renamed', enabled: false }).expect(400);

    expect(res.body.message).toBe(readProjectTranslation('en', 'mcpServerIdImmutable'));
    expect((await stored(project.id, 'docs'))?.serverId).toBe('docs');
    expect((await stored(project.id, 'docs'))?.enabled).toBe(true);
  }, TEST_TIMEOUT_MS);

  /**
   * Fix round 2 (F2): "the body names a serverId" is a presence rule, not a value rule. An explicit
   * `null` and an empty string are both attempts to rename, and both used to slip past validation and
   * apply the rest of the patch.
   */
  it('AC-11: PATCH with a null serverId answers 400 and changes nothing', async () => {
    const project = await createProject('mcp-immutable-null', 'MNU');
    await givenServer(project.id);

    const res = await patchServer('mcp-immutable-null', 'docs', { serverId: null, enabled: false }).expect(400);

    expect(res.body.message).toBe(readProjectTranslation('en', 'mcpServerIdImmutable'));
    expect((await stored(project.id, 'docs'))?.enabled).toBe(true);
  }, TEST_TIMEOUT_MS);

  it('AC-11: PATCH with an empty serverId answers 400 and changes nothing', async () => {
    const project = await createProject('mcp-immutable-empty', 'MEM');
    await givenServer(project.id);

    const res = await patchServer('mcp-immutable-empty', 'docs', { serverId: '', enabled: false }).expect(400);

    expect(res.body.message).toBe(readProjectTranslation('en', 'mcpServerIdImmutable'));
    expect((await stored(project.id, 'docs'))?.enabled).toBe(true);
  }, TEST_TIMEOUT_MS);

  it('AC-12: POST by a project member without project.update answers 403', async () => {
    const project = await createProject('mcp-forbidden', 'MFB');
    await joinProject('mcp-forbidden');

    const res = await createServer('mcp-forbidden', { serverId: 'docs', url: 'https://mcp.example.com/mcp' }, 'member')
      .expect(403);

    expect(res.body.ret).not.toBe(0);
    expect(await db.projectMcpServer.count({ where: { projectId: project.id } })).toBe(0);
  }, TEST_TIMEOUT_MS);

  it("AC-13: a hard-deleted project takes its ProjectMcpServer rows, and the soft delete keeps them", async () => {
    const hard = await createProject('mcp-cascade', 'MCC');
    await givenServer(hard.id);

    await db.project.delete({ where: { id: hard.id } });

    expect(await db.projectMcpServer.count({ where: { projectId: hard.id } })).toBe(0);

    // The API's own delete stays a soft delete: the row and its servers survive it.
    const soft = await createProject('mcp-soft-delete', 'MSD');
    await givenServer(soft.id);

    await request(server()).delete('/api/projects/mcp-soft-delete').set(auth('root')).expect(204);

    const deletedAt = (await db.project.findUniqueOrThrow({ where: { id: soft.id } })).deletedAt;
    expect(deletedAt).not.toBeNull();
    expect(await db.projectMcpServer.count({ where: { projectId: soft.id } })).toBe(1);
  }, TEST_TIMEOUT_MS);

  it('AC-14: replacePendingTools stores the entries as the server pendingTools', async () => {
    const project = await createProject('mcp-pending', 'MPD');
    await givenServer(project.id);
    const entries: PendingMcpToolEntry[] = [
      { name: 'search', reason: 'absent-from-lock', schemaHash: '0123456789abcdef', description: 'Search the docs', at: '2026-12-23T09:00:00.000Z' },
      { name: 'fetch', reason: 'schema-changed', schemaHash: 'fedcba9876543210', description: 'Fetch one page', at: '2026-12-23T09:00:01.000Z' },
    ];

    await withTestActor({ type: 'SYSTEM', id: 'seed' }, () => service.replacePendingTools(project.id, 'docs', entries, null));

    expect((await stored(project.id, 'docs'))?.pendingTools).toEqual(entries);
  }, TEST_TIMEOUT_MS);

  it('AC-14: replacePendingTools for a server the project does not have writes nothing and does not throw', async () => {
    const project = await createProject('mcp-pending-absent', 'MPA');
    const entries: PendingMcpToolEntry[] = [
      { name: 'search', reason: 'absent-from-lock', schemaHash: '0123456789abcdef', description: 'Search the docs', at: '2026-12-23T09:00:00.000Z' },
    ];

    await expect(
      withTestActor({ type: 'SYSTEM', id: 'seed' }, () => service.replacePendingTools(project.id, 'docs', entries, null)),
    ).resolves.toBeUndefined();

    expect(await db.projectMcpServer.count({ where: { projectId: project.id } })).toBe(0);
  }, TEST_TIMEOUT_MS);

  it('AC-14: another project\'s server of the same id is left alone', async () => {
    const owner = await createProject('mcp-pending-owner', 'MPO');
    const other = await createProject('mcp-pending-other', 'MPT');
    await givenServer(owner.id);
    await givenServer(other.id);
    const entries: PendingMcpToolEntry[] = [
      { name: 'search', reason: 'schema-changed', schemaHash: '0123456789abcdef', description: 'Search the docs', at: '2026-12-23T09:00:00.000Z' },
    ];

    await withTestActor({ type: 'SYSTEM', id: 'seed' }, () => service.replacePendingTools(owner.id, 'docs', entries, null));

    expect((await stored(owner.id, 'docs'))?.pendingTools).toEqual(entries);
    expect((await stored(other.id, 'docs'))?.pendingTools).toEqual([]);
  }, TEST_TIMEOUT_MS);

  const approveServer = (slug: string, serverId: string, body: Record<string, unknown>, who: 'root' | 'member' = 'root'): request.Test =>
    request(server()).post(`/api/projects/${slug}/mcp-servers/${serverId}/approve`).set(auth(who)).send(body);

  const initializedToolState = async (projectId: string): Promise<void> => {
    await db.projectMcpServer.update({
      where: { projectId_serverId: { projectId, serverId: 'docs' } },
      data: {
        approvedTools: { old: 'ffffffffffffffff' },
        readOnlyTools: ['old'],
        pendingTools: [
          { name: 'search', reason: 'absent-from-lock', schemaHash: '0123456789abcdef', description: '', at: '2026-12-23T09:00:00.000Z' },
          { name: 'fetch', reason: 'absent-from-lock', schemaHash: 'fedcba9876543210', description: '', at: '2026-12-23T09:00:00.000Z' },
        ],
      },
    });
  };

  it('US-005 AC-1: approve replaces approvedTools with the supplied schema hash', async () => {
    const project = await createProject('mcp-approve-map', 'MAM');
    await givenServer(project.id);
    const res = await approveServer('mcp-approve-map', 'docs', { tools: [{ name: 'search', schemaHash: '0123456789abcdef' }], readOnly: ['search'] }).expect(200);
    expect(data<ServerBody>(res).approvedTools).toEqual({ search: '0123456789abcdef' });
  }, TEST_TIMEOUT_MS);

  it('approve keeps old and new pins as sent, and refuses another length', async () => {
    const project = await createProject('mcp-approve-pins', 'MAPI');
    await givenServer(project.id);
    const pins = { search: '0123456789abcdef', fetch: 'b'.repeat(64) };
    const tools = Object.entries(pins).map(([name, schemaHash]) => ({ name, schemaHash }));
    const res = await approveServer('mcp-approve-pins', 'docs', { tools, readOnly: [] }).expect(200);
    expect(data<ServerBody>(res).approvedTools).toEqual(pins);
    await approveServer('mcp-approve-pins', 'docs', { tools: [{ name: 'search', schemaHash: 'b'.repeat(32) }], readOnly: [] }).expect(400);
  }, TEST_TIMEOUT_MS);

  it('US-005 AC-1: approving __proto__ survives the JSONB round trip', async () => {
    const project = await createProject('mcp-approve-proto', 'MAPR');
    await givenServer(project.id);

    const res = await approveServer('mcp-approve-proto', 'docs', {
      tools: [{ name: '__proto__', schemaHash: '0123456789abcdef' }],
      readOnly: ['__proto__'],
    }).expect(200);

    const approvedTools = data<ServerBody>(res).approvedTools;
    expect(Object.hasOwn(approvedTools, '__proto__')).toBe(true);
    expect(approvedTools['__proto__']).toBe('0123456789abcdef');
  }, TEST_TIMEOUT_MS);

  it('US-005 AC-2: approve sets readOnlyTools', async () => {
    const project = await createProject('mcp-approve-readonly', 'MAR');
    await givenServer(project.id);
    const res = await approveServer('mcp-approve-readonly', 'docs', { tools: [{ name: 'search', schemaHash: '0123456789abcdef' }], readOnly: ['search'] }).expect(200);
    expect(data<ServerBody>(res).readOnlyTools).toEqual(['search']);
  }, TEST_TIMEOUT_MS);

  it('approve keeps a changed tool pending when its old pin is sent back unchanged', async () => {
    const project = await createProject('mcp-approve-changed', 'MAPC');
    await givenServer(project.id);
    await initializedToolState(project.id);
    // `fetch` is pending with a new pin; the approval screen resends its old one because nobody ticked it.
    const res = await approveServer('mcp-approve-changed', 'docs', {
      tools: [{ name: 'search', schemaHash: '0123456789abcdef' }, { name: 'fetch', schemaHash: 'aaaaaaaaaaaaaaaa' }], readOnly: [],
    }).expect(200);
    expect(data<ServerBody>(res).pendingTools.map(({ name }) => name)).toEqual(['fetch']);
  }, TEST_TIMEOUT_MS);

  it('US-005 AC-3: approve removes approved names but preserves other pending tools', async () => {
    const project = await createProject('mcp-approve-pending', 'MAP');
    await givenServer(project.id);
    await initializedToolState(project.id);
    const res = await approveServer('mcp-approve-pending', 'docs', { tools: [{ name: 'search', schemaHash: '0123456789abcdef' }], readOnly: [] }).expect(200);
    expect(data<ServerBody>(res).pendingTools.map(({ name }) => name)).toEqual(['fetch']);
  }, TEST_TIMEOUT_MS);

  it('US-005 AC-3: an ingest replacement after approval cannot re-add an approved tool', async () => {
    const project = await createProject('mcp-approve-ingest-race', 'MIR');
    await givenServer(project.id);
    await approveServer('mcp-approve-ingest-race', 'docs', {
      tools: [{ name: 'search', schemaHash: '0123456789abcdef' }],
      readOnly: [],
    }).expect(200);
    const discovered: PendingMcpToolEntry[] = [
      { name: 'search', reason: 'schema-changed', schemaHash: '0123456789abcdef', description: '', at: '2026-12-23T09:00:00.000Z' },
      { name: 'fetch', reason: 'absent-from-lock', schemaHash: 'fedcba9876543210', description: '', at: '2026-12-23T09:00:00.000Z' },
    ];

    await withTestActor({ type: 'SYSTEM', id: 'ingest' }, () => service.replacePendingTools(project.id, 'docs', discovered, null));

    expect(((await stored(project.id, 'docs'))?.pendingTools as { name: string }[] | undefined)?.map(({ name }) => name)).toEqual(['fetch']);
  }, TEST_TIMEOUT_MS);

  describe('endpoint changes invalidate stale approvals and stale session reports (pre-release review R6)', () => {
    const search: PendingMcpToolEntry = {
      name: 'search', reason: 'absent-from-lock', schemaHash: '0123456789abcdef', description: '', at: '2026-12-23T09:00:00.000Z',
    };

    it('R6-1: an endpoint change stamps endpointChangedAt; a non-endpoint change does not', async () => {
      const project = await createProject('mcp-r6-stamp', 'MRS');
      await givenServer(project.id);
      await patchServer('mcp-r6-stamp', 'docs', { enabled: false }).expect(200);
      expect((await stored(project.id, 'docs'))?.endpointChangedAt).toBeNull();

      await patchServer('mcp-r6-stamp', 'docs', { url: 'https://other.example.com/mcp' }).expect(200);
      expect((await stored(project.id, 'docs'))?.endpointChangedAt).toBeInstanceOf(Date);
    }, TEST_TIMEOUT_MS);

    it('R6-2: an approval captured before an endpoint change is refused with 409 and installs nothing', async () => {
      const project = await createProject('mcp-r6-approve', 'MRA');
      await givenServer(project.id);
      const captured = await service.endpointMarker(project.id, 'docs');
      await patchServer('mcp-r6-approve', 'docs', { url: 'https://other.example.com/mcp' }).expect(200);

      await expect(withTestActor({ type: 'USER', id: 'approver' }, () => service.approve(
        project.id, 'docs', { tools: [{ name: 'search', schemaHash: '0123456789abcdef' }], readOnly: [] }, captured,
      ))).rejects.toMatchObject({ status: 409 });

      expect((await stored(project.id, 'docs'))?.approvedTools).toEqual({});
    }, TEST_TIMEOUT_MS);

    it('R6-3: the approve route still works after an endpoint change (it captures the current marker)', async () => {
      const project = await createProject('mcp-r6-route', 'MRR');
      await givenServer(project.id);
      await patchServer('mcp-r6-route', 'docs', { url: 'https://other.example.com/mcp' }).expect(200);

      const res = await approveServer('mcp-r6-route', 'docs', { tools: [{ name: 'search', schemaHash: '0123456789abcdef' }], readOnly: [] }).expect(200);
      expect(data<ServerBody>(res).approvedTools).toEqual({ search: '0123456789abcdef' });
    }, TEST_TIMEOUT_MS);

    it('R6-4: a session configured before the endpoint change cannot refill pending tools', async () => {
      const project = await createProject('mcp-r6-ingest-old', 'MRO');
      await givenServer(project.id);
      const configuredAt = new Date(Date.now() - 60_000);
      await patchServer('mcp-r6-ingest-old', 'docs', { url: 'https://other.example.com/mcp' }).expect(200);

      await withTestActor({ type: 'SYSTEM', id: 'ingest' }, () => service.replacePendingTools(project.id, 'docs', [search], configuredAt));

      expect((await stored(project.id, 'docs'))?.pendingTools).toEqual([]);
    }, TEST_TIMEOUT_MS);

    it('R6-5: a session configured after the endpoint change refills pending tools', async () => {
      const project = await createProject('mcp-r6-ingest-new', 'MRN');
      await givenServer(project.id);
      await patchServer('mcp-r6-ingest-new', 'docs', { url: 'https://other.example.com/mcp' }).expect(200);

      await withTestActor({ type: 'SYSTEM', id: 'ingest' }, () =>
        service.replacePendingTools(project.id, 'docs', [search], new Date(Date.now() + 1_000)));

      expect((await stored(project.id, 'docs'))?.pendingTools).toEqual([search]);
    }, TEST_TIMEOUT_MS);

    it('R6-6: a session of unknown configuration time cannot refill a server whose endpoint changed', async () => {
      const project = await createProject('mcp-r6-ingest-null', 'MRU');
      await givenServer(project.id);
      await patchServer('mcp-r6-ingest-null', 'docs', { url: 'https://other.example.com/mcp' }).expect(200);

      await withTestActor({ type: 'SYSTEM', id: 'ingest' }, () => service.replacePendingTools(project.id, 'docs', [search], null));

      expect((await stored(project.id, 'docs'))?.pendingTools).toEqual([]);
    }, TEST_TIMEOUT_MS);
  });

  it('US-005 AC-3: concurrent approval and ingest leave no approved tool pending', async () => {
    const project = await createProject('mcp-approve-ingest-concurrent', 'MIC');
    await givenServer(project.id);
    const discovered: PendingMcpToolEntry[] = [
      { name: 'search', reason: 'schema-changed', schemaHash: '0123456789abcdef', description: '', at: '2026-12-23T09:00:00.000Z' },
      { name: 'fetch', reason: 'absent-from-lock', schemaHash: 'fedcba9876543210', description: '', at: '2026-12-23T09:00:00.000Z' },
    ];

    await Promise.all([
      approveServer('mcp-approve-ingest-concurrent', 'docs', {
        tools: [{ name: 'search', schemaHash: '0123456789abcdef' }],
        readOnly: [],
      }).expect(200),
      withTestActor({ type: 'SYSTEM', id: 'seed' }, () =>
        service.replacePendingTools(project.id, 'docs', discovered, null)),
    ]);

    expect(((await stored(project.id, 'docs'))?.pendingTools as { name: string }[] | undefined)?.map(({ name }) => name)).not.toContain('search');
  }, TEST_TIMEOUT_MS);

  it('US-005 AC-4: an empty approval revokes all tools', async () => {
    const project = await createProject('mcp-approve-revoke', 'MAV');
    await givenServer(project.id);
    await initializedToolState(project.id);
    const res = await approveServer('mcp-approve-revoke', 'docs', { tools: [], readOnly: [] }).expect(200);
    expect(data<ServerBody>(res).approvedTools).toEqual({});
  }, TEST_TIMEOUT_MS);

  it('US-005 AC-5: invalid schema hashes answer 400', async () => {
    const project = await createProject('mcp-approve-hash', 'MAH');
    await givenServer(project.id);
    await approveServer('mcp-approve-hash', 'docs', { tools: [{ name: 'search', schemaHash: 'XYZ' }], readOnly: [] }).expect(400);
  }, TEST_TIMEOUT_MS);

  it('US-005 AC-6: readOnly names must be approved tools', async () => {
    const project = await createProject('mcp-approve-readonly-invalid', 'MRI');
    await givenServer(project.id);
    await approveServer('mcp-approve-readonly-invalid', 'docs', { tools: [{ name: 'search', schemaHash: '0123456789abcdef' }], readOnly: ['other'] }).expect(400);
  }, TEST_TIMEOUT_MS);

  it('US-005 AC-7: more than 200 tools answer 400', async () => {
    const project = await createProject('mcp-approve-too-many', 'MAT');
    await givenServer(project.id);
    const tools = Array.from({ length: 201 }, (_, i) => ({ name: `tool-${i}`, schemaHash: '0123456789abcdef' }));
    await approveServer('mcp-approve-too-many', 'docs', { tools, readOnly: [] }).expect(400);
  }, TEST_TIMEOUT_MS);

  const endpointPatchState = (slug: string, id: string) => createProject(slug, id).then(async (project) => {
    await givenServer(project.id);
    await initializedToolState(project.id);
    return project;
  });

  it('US-005 AC-8: changing url clears every tool state field', async () => {
    const project = await endpointPatchState('mcp-patch-url', 'MPU');
    const res = await patchServer('mcp-patch-url', 'docs', { url: 'https://new.example.com/mcp' }).expect(200);
    expect(data<ServerBody>(res)).toMatchObject({ approvedTools: {}, readOnlyTools: [], pendingTools: [] });
    expect((await stored(project.id, 'docs'))?.approvedTools).toEqual({});
  }, TEST_TIMEOUT_MS);

  it('US-005 AC-9: changing headers clears approved tools', async () => {
    await endpointPatchState('mcp-patch-headers', 'MPH');
    const res = await patchServer('mcp-patch-headers', 'docs', { headers: { 'X-New': 'value' } }).expect(200);
    expect(data<ServerBody>(res).approvedTools).toEqual({});
  }, TEST_TIMEOUT_MS);

  it('US-005 AC-10: changing tokenScheme clears approved tools', async () => {
    await endpointPatchState('mcp-patch-scheme', 'MPS');
    const res = await patchServer('mcp-patch-scheme', 'docs', { tokenScheme: 'raw' }).expect(200);
    expect(data<ServerBody>(res).approvedTools).toEqual({});
  }, TEST_TIMEOUT_MS);

  it('US-005 AC-11: changing tokenHeader clears approved tools', async () => {
    await endpointPatchState('mcp-patch-token-header', 'MPTH');
    const res = await patchServer('mcp-patch-token-header', 'docs', { tokenHeader: 'X-Token' }).expect(200);
    expect(data<ServerBody>(res).approvedTools).toEqual({});
  }, TEST_TIMEOUT_MS);

  it('US-005 AC-12: changing only timeout preserves approved tools', async () => {
    const project = await endpointPatchState('mcp-patch-timeout', 'MPTO');
    const res = await patchServer('mcp-patch-timeout', 'docs', { timeoutMs: 30_000 }).expect(200);
    expect(data<ServerBody>(res).approvedTools).toEqual({ old: 'ffffffffffffffff' });
    expect((await stored(project.id, 'docs'))?.approvedTools).toEqual({ old: 'ffffffffffffffff' });
  }, TEST_TIMEOUT_MS);

  /**
   * Review B2: "did the endpoint change" is decided on the row the write sees. Resending the headers the server
   * already carries is not an endpoint change — the mapping's header record has no prototype, so a `node:util` deep
   * compare against a JSON body's object called it one and cleared every approval.
   */
  it('B2: a PATCH that resends the headers the server already has keeps its approvals', async () => {
    const project = await endpointPatchState('mcp-patch-same-headers', 'MPSH');
    await db.projectMcpServer.update({
      where: { projectId_serverId: { projectId: project.id, serverId: 'docs' } },
      data: { headers: { 'X-Org': 'koda' } },
    });

    const res = await patchServer('mcp-patch-same-headers', 'docs', { headers: { 'X-Org': 'koda' }, timeoutMs: 30_000 })
      .expect(200);

    expect(data<ServerBody>(res).approvedTools).toEqual({ old: 'ffffffffffffffff' });
    expect(data<ServerBody>(res).readOnlyTools).toEqual(['old']);
    expect((await stored(project.id, 'docs'))?.pendingTools).toHaveLength(2);
  }, TEST_TIMEOUT_MS);

  /**
   * Review B2 (this round): two edits that are valid on their own but invalid together are decided on the row the
   * write sees. `headers: { Authorization }` is a fine endpoint while no token header is set; `tokenHeader:
   * Authorization` is a fine one while no static header is named like it. A non-allowlisted pair — a static header
   * named like the token header — is refused. Under the row's `FOR UPDATE` lock the second request reads the first
   * one's committed row, so exactly one of the two commits and the other answers 400; an unlocked
   * read-compare-write would let both through and store an endpoint the API refuses to create.
   */
  it('B2: concurrent header and token-header edits that are invalid together leave only one committed', async () => {
    const project = await endpointPatchState('mcp-patch-conflict', 'MPCO');

    const repo = app.get(PrismaProjectMcpRepository);
    const read = repo.lockByServerId.bind(repo);
    let holder: number | undefined;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const barrier = vi.spyOn(repo, 'lockByServerId').mockImplementationOnce(async (...args) => {
      const row = await read(...args);
      holder = await backendPid(db); // same transaction as the read, before any write
      await gate;
      return row;
    });

    const first = Promise.resolve(patchServer(project.slug, 'docs', { headers: { Authorization: 'static-value' } }));
    let second: Promise<request.Response> | undefined;
    try {
      const pid = await vi.waitUntil(() => holder, { timeout: 2_000 });
      second = Promise.resolve(patchServer(project.slug, 'docs', { tokenHeader: 'Authorization' }));
      await vi.waitFor(() => expect(barrier).toHaveBeenCalledTimes(2), { timeout: 2_000 });
      await waitForBlockedWrite(db, pid, second, 'the second PATCH row read', 2_000);
    } finally {
      release();
      barrier.mockRestore();
      await Promise.allSettled([first, second]);
    }

    expect((await first).status).toBe(200);
    expect((await second)?.status).toBe(400);
    const row = await stored(project.id, 'docs');
    expect(row?.headers).toEqual({ Authorization: 'static-value' });
    expect(row?.tokenHeader).toBeNull();
    // And the edit that did commit was an endpoint change, so the approvals it invalidated are gone.
    expect(row?.approvedTools).toEqual({});
    expect(row?.readOnlyTools).toEqual([]);
    expect(row?.pendingTools).toEqual([]);
  }, TEST_TIMEOUT_MS);

  /**
   * Review B8: the create is the quota's boundary. The settings list is the project's whole inventory — a create
   * that would hide a server from it is refused, and the last slot is still usable.
   */
  it('B8: a create at the 200-server quota answers 409 and stores nothing', async () => {
    const project = await createProject('mcp-quota-full', 'MQF');
    await db.projectMcpServer.createMany({
      data: Array.from({ length: 200 }, (_, index) => ({
        projectId: project.id, serverId: `s${String(index).padStart(3, '0')}`, url: 'https://mcp.example.com/mcp',
      })),
    });

    const res = await createServer('mcp-quota-full', { serverId: 'extra', url: 'https://mcp.example.com/mcp' }).expect(409);

    expect(res.body.message).toBe(sentence('en', 'mcpServerLimitReached', CODE_CONFLICT, { limit: '200' }));
    expect(await stored(project.id, 'extra')).toBeNull();
    expect(await db.projectMcpServer.count({ where: { projectId: project.id } })).toBe(200);
  }, TEST_TIMEOUT_MS);

  it('B8: a create at 199 servers answers 201, and the list answers all 200', async () => {
    const project = await createProject('mcp-quota-slot', 'MQS');
    await db.projectMcpServer.createMany({
      data: Array.from({ length: 199 }, (_, index) => ({
        projectId: project.id, serverId: `s${String(index).padStart(3, '0')}`, url: 'https://mcp.example.com/mcp',
      })),
    });

    await createServer('mcp-quota-slot', { serverId: 'extra', url: 'https://mcp.example.com/mcp' }).expect(201);

    const res = await listServers('mcp-quota-slot').expect(200);
    expect(data<ServerBody[]>(res)).toHaveLength(200);
    expect(data<ServerBody[]>(res).map((entry) => entry.serverId)).toContain('extra');
  }, TEST_TIMEOUT_MS);

  /**
   * Review B8 (this round): the create is also the project's own boundary. A project soft-deleted after the route
   * resolved it still satisfies the foreign key, so without a check the insert would succeed under a project nobody
   * can list — the settings route would then answer 404 for the project while the row exists. The create's locking
   * read answers null for such a project and refuses before counting or inserting.
   */
  it('B8: a create under a project soft-deleted after resolution answers 404 and stores nothing', async () => {
    const project = await createProject('mcp-create-gone', 'MCG');
    await db.project.update({ where: { id: project.id }, data: { deletedAt: new Date() } });

    const attempt = withTestActor({ type: 'SYSTEM', id: 'seed' }, () => service.create(project.id, {
      serverId: 'docs', url: 'https://mcp.example.com/mcp',
    }));
    // The project-not-found 404 the settings route's own guard answers, not the server 404.
    await expect(attempt).rejects.toMatchObject({ httpStatus: 404 });
    await expect(attempt).rejects.toThrow('projects.404');
    expect(readProjectTranslation('en', '404')).toBe('Project not found');

    expect(await db.projectMcpServer.count({ where: { projectId: project.id } })).toBe(0);
  }, TEST_TIMEOUT_MS);

  it('B8: a create under a live project still answers, so the refusal is the missing project alone', async () => {
    const project = await createProject('mcp-create-live', 'MCL');

    const created = await createServer('mcp-create-live', { serverId: 'docs', url: 'https://mcp.example.com/mcp' }).expect(201);

    expect(data<ServerBody>(created).serverId).toBe('docs');
    expect(await db.projectMcpServer.count({ where: { projectId: project.id } })).toBe(1);
  }, TEST_TIMEOUT_MS);

  /**
   * Review B3/B4/B5: the settings card's own bodies. A create sends the whole server with `tokenScheme: 'bearer'`
   * and `allowedTools: null`; a PATCH sends only the fields the person changed and never `serverId`.
   */
  it('B3/B4/B5: the settings card\'s default create body and its one-field patch are accepted', async () => {
    const project = await createProject('mcp-card-contract', 'MCQ');

    const created = await createServer('mcp-card-contract', {
      serverId: 'docs', url: 'https://mcp.example.com/mcp', headers: {}, tokenHeader: null, tokenScheme: 'bearer',
      allowedTools: null, timeoutMs: 30000, enabled: true, instructions: null,
    }).expect(201);
    expect(data<ServerBody>(created)).toMatchObject({ allowedTools: null, tokenScheme: 'bearer', tokenHeader: null });
    expect((await stored(project.id, 'docs'))?.allowedTools).toBeNull();

    const patched = await patchServer('mcp-card-contract', 'docs', { url: 'https://changed.example/mcp' }).expect(200);
    expect(data<ServerBody>(patched).url).toBe('https://changed.example/mcp');

    // The API refuses a PATCH that names serverId at all, which is why the card must not send it.
    await patchServer('mcp-card-contract', 'docs', { serverId: 'docs', url: 'https://changed.example/mcp' }).expect(400);
  }, TEST_TIMEOUT_MS);

  it('US-005 AC-13: a project member without project.update cannot approve tools', async () => {
    const project = await createProject('mcp-approve-forbidden', 'MAF');
    await givenServer(project.id);
    await joinProject('mcp-approve-forbidden');
    await approveServer('mcp-approve-forbidden', 'docs', { tools: [], readOnly: [] }, 'member').expect(403);
  }, TEST_TIMEOUT_MS);

  it('US-005 AC-14: another project\'s server is absent from the approval scope and answers the domain 404', async () => {
    const target = await createProject('mcp-approve-not-found', 'MAN');
    const owner = await createProject('mcp-approve-owner', 'MAO');
    await givenServer(owner.id, 'docs');

    const res = await approveServer('mcp-approve-not-found', 'docs', { tools: [], readOnly: [] }).expect(404);

    expect(res.body.message).toBe(sentence('en', 'mcpServerNotFound', 404));
    expect((await stored(owner.id, 'docs'))?.approvedTools).toEqual({});
    expect(await db.projectMcpServer.count({ where: { projectId: target.id } })).toBe(0);
  }, TEST_TIMEOUT_MS);

  /**
   * thread-mcp US-002: which transport a project MCP server speaks.
   *
   * `http` (streamable HTTP) is what every server is until an admin picks otherwise, and `sse` is the other
   * value. The transport is part of the endpoint — the same URL speaks a different protocol — so changing it
   * invalidates the approvals, read-only tools and pending tools gathered against the old one and stamps
   * `endpointChangedAt`, exactly as a url, header, token-header or token-scheme change does.
   */
  describe('thread-mcp US-002: the server transport', () => {
    it("AC-1: POST with transport 'sse' answers a server whose transport is sse", async () => {
      const project = await createProject('mcp-transport-sse', 'MTS');

      const res = await createServer('mcp-transport-sse', {
        serverId: 'docs', url: 'https://sse.example.com/mcp', transport: 'sse',
      }).expect(201);

      expect(data<ServerBody>(res)).toMatchObject({ serverId: 'docs', transport: 'sse' });
      expect((await stored(project.id, 'docs'))?.transport).toBe('sse');
    }, TEST_TIMEOUT_MS);

    it("AC-2: GET after creating an sse server lists it with transport 'sse'", async () => {
      const project = await createProject('mcp-transport-list', 'MTL');
      await createServer('mcp-transport-list', { serverId: 'alpha', url: 'https://alpha.example.com/mcp', transport: 'sse' })
        .expect(201);
      await createServer('mcp-transport-list', { serverId: 'beta', url: 'https://beta.example.com/mcp' }).expect(201);

      const res = await listServers('mcp-transport-list').expect(200);

      expect(data<ServerBody[]>(res).map(({ serverId, transport }) => ({ serverId, transport }))).toEqual([
        { serverId: 'alpha', transport: 'sse' },
        { serverId: 'beta', transport: 'http' },
      ]);
      expect((await stored(project.id, 'alpha'))?.transport).toBe('sse');
    }, TEST_TIMEOUT_MS);

    it('AC-3: POST without transport answers a server whose transport is http', async () => {
      const project = await createProject('mcp-transport-default', 'MTD');

      const res = await createServer('mcp-transport-default', { serverId: 'docs', url: 'https://mcp.example.com/mcp' })
        .expect(201);

      expect(data<ServerBody>(res).transport).toBe('http');
      expect((await stored(project.id, 'docs'))?.transport).toBe('http');
    }, TEST_TIMEOUT_MS);

    it("AC-4: POST with transport 'websocket' answers 400 and stores nothing", async () => {
      const project = await createProject('mcp-transport-unknown', 'MTU');

      const res = await createServer('mcp-transport-unknown', {
        serverId: 'docs', url: 'https://mcp.example.com/mcp', transport: 'websocket',
      }).expect(400);

      expect(res.body.message).toBe('Must be one of the allowed values');
      expect(await db.projectMcpServer.count({ where: { projectId: project.id } })).toBe(0);
    }, TEST_TIMEOUT_MS);

    it('AC-5: PATCH changing the transport from http to sse answers approvedTools deep-equal to {}', async () => {
      const project = await createProject('mcp-transport-invalidate', 'MTI');
      await givenServer(project.id);
      await initializedToolState(project.id);
      expect((await stored(project.id, 'docs'))?.approvedTools).toEqual({ old: 'ffffffffffffffff' });

      const res = await patchServer('mcp-transport-invalidate', 'docs', { transport: 'sse' }).expect(200);

      expect(data<ServerBody>(res)).toMatchObject({ transport: 'sse', approvedTools: {}, readOnlyTools: [], pendingTools: [] });
      expect((await stored(project.id, 'docs'))?.approvedTools).toEqual({});
      expect((await stored(project.id, 'docs'))?.transport).toBe('sse');
    }, TEST_TIMEOUT_MS);

    it('AC-6: the same transport-changing PATCH answers a non-null endpointChangedAt', async () => {
      const project = await createProject('mcp-transport-marker', 'MTK');
      await givenServer(project.id);
      await initializedToolState(project.id);

      const res = await patchServer('mcp-transport-marker', 'docs', { transport: 'sse' }).expect(200);

      expect(data<ServerBody>(res).endpointChangedAt).toEqual(expect.any(String));
      expect((await stored(project.id, 'docs'))?.endpointChangedAt).toBeInstanceOf(Date);
    }, TEST_TIMEOUT_MS);

    it('AC-7: PATCH sending transport http for a server already on http leaves its approvedTools unchanged', async () => {
      const project = await createProject('mcp-transport-same', 'MTSA');
      await givenServer(project.id);
      await initializedToolState(project.id);

      const res = await patchServer('mcp-transport-same', 'docs', { transport: 'http' }).expect(200);

      expect(data<ServerBody>(res)).toMatchObject({ transport: 'http', approvedTools: { old: 'ffffffffffffffff' }, readOnlyTools: ['old'] });
      const row = await stored(project.id, 'docs');
      expect(row?.approvedTools).toEqual({ old: 'ffffffffffffffff' });
      expect(row?.pendingTools).toHaveLength(2);
      // A transport that did not change is not an endpoint change, so nothing is stamped.
      expect(row?.endpointChangedAt).toBeNull();
    }, TEST_TIMEOUT_MS);
  });

  describe('US-005 OAuth endpoint invalidation and status', () => {
    it('AC-1: changing oauthClientId clears the approved tool map', async () => {
      const project = await createProject('mcp-us5-ac1', 'USA');
      const oauth = await givenOAuthServer(project.id);
      await db.projectMcpServer.update({ where: { id: oauth.id }, data: { approvedTools: { old: 'ffffffffffffffff' } } });
      const response = await patchServer(project.slug, 'docs', { oauthClientId: 'client-2' }).expect(200);
      expect(data<ServerBody>(response).approvedTools).toEqual({});
      expect((await stored(project.id, 'docs'))?.approvedTools).toEqual({});
    }, TEST_TIMEOUT_MS);

    it('AC-2: changing oauthClientId stamps endpointChangedAt in the response and row', async () => {
      const project = await createProject('mcp-us5-ac2', 'USB');
      await givenOAuthServer(project.id);
      const response = await patchServer(project.slug, 'docs', { oauthClientId: 'client-2' }).expect(200);
      expect(data<ServerBody>(response).endpointChangedAt).not.toBeNull();
      expect((await stored(project.id, 'docs'))?.endpointChangedAt).toBeInstanceOf(Date);
    }, TEST_TIMEOUT_MS);

    it('AC-3: switching static auth to OAuth stamps endpointChangedAt', async () => {
      const project = await createProject('mcp-us5-ac3', 'USC');
      await givenServer(project.id);
      const response = await patchServer(project.slug, 'docs', { authKind: 'oauth', oauthGrant: 'authorization_code' }).expect(200);
      expect(data<ServerBody>(response).endpointChangedAt).not.toBeNull();
      expect(data<ServerBody>(response).authKind).toBe('oauth');
    }, TEST_TIMEOUT_MS);

    it('AC-4 and AC-5: changing oauthScope resets the connected session and clears tokens with endpoint_changed', async () => {
      const project = await createProject('mcp-us5-ac45', 'USD');
      const oauth = await givenOAuthServer(project.id);
      await givenSession(oauth.id, { encryptedEntry: 'entry', encryptedAccessToken: 'token', accessTokenFingerprint: '0123456789ab' });
      const response = await patchServer(project.slug, 'docs', { oauthScope: 'new-scope' }).expect(200);
      const session = await db.projectMcpOAuthSession.findUniqueOrThrow({ where: { serverRowId: oauth.id } });
      expect(session).toMatchObject({ status: 'sign_in_required', lastError: 'endpoint_changed', encryptedEntry: null, encryptedAccessToken: null, accessTokenFingerprint: null });
      expect(data<ServerBody>(response).endpointChangedAt).not.toBeNull();
    }, TEST_TIMEOUT_MS);

    it('AC-6: changing url deletes pending sign-ins for that server', async () => {
      const project = await createProject('mcp-us5-ac6', 'USE');
      const oauth = await givenOAuthServer(project.id);
      await db.projectMcpOAuthPending.create({ data: { state: 'pending-ac6', serverRowId: oauth.id, projectId: project.id, startedById: 'starter', encryptedPending: 'sealed', expiresAt: new Date(Date.now() + 60_000) } });
      await patchServer(project.slug, 'docs', { url: 'https://new-mcp.example.com/mcp' }).expect(200);
      expect(await db.projectMcpOAuthPending.findMany({ where: { serverRowId: oauth.id } })).toEqual([]);
    }, TEST_TIMEOUT_MS);

    it('AC-7: changing only timeoutMs preserves a connected session', async () => {
      const project = await createProject('mcp-us5-ac7', 'USF');
      const oauth = await givenOAuthServer(project.id);
      await givenSession(oauth.id);
      await patchServer(project.slug, 'docs', { timeoutMs: 30_000 }).expect(200);
      expect(await db.projectMcpOAuthSession.findUniqueOrThrow({ where: { serverRowId: oauth.id } })).toMatchObject({ status: 'connected', lastError: null });
    }, TEST_TIMEOUT_MS);

    it('AC-8: list includes connected status, connector name, and ISO connection time', async () => {
      const project = await createProject('mcp-us5-ac8', 'USG');
      const oauth = await givenOAuthServer(project.id);
      const user = await db.user.findUniqueOrThrow({ where: { email: 'root@koda.test' } });
      const connectedAt = new Date('2026-12-01T00:00:00.000Z');
      await givenSession(oauth.id, { connectedById: user.id, connectedAt });
      const listed = data<ServerBody[]>(await listServers(project.slug).expect(200));
      expect(listed.find(({ serverId }) => serverId === 'docs')?.oauthStatus).toEqual({ state: 'connected', connectedByName: 'Root', connectedAt: connectedAt.toISOString(), lastError: null });
    }, TEST_TIMEOUT_MS);

    it('AC-9: an OAuth server without a session lists not_connected with null details', async () => {
      const project = await createProject('mcp-us5-ac9', 'USH');
      await givenOAuthServer(project.id);
      const listed = data<ServerBody[]>(await listServers(project.slug).expect(200));
      expect(listed.find(({ serverId }) => serverId === 'docs')?.oauthStatus).toEqual({ state: 'not_connected', connectedByName: null, connectedAt: null, lastError: null });
    }, TEST_TIMEOUT_MS);

    it('AC-11: list exposes sign_in_required and the last error', async () => {
      const project = await createProject('mcp-us5-ac11', 'USI');
      const oauth = await givenOAuthServer(project.id);
      await givenSession(oauth.id, { status: 'sign_in_required', lastError: 'refresh_refused' });
      const listed = data<ServerBody[]>(await listServers(project.slug).expect(200));
      expect(listed.find(({ serverId }) => serverId === 'docs')?.oauthStatus).toMatchObject({ state: 'sign_in_required', lastError: 'refresh_refused' });
    }, TEST_TIMEOUT_MS);

    it('AC-12: an audit failure rolls back both session reset and pending deletion', async () => {
      const project = await createProject('mcp-us5-ac12', 'USJ');
      const oauth = await givenOAuthServer(project.id);
      await givenSession(oauth.id, { encryptedEntry: 'entry', encryptedAccessToken: 'token', accessTokenFingerprint: '0123456789ab' });
      await db.projectMcpOAuthPending.create({ data: { state: 'pending-ac12', serverRowId: oauth.id, projectId: project.id, startedById: 'starter', encryptedPending: 'sealed', expiresAt: new Date(Date.now() + 60_000) } });
      const beforeSession = await db.projectMcpOAuthSession.findUniqueOrThrow({ where: { serverRowId: oauth.id } });
      const beforePending = await db.projectMcpOAuthPending.findMany({ where: { serverRowId: oauth.id } });
      const audit = app.get(AuditRecorder);
      const record = vi.spyOn(audit, 'record').mockRejectedValueOnce(new Error('forced audit failure'));
      try {
        await patchServer(project.slug, 'docs', { url: 'https://rollback.example.com/mcp' }).expect(500);
      } finally {
        record.mockRestore();
      }
      expect(await db.projectMcpOAuthSession.findUniqueOrThrow({ where: { serverRowId: oauth.id } })).toEqual(beforeSession);
      expect(await db.projectMcpOAuthPending.findMany({ where: { serverRowId: oauth.id } })).toEqual(beforePending);
      expect((await stored(project.id, 'docs'))?.url).toBe('https://mcp.example.com/mcp');
    }, TEST_TIMEOUT_MS);
  });
});
