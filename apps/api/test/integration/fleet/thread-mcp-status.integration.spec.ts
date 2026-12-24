import { canRunDbTests } from '../../helpers/test-environment';
/**
 * thread-mcp US-008 — `mcp_status` ingest: the session's MCP status and the project servers' pending tools (PG).
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/thread-mcp-status.integration.spec.ts
 */
import request from 'supertest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NathApplication } from '@nathapp/nestjs-app';
import { Prisma, PrismaClient } from '../../../src/generated/prisma/client';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp } from '../../helpers/http-app';
import { enrollRunner, FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { putThreadLines, seedThreadJobFor, ThreadJobSeed } from '../../helpers/thread-fixtures';
import { LogStore, LOG_STORE, logKey } from '../../../src/fleet/logs/log-store';
import { ThreadIngestor } from '../../../src/fleet/threads/ingest/thread-ingestor';
import { ThreadEventBus } from '../../../src/live/thread-event-bus';
import { expectGuardActive, fixtureDb, withTestActor } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const ENV = ['FLEET_ARTIFACT_DIR', 'FLEET_THREADS_ENABLED'] as const;

const AT = '2026-10-14T01:00:00.000Z';
const HASH = '0123456789abcdef';
const OTHER_HASH = 'fedcba9876543210';
/** A project server id no test seeds: withholding for it changes no row. */
const UNSEEDED = 'unregistered-docs';

describeIntegration('fleet thread mcp_status ingest (PG, US-008)', () => {
  let app: NathApplication;
  let artifactDir: string | undefined;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let runner: { runnerId: string; apiKey: string };
  let serviceSeq = 0;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of ENV) saved[key] = process.env[key];
    process.env.FLEET_THREADS_ENABLED = 'true';
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-thread-mcp-status-'));
    process.env.FLEET_ARTIFACT_DIR = artifactDir;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    runner = await enrollRunner(server, world.tokens.root, 'mcp-status-runner');
    await prisma.runner.update({ where: { id: runner.runnerId }, data: { protocolVersion: 4, lastSeenAt: new Date(), enabled: true, capacity: 1 } });
  });
  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      for (const key of ENV) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      if (artifactDir) rmSync(artifactDir, { recursive: true, force: true });
    }
  });

  /** A stream target: a job id and the key of the runner that holds it. */
  interface StreamTarget { jobId: string; runnerKey: string }

  /** A fresh thread and RUNNING THREAD job held by the shared runner at lease epoch 1. */
  const fresh = (name: string, resume = false): Promise<ThreadJobSeed> =>
    seedThreadJobFor(prisma, world, runner, { feature: name, resume });
  /** PUTs lines to a job's `thread` stream at `offset`, through the runner's fence and the post-append hook. */
  const put = (target: StreamTarget, lines: object[], offset = 0) =>
    putThreadLines(server, target.runnerKey, { id: target.jobId }, lines.map((line) => JSON.stringify(line)), offset);
  /**
   * Appends already-persisted bytes for an attempt without the upload route: the ruling's replay path. The fold then
   * runs through `ThreadIngestor.catchUp`, which is what a boot catch-up and the append hook both call.
   */
  const stage = async (jobId: string, lines: object[], epoch = 1): Promise<void> => {
    const key = logKey(jobId, epoch, 'thread');
    const store = app.get<LogStore>(LOG_STORE);
    const body = Buffer.from(lines.map((line) => `${JSON.stringify(line)}\n`).join(''), 'utf8');
    await store.withLock(key, async () => { await store.append(key, await store.size(key), body); });
  };
  const catchUp = (jobId: string, epoch = 1) =>
    withTestActor({ type: 'SYSTEM', id: 'thread' }, () => app.get(ThreadIngestor).catchUp(jobId, epoch));
  const session = async (threadId: string): Promise<Record<string, unknown> | null> =>
    (await prisma.chatThread.findUniqueOrThrow({ where: { id: threadId }, select: { session: true } })).session as unknown as Record<string, unknown> | null;
  /** A project server on the thread's project, with a fresh id per test so the shared project cannot collide. */
  const mcpServer = (over: { approvedTools?: Record<string, string> } = {}) => {
    const serverId = `docs-${++serviceSeq}`;
    return prisma.projectMcpServer.create({ data: { projectId: world.projectId, serverId, url: 'https://docs.example/mcp', ...over } });
  };
  const row = (serverId: string, projectId = world.projectId) =>
    prisma.projectMcpServer.findUniqueOrThrow({ where: { projectId_serverId: { projectId, serverId } } });
  const pending = async (serverId: string, projectId = world.projectId): Promise<unknown> => (await row(serverId, projectId)).pendingTools;
  /**
   * A later THREAD attempt for the same thread. The first attempt is finished first: one active job per
   * `(repoId, feature)` is a partial unique index, and the point of the second job is that the thread's stored session
   * still belongs to the first one.
   */
  const laterJob = async (s: ThreadJobSeed): Promise<StreamTarget> => {
    await prisma.fleetJob.update({ where: { id: s.jobId }, data: { state: 'COMPLETED', finishedAt: new Date() } });
    const thread = await prisma.chatThread.findUniqueOrThrow({ where: { id: s.threadId } });
    const job = await prisma.fleetJob.create({ data: {
      projectId: thread.projectId, repoId: thread.repoId ?? world.repoId, ref: 'trunk', command: 'THREAD',
      feature: `thread-${thread.id}`, profiles: [], selectorLabels: [], maxCostUsd: new Prisma.Decimal(5),
      requestedById: world.ids.dev, state: 'RUNNING', runnerId: s.runnerId, leaseEpoch: 1, firstStartedAt: new Date(), threadId: thread.id,
    } });
    await prisma.fleetThreadTurn.create({ data: {
      jobId: job.id, threadId: thread.id, action: 'SESSION', instructions: 'go', backend: { kind: 'native', model: 'm1' }, skills: [], resume: false,
    } });
    return { jobId: job.id, runnerKey: s.runnerKey };
  };
  const started = (over: Record<string, unknown> = {}) => ({
    type: 'session_started', at: AT, resumed: false, backend: { kind: 'native' }, skillShas: [], ...over,
  });
  const statusLine = (over: Record<string, unknown> = {}) => ({
    type: 'mcp_status',
    at: AT,
    servers: [{ id: 'docs', source: 'project', transport: 'http', state: 'attached' }],
    withheld: [],
    ...over,
  });
  const withheld = (serverId: string, over: Record<string, unknown> = {}) => ({
    serverId, source: 'project', name: 'search', reason: 'absent-from-lock', schemaHash: HASH, description: 'Search the docs', ...over,
  });
  const pendingEntry = (over: Record<string, unknown> = {}) => ({
    name: 'search', reason: 'absent-from-lock', schemaHash: HASH, description: 'Search the docs', at: AT, ...over,
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('US-008 AC-6: ingesting an mcp_status line for the job that owns the live session stores it on session.mcp', async () => {
    const s = await fresh('mcp-ac6');
    const line = statusLine({ withheld: [withheld(UNSEEDED)] });

    await put(s, [started(), line]);

    expect((await session(s.threadId))?.mcp).toEqual({ servers: line.servers, withheld: line.withheld });
  });

  it('US-008 AC-7: GET thread answers the folded status under session.mcp', async () => {
    const s = await fresh('mcp-ac7');
    const line = statusLine({
      withheldOmitted: 2,
      servers: [
        { id: 'docs', source: 'project', transport: 'http', state: 'attached' },
        { id: 'repo-tools', source: 'repo', transport: 'stdio', state: 'dropped', reason: 'not in the repository lock' },
      ],
      withheld: [withheld(UNSEEDED)],
    });
    await put(s, [started(), line]);

    const res = await request(server).get(`/api/projects/web/threads/${s.threadId}`)
      .set('Authorization', `Bearer ${world.tokens.viewer}`).expect(200);

    expect((res.body.data as { session: { mcp: unknown } }).session.mcp)
      .toEqual({ servers: line.servers, withheld: line.withheld, withheldOmitted: 2 });
  });

  it('US-008 AC-8: leaves session.mcp unchanged for a job that does not own the stored session, and for a stale attempt', async () => {
    const other = await fresh('mcp-ac8-other-job');
    const first = statusLine({ servers: [{ id: 'first', source: 'project', transport: 'http', state: 'attached' }] });
    await put(other, [started(), first]);
    const later = await laterJob(other);
    await put(later, [statusLine({ servers: [{ id: 'second', source: 'project', transport: 'http', state: 'attached' }] })]);

    expect((await session(other.threadId))?.mcp).toEqual({ servers: first.servers, withheld: [] });

    const replay = await fresh('mcp-ac8-stale');
    const live = statusLine({ servers: [{ id: 'live', source: 'project', transport: 'http', state: 'attached' }] });
    await put(replay, [started(), live]);
    await stage(replay.jobId, [statusLine({ servers: [{ id: 'stale', source: 'project', transport: 'http', state: 'attached' }] })]);
    // The attempt no longer holds the job: a requeue moved it to another lease epoch, so the staged bytes are a replay.
    await prisma.fleetJob.update({ where: { id: replay.jobId }, data: { leaseEpoch: 2 } });
    await catchUp(replay.jobId, 1);

    expect((await session(replay.threadId))?.mcp).toEqual({ servers: live.servers, withheld: [] });
  });

  it('US-008 AC-9: still sets the named project server pendingTools for another job\'s line, and for a stale attempt', async () => {
    const foreign = await mcpServer();
    const other = await fresh('mcp-ac9-other-job');
    await put(other, [started()]);
    const later = await laterJob(other);
    await put(later, [statusLine({ withheld: [withheld(foreign.serverId)] })]);

    expect(await pending(foreign.serverId)).toEqual([pendingEntry()]);

    const replay = await mcpServer();
    const stale = await fresh('mcp-ac9-stale');
    await put(stale, [started()]);
    await stage(stale.jobId, [statusLine({ withheld: [withheld(replay.serverId)] })]);
    await prisma.fleetJob.update({ where: { id: stale.jobId }, data: { leaseEpoch: 2 } });
    await catchUp(stale.jobId, 1);

    expect(await pending(replay.serverId)).toEqual([pendingEntry()]);
  });

  it('US-008 AC-10: a source project withheld entry sets that server pendingTools to the line\'s entry', async () => {
    const s = await fresh('mcp-ac10');
    const docs = await mcpServer();

    await put(s, [started(), statusLine({ withheld: [
      withheld(docs.serverId, { name: 'write_page', reason: 'schema-changed', schemaHash: OTHER_HASH, description: 'Write a page' }),
    ] })]);

    expect(await pending(docs.serverId)).toEqual([
      { name: 'write_page', reason: 'schema-changed', schemaHash: OTHER_HASH, description: 'Write a page', at: AT },
    ]);
  });

  it('US-008 AC-11: the same tool named twice stores one pending entry carrying the second schemaHash', async () => {
    const s = await fresh('mcp-ac11');
    const docs = await mcpServer();

    await put(s, [started(), statusLine({ withheld: [
      withheld(docs.serverId, { schemaHash: HASH }),
      withheld(docs.serverId, { schemaHash: OTHER_HASH }),
    ] })]);

    expect(await pending(docs.serverId)).toEqual([pendingEntry({ schemaHash: OTHER_HASH })]);
  });

  it('US-008 AC-12: a tool already approved with the same hash is not stored as pending', async () => {
    const s = await fresh('mcp-ac12');
    const docs = await mcpServer({ approvedTools: { search: HASH } });
    // A stale discovery already on the row: the replacement clears it, and the approved name never enters.
    await prisma.projectMcpServer.update({ where: { id: docs.id }, data: { pendingTools: [
      { name: 'stale-tool', reason: 'absent-from-lock', schemaHash: OTHER_HASH, description: 'Stale', at: AT },
    ] } });

    await put(s, [started(), statusLine({ withheld: [withheld(docs.serverId, { schemaHash: HASH })] })]);

    expect(await pending(docs.serverId)).toEqual([]);
  });

  it('US-008 AC-12: a tool approved under a different hash stays pending, so a schema change is re-approvable', async () => {
    const s = await fresh('mcp-ac12-changed');
    const docs = await mcpServer({ approvedTools: { search: HASH } });

    await put(s, [started(), statusLine({ withheld: [
      withheld(docs.serverId, { name: 'search', reason: 'schema-changed', schemaHash: OTHER_HASH }),
    ] })]);

    expect(await pending(docs.serverId)).toEqual([pendingEntry({ reason: 'schema-changed', schemaHash: OTHER_HASH })]);
  });

  it('US-008 AC-13: a line with only source repo withheld entries changes no ProjectMcpServer row', async () => {
    const s = await fresh('mcp-ac13');
    const docs = await mcpServer();
    const before = await row(docs.serverId);
    const line = statusLine({ withheld: [
      withheld(docs.serverId, { source: 'repo' }),
      withheld('repo-tools', { source: 'repo', name: 'read_file' }),
    ] });

    await put(s, [started(), line]);

    // The line was parsed and folded (the session keeps its status); only the project rows stayed untouched.
    expect((await session(s.threadId))?.mcp).toEqual({ servers: line.servers, withheld: line.withheld });
    const after = await row(docs.serverId);
    expect(after.pendingTools).toEqual([]);
    expect(after.updatedAt).toEqual(before.updatedAt);
  });

  it('US-008 AC-14: a serverId the thread\'s project does not have changes no ProjectMcpServer row', async () => {
    const s = await fresh('mcp-ac14');
    const docs = await mcpServer();
    // The same name in another project: the fold is scoped to the thread's project, so this row must not move.
    const otherProject = await prisma.project.create({ data: { name: 'mcp-ac14-other', slug: 'mcp-ac14-other', key: 'MCP14' } });
    const foreign = await prisma.projectMcpServer.create({ data: {
      projectId: otherProject.id, serverId: docs.serverId, url: 'https://foreign.example/mcp',
    } });
    const before = await row(docs.serverId);
    const line = statusLine({ withheld: [
      withheld('no-such-server'),
      withheld('also-missing', { name: 'write' }),
    ] });

    await put(s, [started(), line]);

    // The line was parsed and folded (the session keeps its status); the unknown names changed no row.
    expect((await session(s.threadId))?.mcp).toEqual({ servers: line.servers, withheld: line.withheld });
    expect(await pending(foreign.serverId, otherProject.id)).toEqual([]);
    const after = await row(docs.serverId);
    expect(after.pendingTools).toEqual([]);
    expect(after.updatedAt).toEqual(before.updatedAt);
  });

  const catalogLine = (serverId: string, resources: object[] = [{ uri: `docs://${serverId}`, name: serverId }], prompts: object[] = []) => ({
    type: 'mcp_catalog', at: AT, serverId, resources, prompts,
  });
  const catalogOf = async (threadId: string): Promise<Record<string, unknown> | undefined> =>
    (await session(threadId))?.mcpCatalog as Record<string, unknown> | undefined;
  const seedCatalog = async (threadId: string, serverId = 'docs') => {
    const current = await session(threadId);
    if (!current) throw new Error(`missing test session ${threadId}`);
    await prisma.chatThread.update({ where: { id: threadId }, data: { session: {
      ...current, mcpCatalog: { [serverId]: { at: AT, resources: [{ uri: 'docs://existing', name: 'Existing' }], prompts: [] } },
    } } });
    expect(await catalogOf(threadId)).toHaveProperty(serverId);
  };

  it('US-005 AC-1: folds a current job catalog onto its session', async () => {
    const s = await fresh('mcp-catalog-ac1');
    const line = catalogLine('docs', [{ uri: 'docs://guide', name: 'Guide' }], [{ name: 'review', arguments: [] }]);
    await put(s, [started(), line]);
    expect((await catalogOf(s.threadId))?.docs).toEqual({ at: AT, resources: line.resources, prompts: line.prompts });
  });

  it('US-005 AC-2: keeps catalogs for multiple servers', async () => {
    const s = await fresh('mcp-catalog-ac2');
    await put(s, [started(), catalogLine('docs'), catalogLine('tracker')]);
    expect(Object.keys((await catalogOf(s.threadId)) ?? {}).sort()).toEqual(['docs', 'tracker']);
  });

  it('US-005 AC-3: replaces a server catalog with its latest line', async () => {
    const s = await fresh('mcp-catalog-ac3');
    await put(s, [started(), catalogLine('docs', [{ uri: 'docs://old', name: 'Old' }]), catalogLine('docs', [{ uri: 'docs://new', name: 'New' }])]);
    expect((await catalogOf(s.threadId))?.docs).toMatchObject({ resources: [{ uri: 'docs://new', name: 'New' }] });
  });

  it('US-005 AC-4: ignores catalog lines from stale lease attempts', async () => {
    const s = await fresh('mcp-catalog-ac4');
    await put(s, [started()]);
    await seedCatalog(s.threadId);
    const before = await catalogOf(s.threadId);
    await stage(s.jobId, [catalogLine('other')]);
    await prisma.fleetJob.update({ where: { id: s.jobId }, data: { leaseEpoch: 2 } });
    await catchUp(s.jobId, 1);
    expect(await catalogOf(s.threadId)).toEqual(before);
  });

  it('US-005 AC-5: a new job session_started clears the previous catalog', async () => {
    const s = await fresh('mcp-catalog-ac5');
    await put(s, [started(), catalogLine('docs')]);
    await seedCatalog(s.threadId);
    const later = await laterJob(s);
    await put(later, [started()]);
    expect(await catalogOf(s.threadId)).toBeUndefined();
  });

  it('US-005 AC-6: a same-job close preserves the catalog', async () => {
    const s = await fresh('mcp-catalog-ac6');
    await put(s, [started(), catalogLine('docs')]);
    await seedCatalog(s.threadId);
    const before = await catalogOf(s.threadId);
    await put(s, [{ type: 'session_closed', at: AT, reason: 'done' }], Number((await prisma.fleetJobLog.findFirstOrThrow({ where: { jobId: s.jobId, stream: 'thread' } })).sizeBytes));
    expect(await catalogOf(s.threadId)).toEqual(before);
  });

  it('US-005 AC-7: caps a session at 50 distinct catalog servers, including inherited property names', async () => {
    const s = await fresh('mcp-catalog-ac7');
    await put(s, [started(), ...Array.from({ length: 50 }, (_, index) => catalogLine(`server-${index}`)), catalogLine('constructor')]);
    const catalog = (await catalogOf(s.threadId)) ?? {};
    expect(Object.keys(catalog)).toHaveLength(50);
    expect(Object.hasOwn(catalog, 'constructor')).toBe(false);
  });

  it('US-005 handles unpaired surrogates in catalog fields without stalling ingestion', async () => {
    const s = await fresh('mcp-catalog-unicode');
    const malformed = `bad-\uD800-value`;
    await expect(put(s, [started(), catalogLine(malformed,
      [{ uri: `docs://${malformed}`, name: malformed, description: malformed, mimeType: malformed }],
      [{ name: malformed, description: malformed, arguments: [{ name: malformed, description: malformed, required: true }] }],
    )])).resolves.toBeDefined();
    const entry = (await catalogOf(s.threadId))?.['bad-�-value'] as { resources: Array<Record<string, string>>; prompts: Array<Record<string, unknown>> };
    expect(entry.resources[0]).toEqual({ uri: 'docs://bad-�-value', name: 'bad-�-value', description: 'bad-�-value', mimeType: 'bad-�-value' });
    expect(entry.prompts[0]).toEqual({ name: 'bad-�-value', description: 'bad-�-value', arguments: [{ name: 'bad-�-value', description: 'bad-�-value', required: true }] });
    expect(await prisma.threadIngestCursor.findUniqueOrThrow({ where: { jobId_leaseEpoch: { jobId: s.jobId, leaseEpoch: 1 } } })).toMatchObject({ skippedLines: 0 });
  });

  it('US-005 AC-8: catalog fold emits one thread live event', async () => {
    const s = await fresh('mcp-catalog-ac8');
    await put(s, [started()]);
    const ingestor = app.get(ThreadIngestor) as unknown as { events: ThreadEventBus };
    const publish = vi.spyOn(ingestor.events, 'publish');
    await stage(s.jobId, [catalogLine('docs')]);
    await catchUp(s.jobId);
    expect(publish.mock.calls.filter(([event]) => event.type === 'thread' && event.threadId === s.threadId)).toHaveLength(1);
    publish.mockRestore();
  });

  it('US-005 AC-9: thread detail includes the folded catalog', async () => {
    const s = await fresh('mcp-catalog-ac9');
    await put(s, [started(), catalogLine('docs')]);
    const res = await request(server).get(`/api/projects/web/threads/${s.threadId}`).set('Authorization', `Bearer ${world.tokens.viewer}`).expect(200);
    expect((res.body.data as { session: { mcpCatalog: Record<string, unknown> } }).session.mcpCatalog.docs).toMatchObject({ at: AT });
  });

  it('US-005 AC-10: thread list omits the catalog without mutating the stored session', async () => {
    const s = await fresh('mcp-catalog-ac10');
    await put(s, [started(), catalogLine('docs')]);
    const res = await request(server).get('/api/projects/web/threads').set('Authorization', `Bearer ${world.tokens.viewer}`).expect(200);
    const item = (res.body.data as { items: Array<{ id: string; session: Record<string, unknown> }> }).items.find(({ id }) => id === s.threadId);
    expect(item?.session).not.toHaveProperty('mcpCatalog');
    expect(await catalogOf(s.threadId)).toHaveProperty('docs');
  });

  it('US-008 AC-15: a same-job session_closed keeps session.mcp and the session\'s other facts', async () => {
    const s = await fresh('mcp-ac15', true);
    const line = statusLine({ withheld: [withheld(UNSEEDED)] });
    const size = await put(s, [started({ stale: true }), line]);
    const before = await session(s.threadId);

    await put(s, [{ type: 'session_closed', at: '2026-10-14T02:00:00.000Z', reason: 'idle' }], size);
    const after = await session(s.threadId);

    expect(after?.mcp).toEqual({ servers: line.servers, withheld: line.withheld });
    const kept = ({ resumed, contextReset, kodaToolsUnavailableOn, projectCodeUnavailableOn, stale }: Record<string, unknown>) =>
      ({ resumed, contextReset, kodaToolsUnavailableOn, projectCodeUnavailableOn, stale });
    expect(kept(after ?? {})).toEqual(kept(before ?? {}));
    expect(after).toMatchObject({ state: 'closed', reason: 'idle' });
  });
});
