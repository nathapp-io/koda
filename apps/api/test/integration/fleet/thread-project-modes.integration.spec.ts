import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-grow-in-place US-008 — a PROJECT thread may use `ask` and `full` (PG): `POST /api/projects/:slug/threads`
 * in mode `ask` as a Developer whose fleet can host it (201), the 403 a REPO create in mode `full` answers for the
 * same principal, the 409 `threads.worktreesUnavailable` before anything is queued or written when the only runner
 * cannot drive worktrees, and `PATCH .../mode` on a PROJECT thread (200 with a worktree-capable runner, 409 without).
 *
 * Acceptance setup: app.get(FLEET_CFG).threadsEnabled = true, project `web` with member `dev` (DEVELOPER, which holds
 * `thread.mode.ask` and not `thread.mode.full`), and one protocol-4 runner advertising projectThreads, threadModes and
 * the native model `opencode-go/deepseek-v4.1-flash` — with `threadWorktrees` only where the case asks for it.
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/thread-project-modes.integration.spec.ts
 */
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { Prisma, PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { FLEET_CAPS, FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { FLEET_CFG, IFleetConfig } from '../../../src/config/fleet.config';
import { fixtureDb } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 20_000 });

const OFFERED = 'opencode-go/deepseek-v4.1-flash';
const WORKTREES_REFUSAL = "No enabled runner can manage this thread's worktrees, so this thread could never run";

describeIntegration('PROJECT threads use ask and full (PG, US-008)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let seq = 0;

  const cfg = () => app.get<IFleetConfig>(FLEET_CFG, { strict: false });
  const asDev = () => ({ Authorization: `Bearer ${world.tokens.dev}` });
  const url = '/api/projects/web/threads';
  const createProject = (body: Record<string, unknown> = {}) =>
    request(server).post(url).set(asDev()).send({ kind: 'PROJECT', title: `Project ${++seq}`, backend: { kind: 'native', model: OFFERED }, ...body });
  const createRepo = (body: Record<string, unknown> = {}) =>
    request(server).post(url).set(asDev()).send({ repoId: world.repoId, feature: `repo-${++seq}`, title: `Repo ${seq}`, backend: { kind: 'native', model: OFFERED }, ...body });
  const patchMode = (id: string, mode: string) => request(server).patch(`${url}/${id}/mode`).set(asDev()).send({ mode });

  /** One protocol-4 runner able to host a PROJECT thread; `threadWorktrees` is advertised only when asked for. */
  const threadRunner = (over: { threadWorktrees?: boolean } = {}) => prisma.runner.create({ data: {
    name: `project-mode-runner-${++seq}`, apiKeyHash: `project-mode-runner-hash-${seq}`, os: 'linux', arch: 'x64',
    labels: ['linux'], capacity: 1, protocolVersion: 4, daemonVersion: '0.1.0', bootId: `project-mode-boot-${seq}`,
    enabled: true, lastSeenAt: new Date(), createdById: world.ids.root,
    capabilities: {
      ...FLEET_CAPS,
      projectThreads: true,
      threadModes: true,
      ...(over.threadWorktrees === true ? { threadWorktrees: true } : {}),
      threadBackends: { native: [OFFERED], acp: [] },
    } as unknown as Prisma.InputJsonValue,
  } });
  const clearRunners = () => prisma.runner.deleteMany({ where: { name: { startsWith: 'project-mode-runner-' } } });

  /** A PROJECT thread owned by the developer and pinned to `runnerId`, in mode `read`. */
  const makeProjectThread = (runnerId: string) => prisma.chatThread.create({ data: {
    kind: 'PROJECT', projectId: world.projectId, repoId: null, baseRef: null, feature: null, specPath: null,
    title: 'Project mode thread', backend: { kind: 'native', model: OFFERED }, skills: [],
    createdById: world.ids.dev, createdByType: 'USER', mode: 'read', runnerId,
  } });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    cfg().threadsEnabled = true;
  }, 30_000);

  afterEach(async () => { await clearRunners(); resetThrottle(app); });
  afterAll(async () => { await app?.close(); });

  it('AC-5: creates a PROJECT thread in mode ask when a runner advertises threadModes and threadWorktrees', async () => {
    await threadRunner({ threadWorktrees: true });
    const created = data<{ id: string; kind: string; mode: string }>(await createProject({ mode: 'ask' }).expect(201));
    expect(created).toMatchObject({ kind: 'PROJECT', mode: 'ask' });
    expect(await prisma.chatThread.findUniqueOrThrow({ where: { id: created.id } })).toMatchObject({ kind: 'PROJECT', mode: 'ask' });
  });

  it('AC-6: a PROJECT create in mode full answers the same 403 a REPO create in mode full answers', async () => {
    await threadRunner({ threadWorktrees: true });
    // `dev` is a developer: it holds thread.mode.ask and not thread.mode.full.
    const repo = await createRepo({ mode: 'full' }).expect(403);
    const project = await createProject({ mode: 'full' }).expect(403);
    expect(project.status).toBe(repo.status);
    expect(project.body).toEqual(repo.body);
    expect(await prisma.chatThread.count({ where: { projectId: world.projectId, mode: 'full' } })).toBe(0);
  });

  it('AC-7: refuses a PROJECT create in mode ask when the only runner lacks threadWorktrees, writing no thread', async () => {
    await threadRunner();
    const before = await prisma.chatThread.count({ where: { projectId: world.projectId } });
    const res = await createProject({ mode: 'ask' }).expect(409);
    expect(res.body.message).toBe(WORKTREES_REFUSAL);
    expect(await prisma.chatThread.count({ where: { projectId: world.projectId } })).toBe(before);
  });

  it('AC-8: PATCH mode ask on a PROJECT thread whose runner advertises threadModes and threadWorktrees answers 200', async () => {
    const runner = await threadRunner({ threadWorktrees: true });
    const row = await makeProjectThread(runner.id);
    expect(data(await patchMode(row.id, 'ask').expect(200))).toMatchObject({ kind: 'PROJECT', mode: 'ask' });
    expect((await prisma.chatThread.findUniqueOrThrow({ where: { id: row.id } })).mode).toBe('ask');
  });

  it('AC-9: the same PATCH on a PROJECT thread whose runner lacks threadWorktrees answers 409 and the mode stays read', async () => {
    const runner = await threadRunner();
    const row = await makeProjectThread(runner.id);
    const res = await patchMode(row.id, 'ask').expect(409);
    expect(res.body.message).toBe(WORKTREES_REFUSAL);
    expect((await prisma.chatThread.findUniqueOrThrow({ where: { id: row.id } })).mode).toBe('read');
  });
});
