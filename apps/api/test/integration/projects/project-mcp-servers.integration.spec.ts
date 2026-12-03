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
import { ProjectMcpService } from '../../../src/projects/mcp/project-mcp.service';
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
  tokenScheme: string;
  allowedTools: string[] | null;
  timeoutMs: number;
  enabled: boolean;
  instructions: string | null;
  approvedTools: Record<string, string>;
  readOnlyTools: string[];
  pendingTools: PendingMcpToolEntry[];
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
      tokenScheme: 'bearer',
      allowedTools: null,
      timeoutMs: 60_000,
      enabled: true,
      instructions: null,
      approvedTools: {},
      readOnlyTools: [],
      pendingTools: [],
      updatedAt: expect.any(String),
    });
    expect(await stored(project.id, 'docs')).toMatchObject({ url: 'https://mcp.example.com/mcp', enabled: true });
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

    await withTestActor({ type: 'SYSTEM', id: 'seed' }, () => service.replacePendingTools(project.id, 'docs', entries));

    expect((await stored(project.id, 'docs'))?.pendingTools).toEqual(entries);
  }, TEST_TIMEOUT_MS);

  it('AC-14: replacePendingTools for a server the project does not have writes nothing and does not throw', async () => {
    const project = await createProject('mcp-pending-absent', 'MPA');
    const entries: PendingMcpToolEntry[] = [
      { name: 'search', reason: 'absent-from-lock', schemaHash: '0123456789abcdef', description: 'Search the docs', at: '2026-12-23T09:00:00.000Z' },
    ];

    await expect(
      withTestActor({ type: 'SYSTEM', id: 'seed' }, () => service.replacePendingTools(project.id, 'docs', entries)),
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

    await withTestActor({ type: 'SYSTEM', id: 'seed' }, () => service.replacePendingTools(owner.id, 'docs', entries));

    expect((await stored(owner.id, 'docs'))?.pendingTools).toEqual(entries);
    expect((await stored(other.id, 'docs'))?.pendingTools).toEqual([]);
  }, TEST_TIMEOUT_MS);
});
