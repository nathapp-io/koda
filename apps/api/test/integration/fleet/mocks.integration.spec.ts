import { canRunDbTests } from '../../helpers/test-environment';
/**
 * mocks-core: `MocksService` against PostgreSQL and the local artifact store — the races only real row locks and
 * unique constraints decide, and the audit entry written with a stored version.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/mocks.integration.spec.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { MOCK_LIMITS } from '../../../src/fleet/mocks/mock-rules';
import { MockCommentsService } from '../../../src/fleet/mocks/mock-comments.service';
import { CallRef, MocksService, Published } from '../../../src/fleet/mocks/mocks.service';
import { MOCK_COMMENT_REPOSITORY, type MockCommentRepository } from '../../../src/fleet/mocks/mock-comment.repository';
import { MOCK_REPOSITORY, type MockRepository } from '../../../src/fleet/mocks/mock.repository';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data } from '../../helpers/http-app';
import { FleetHttpWorld, enrollRunner, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { ThreadJobSeed, seedThreadJobFor } from '../../helpers/thread-fixtures';
import { fixtureDb, withTestActor } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000 });

const HTML = '<!doctype html><html><body><p>one</p></body></html>';

describeIntegration('fleet mocks service (PG)', () => {
  let app: NathApplication;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let svc: MocksService;
  let threadId: string;
  let artifactDir: string;
  let savedArtifactDir: string | undefined;
  let savedThreadsEnabled: string | undefined;
  let job: ThreadJobSeed;

  const call = (toolCallId: string): CallRef => ({ threadId, projectId: world.projectId, jobId: 'mocks-job', toolCallId });
  const actor = () => ({ type: 'USER' as const, id: world.ids.dev });
  const asDev = <T>(fn: () => Promise<T>) => withTestActor(actor(), fn);
  const publish = (toolCallId: string, input: { title: string; html: string; mockId?: string }): Promise<Published> =>
    asDev(() => svc.publish(actor(), call(toolCallId), input));

  beforeAll(async () => {
    savedArtifactDir = process.env.FLEET_ARTIFACT_DIR;
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-mocks-'));
    process.env.FLEET_ARTIFACT_DIR = artifactDir;
    savedThreadsEnabled = process.env.FLEET_THREADS_ENABLED;
    process.env.FLEET_THREADS_ENABLED = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false, listen: false });
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(app.getHttpServer(), prisma);
    svc = app.get(MocksService, { strict: false });
    const runner = await enrollRunner(app.getHttpServer(), world.tokens.root, 'mocks-runner');
    await prisma.runner.update({ where: { id: runner.runnerId }, data: { protocolVersion: 4, enabled: true, lastSeenAt: new Date() } });
    job = await seedThreadJobFor(prisma, world, { runnerId: runner.runnerId, apiKey: runner.apiKey }, { feature: 'mocks' });
  }, 120_000);

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      if (savedArtifactDir === undefined) delete process.env.FLEET_ARTIFACT_DIR;
      else process.env.FLEET_ARTIFACT_DIR = savedArtifactDir;
      if (savedThreadsEnabled === undefined) delete process.env.FLEET_THREADS_ENABLED;
      else process.env.FLEET_THREADS_ENABLED = savedThreadsEnabled;
      rmSync(artifactDir, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    const thread = await prisma.chatThread.create({
      data: {
        projectId: world.projectId, kind: 'PROJECT', title: 'Mocks', createdById: world.ids.dev,
        backend: { kind: 'native', model: 'm1' }, skills: [],
      },
    });
    threadId = thread.id;
  });

  afterEach(async () => {
    await prisma.mock.deleteMany({});
  });

  it('two concurrent publishes of one mock get versions 2 and 3', async () => {
    const { mockId } = await publish('t0', { title: 'x', html: HTML });

    const [a, b] = await Promise.all([
      publish('t1', { title: 'x', html: HTML, mockId }),
      publish('t2', { title: 'x', html: HTML, mockId }),
    ]);

    expect([a.version, b.version].sort()).toEqual([2, 3]);
    expect((await asDev(() => svc.readHtml({ kind: 'project', projectId: world.projectId }, mockId))).html).toBe(HTML);
  });

  it('two concurrent new mocks of one title get two slugs', async () => {
    const results = await Promise.all([
      publish('s1', { title: 'Inbox row', html: HTML }),
      publish('s2', { title: 'Inbox row', html: HTML }),
    ]);

    expect(results.map((r) => r.slug).sort()).toEqual(['inbox-row', 'inbox-row-2']);
  });

  it('two concurrent runs of one tool call store one version', async () => {
    const results = await Promise.all([
      publish('same', { title: 'Once', html: HTML }),
      publish('same', { title: 'Once', html: HTML }),
    ]);

    expect(results.map((r) => r.replayed).sort()).toEqual([false, true]);
    expect(results[0].mockId).toBe(results[1].mockId);
    expect(await prisma.mockVersion.count({ where: { toolCallId: 'same' } })).toBe(1);
    expect(await prisma.mock.count({ where: { threadId } })).toBe(1);
    expect((await asDev(() => svc.readHtml({ kind: 'project', projectId: world.projectId }, results[0].mockId))).html).toBe(HTML);
  });

  it('lists the most recently updated mock first', async () => {
    const first = await publish('o1', { title: 'First', html: HTML });
    const second = await publish('o2', { title: 'Second', html: HTML });
    const ids = async () => (await asDev(() => svc.listForThread({ kind: 'project', projectId: world.projectId }, threadId))).map((m) => m.id);
    expect(await ids()).toEqual([second.mockId, first.mockId]);

    await publish('o3', { title: 'First', html: HTML, mockId: first.mockId });

    expect(await ids()).toEqual([first.mockId, second.mockId]);
  });

  it('edits a stored mock, lists it, and audits each stored version', async () => {
    const { mockId } = await publish('e1', { title: 'Edited', html: HTML });

    await asDev(() => svc.edit(actor(), call('e2'), { mockId, edits: [{ oldText: 'one', newText: 'two' }] }));

    const listed = await asDev(() => svc.listForThread({ kind: 'project', projectId: world.projectId }, threadId));
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: mockId, latestVersion: 2, ticketId: null });
    expect(listed[0].versions.map((v) => v.version)).toEqual([2, 1]);
    expect((await asDev(() => svc.readHtml({ kind: 'project', projectId: world.projectId }, mockId))).html).toBe(HTML.replace('one', 'two'));
    expect(await prisma.auditEntry.count({ where: { resourceId: mockId, key: 'mock.create' } })).toBe(2);
  });

  it('keeps the version a comment is being created on while a publish prunes', async () => {
    const { mockId } = await publish('p1', { title: 'Pruned', html: HTML });
    await prisma.mockVersion.createMany({
      data: Array.from({ length: MOCK_LIMITS.versionsKept - 1 }, (_, i) => ({
        mockId, version: i + 2, storageKey: `mocks/${mockId}/${i + 2}`, bytes: 1, sha256: 'x',
        createdByType: 'USER', createdById: world.ids.dev,
      })),
    });
    await prisma.mock.update({ where: { id: mockId }, data: { latestVersion: MOCK_LIMITS.versionsKept } });
    const mockRows = app.get<MockRepository>(MOCK_REPOSITORY, { strict: false });
    const commentRows = app.get<MockCommentRepository>(MOCK_COMMENT_REPOSITORY, { strict: false });
    const comments = app.get(MockCommentsService, { strict: false });
    const findUnexpired = mockRows.findUnexpired.bind(mockRows);
    const insert = commentRows.create.bind(commentRows);
    let inserted: () => void;
    const holding = new Promise<void>((resolve) => { inserted = resolve; });
    let commenting: Promise<unknown> = Promise.resolve();
    // The comment's transaction holds the mock's row lock, its row not yet committed, as pruning begins.
    const create = vi.spyOn(commentRows, 'create').mockImplementationOnce(async (row) => {
      const created = await insert(row);
      inserted();
      await new Promise((resolve) => setTimeout(resolve, 500));
      return created;
    });
    const read = vi.spyOn(mockRows, 'findUnexpired').mockImplementationOnce(async (id) => {
      commenting = asDev(() => comments.create(actor(), { kind: 'project', projectId: world.projectId }, mockId, { version: 1, body: 'Keep this one' }));
      await holding;
      return findUnexpired(id);
    });
    try {
      await publish('p51', { title: 'x', html: HTML, mockId });
      await commenting;
    } finally {
      create.mockRestore();
      read.mockRestore();
    }

    const expired = await prisma.mockVersion.findMany({ where: { mockId, expiredAt: { not: null } } });
    expect(expired.map((row) => row.version)).toEqual([2]);
    expect((await asDev(() => svc.readHtml({ kind: 'project', projectId: world.projectId }, mockId, 1))).html).toBe(HTML);
  });

  describe('through the runner tool route', () => {
    const callTool = (toolCallId: string, input: unknown) =>
      request(app.getHttpServer())
        .post(`/api/fleet/runner/jobs/${job.jobId}/tools/koda_publish_mock?leaseEpoch=1`)
        .set({ Authorization: `Bearer ${job.runnerKey}` })
        .send({ toolCallId, input });

    /** A document of exactly the size limit, filled with `unit`. */
    const fullSize = (unit: string): string => {
      const head = '<!doctype html>';
      return head + unit.repeat(MOCK_LIMITS.maxBytes).slice(0, MOCK_LIMITS.maxBytes - head.length);
    };

    // JSON escapes a quote and a newline to two bytes each, so the second body is about twice the document.
    it.each([
      ['plain text', 'a'],
      ['quotes and newlines', '"\n'],
    ])('stores a mock of the size limit made of %s', async (label, unit) => {
      const html = fullSize(unit);
      expect(Buffer.byteLength(html)).toBe(524_288);

      const res = await callTool(`size-${label}`, { title: 'Big', html }).expect(200);

      const result = data<{ content: string; isError: boolean }>(res);
      expect(result.isError).toBe(false);
      expect(result.content).toMatch(/^mock \S+ v1: big(-\d+)? \(524288 bytes\)$/);
    });

    it('stores a mock of the size limit whose JSON escapes to six bytes a character', async () => {
      const html = fullSize('\u0001');
      expect(Buffer.byteLength(html)).toBe(524_288);
      expect(JSON.stringify(html).length).toBeGreaterThan(3_000_000);

      const res = await callTool('size-escaped', { title: 'Escaped', html }).expect(200);

      const result = data<{ content: string; isError: boolean }>(res);
      expect(result.isError).toBe(false);
      expect(result.content).toMatch(/^mock \S+ v1: escaped \(524288 bytes\)$/);
    });

    it('answers a page to the agent and keeps none of it in the tool call record', async () => {
      const marker = 'MARKER-not-for-the-audit-row';
      const published = await callTool('marked', { title: 'Marked', html: `<!doctype html><p>${marker}</p>` }).expect(200);
      const mockId = data<{ content: string }>(published).content.split(' ')[1];

      const res = await request(app.getHttpServer())
        .post(`/api/fleet/runner/jobs/${job.jobId}/tools/koda_get_mock?leaseEpoch=1`)
        .set({ Authorization: `Bearer ${job.runnerKey}` })
        .send({ toolCallId: 'read-marked', input: { mockId } })
        .expect(200);

      expect(data<{ content: string }>(res).content).toContain(marker);
      const row = await prisma.assistantToolCall.findFirstOrThrow({ where: { jobId: job.jobId, toolCallId: 'read-marked' } });
      expect(row.content).toContain(`mock ${mockId} v1:`);
      expect(row.content).not.toContain(marker);
    });

    it('refuses a body over the route limit', async () => {
      await callTool('too-big', { title: 'Too big', html: 'a'.repeat(4_194_304) }).expect(413);
    });

    it('audits a tool publish on behalf of the person the thread belongs to', async () => {
      const res = await callTool('audited', { title: 'Audited', html: HTML }).expect(200);

      const mockId = data<{ content: string }>(res).content.split(' ')[1];
      const entry = await prisma.auditEntry.findFirstOrThrow({ where: { resourceId: mockId, key: 'mock.create' } });
      expect(entry).toMatchObject({ actorType: 'SYSTEM', actorId: 'assistant', onBehalfOfType: 'USER', onBehalfOfId: world.ids.dev });
    });
  });
});
