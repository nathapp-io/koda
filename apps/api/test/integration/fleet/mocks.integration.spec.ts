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
import { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { CallRef, MocksService, Published } from '../../../src/fleet/mocks/mocks.service';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp } from '../../helpers/http-app';
import { FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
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

  const call = (toolCallId: string): CallRef => ({ threadId, projectId: world.projectId, jobId: 'mocks-job', toolCallId });
  const actor = () => ({ type: 'USER' as const, id: world.ids.dev });
  const asDev = <T>(fn: () => Promise<T>) => withTestActor(actor(), fn);
  const publish = (toolCallId: string, input: { title: string; html: string; mockId?: string }): Promise<Published> =>
    asDev(() => svc.publish(actor(), call(toolCallId), input));

  beforeAll(async () => {
    savedArtifactDir = process.env.FLEET_ARTIFACT_DIR;
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-mocks-'));
    process.env.FLEET_ARTIFACT_DIR = artifactDir;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false, listen: false });
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(app.getHttpServer(), prisma);
    svc = app.get(MocksService, { strict: false });
  }, 120_000);

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      if (savedArtifactDir === undefined) delete process.env.FLEET_ARTIFACT_DIR;
      else process.env.FLEET_ARTIFACT_DIR = savedArtifactDir;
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
    expect((await asDev(() => svc.readHtml(world.projectId, mockId))).html).toBe(HTML);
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
    expect((await asDev(() => svc.readHtml(world.projectId, results[0].mockId))).html).toBe(HTML);
  });

  it('edits a stored mock, lists it, and audits each stored version', async () => {
    const { mockId } = await publish('e1', { title: 'Edited', html: HTML });

    await asDev(() => svc.edit(actor(), call('e2'), { mockId, edits: [{ oldText: 'one', newText: 'two' }] }));

    const listed = await asDev(() => svc.listForThread(world.projectId, threadId));
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: mockId, latestVersion: 2, ticketId: null });
    expect(listed[0].versions.map((v) => v.version)).toEqual([2, 1]);
    expect((await asDev(() => svc.readHtml(world.projectId, mockId))).html).toBe(HTML.replace('one', 'two'));
    expect(await prisma.auditEntry.count({ where: { resourceId: mockId, key: 'mock.create' } })).toBe(2);
  });
});
