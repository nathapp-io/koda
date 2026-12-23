import { canRunDbTests } from '../../helpers/test-environment';
/**
 * mock-publish: a thread's approved mock set against PostgreSQL — which versions it holds, and how each worktree of
 * the thread stands against it over real HTTP.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/mock-publish-set.integration.spec.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { MockManageService } from '../../../src/fleet/mocks/mock-manage.service';
import { EMPTY_MOCK_SET_SHA256 } from '../../../src/fleet/mocks/mock-set';
import { MocksService, type Published } from '../../../src/fleet/mocks/mocks.service';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data } from '../../helpers/http-app';
import { FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { fixtureDb, withTestActor } from '../../helpers/action-context';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000 });

const page = (text: string) => `<!doctype html><html><body><p>${text}</p></body></html>`;

interface WorktreeBody { id: string; mocksAhead: boolean; unpublished: boolean; mockSkipReason: string | null }
interface ThreadBody { id: string; worktrees: WorktreeBody[] }

describeIntegration('fleet mock publish set (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let svc: MocksService;
  let manage: MockManageService;
  let secondRepoId: string;
  let threadId: string;
  let artifactDir: string;
  let savedArtifactDir: string | undefined;
  let calls = 0;
  let threads = 0;

  const actor = () => ({ type: 'USER' as const, id: world.ids.dev });
  const asDev = <T>(fn: () => Promise<T>) => withTestActor(actor(), fn);
  const auth = () => ({ Authorization: `Bearer ${world.tokens.dev}` });
  const publish = (title: string, html: string, mockId?: string): Promise<Published> =>
    asDev(() => svc.publish(
      actor(),
      { threadId, projectId: world.projectId, jobId: 'set-job', toolCallId: `call-${++calls}` },
      { title, html, mockId },
    ));
  const approve = (mockId: string, version: number) =>
    asDev(() => manage.approve(actor(), world.projectId, mockId, version, false));

  const detail = async (): Promise<WorktreeBody[]> =>
    data<ThreadBody>(await request(server).get(`/api/projects/web/threads/${threadId}`).set(auth()).expect(200)).worktrees;
  const listed = async (): Promise<WorktreeBody[]> => {
    const res = await request(server).get('/api/projects/web/threads').set(auth()).expect(200);
    return data<{ items: ThreadBody[] }>(res).items.find((item) => item.id === threadId)?.worktrees ?? [];
  };
  const markPublished = async () => {
    const { sha256 } = await svc.publishSet(threadId);
    await prisma.threadWorktree.updateMany({ where: { threadId }, data: { publishedMockSetSha256: sha256 } });
  };
  const flags = (rows: WorktreeBody[]) => rows.map((row) => [row.mocksAhead, row.unpublished]);
  const AHEAD = [[true, true], [true, true]];
  const LEVEL = [[false, false], [false, false]];

  beforeAll(async () => {
    savedArtifactDir = process.env.FLEET_ARTIFACT_DIR;
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-mock-set-'));
    process.env.FLEET_ARTIFACT_DIR = artifactDir;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    secondRepoId = (await prisma.fleetRepo.create({
      data: {
        projectId: world.projectId, provider: 'github', owner: 'acme', name: 'lib', defaultBranch: 'trunk',
        githubInstallationId: BigInt(77), createdById: world.ids.root,
      },
    })).id;
    svc = app.get(MocksService, { strict: false });
    manage = app.get(MockManageService, { strict: false });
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
    const feature = `mock-set-${++threads}`;
    const worktree = (repoId: string) => ({
      repoId, feature, baseRef: 'trunk', specPath: `.nax/features/${feature}/spec.md`,
    });
    const thread = await prisma.chatThread.create({
      data: {
        projectId: world.projectId, kind: 'PROJECT', title: 'Set', createdById: world.ids.dev,
        backend: { kind: 'native', model: 'm1' }, skills: [],
        worktrees: { create: [worktree(world.repoId), worktree(secondRepoId)] },
      },
    });
    threadId = thread.id;
  });

  it('holds only the approved, unexpired versions of active mocks, sorted by slug', async () => {
    const zed = await publish('Zed panel', page('zed'));
    const inbox = await publish('Inbox row', page('inbox'));
    const gone = await publish('Old card', page('gone'));
    await publish('Draft only', page('draft'));
    await publish('Inbox row', page('inbox two'), inbox.mockId);
    await approve(zed.mockId, 1);
    await approve(inbox.mockId, 2);
    await approve(gone.mockId, 1);
    await prisma.mockVersion.updateMany({ where: { mockId: gone.mockId }, data: { expiredAt: new Date() } });

    const set = await svc.publishSet(threadId);

    expect(set.mocks.map((mock) => [mock.id, mock.slug, mock.version])).toEqual([
      [inbox.mockId, 'inbox-row', 2], [zed.mockId, 'zed-panel', 1],
    ]);
    expect(set.mocks[0]).toMatchObject({ bytes: Buffer.byteLength(page('inbox two')), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  it('reads both worktrees ahead after an approval and level once that set is published', async () => {
    expect(flags(await detail())).toEqual(LEVEL);
    const { mockId } = await publish('Inbox row', page('one'));
    expect(flags(await detail())).toEqual(LEVEL);

    await approve(mockId, 1);

    expect(flags(await detail())).toEqual(AHEAD);
    expect(flags(await listed())).toEqual(AHEAD);

    await markPublished();

    expect(flags(await detail())).toEqual(LEVEL);
    expect(flags(await listed())).toEqual(LEVEL);

    await publish('Inbox row', page('two'), mockId);
    expect(flags(await detail())).toEqual(LEVEL);
    await approve(mockId, 2);
    expect(flags(await detail())).toEqual(AHEAD);
  });

  it('reads ahead again when the approval is withdrawn or the mock is archived', async () => {
    const { mockId } = await publish('Inbox row', page('one'));
    await approve(mockId, 1);
    await markPublished();

    await asDev(() => manage.withdrawApproval(actor(), world.projectId, mockId, false));

    expect((await svc.publishSet(threadId)).sha256).toBe(EMPTY_MOCK_SET_SHA256);
    expect(flags(await detail())).toEqual(AHEAD);

    await approve(mockId, 1);
    expect(flags(await detail())).toEqual(LEVEL);
    await asDev(() => manage.archive(actor(), world.projectId, mockId, false));

    expect(flags(await detail())).toEqual(AHEAD);
  });

  it('answers the skip reason for the skipped set only', async () => {
    const { mockId } = await publish('Inbox row', page('one'));
    await approve(mockId, 1);
    const { sha256 } = await svc.publishSet(threadId);
    await prisma.threadWorktree.updateMany({ where: { threadId }, data: { mockSkipReason: 'unsupported', mockSkipSetSha256: sha256 } });

    expect((await detail()).map((row) => [row.mocksAhead, row.mockSkipReason])).toEqual([[false, 'unsupported'], [false, 'unsupported']]);

    await publish('Inbox row', page('two'), mockId);
    await approve(mockId, 2);

    expect((await detail()).map((row) => [row.mocksAhead, row.mockSkipReason])).toEqual([[true, null], [true, null]]);
  });

  it('refuses to archive a thread whose only unpublished work is its mocks', async () => {
    const { mockId } = await publish('Inbox row', page('one'));
    await approve(mockId, 1);
    const archive = () => request(server).post(`/api/projects/web/threads/${threadId}/archive`).set(auth());

    await archive().expect(409);
    await markPublished();
    await archive().expect(200);
  });
});
