/**
 * mock-workspace-threads: the six mock tools in a WORKSPACE thread, entered as a runner enters them. The mock is stored
 * under the creator's home project but belongs to the calling thread only: another workspace thread of the same person,
 * a PROJECT thread of the home project, and every project surface answer it as a mock that does not exist.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/mock-workspace-tools.integration.spec.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { fixtureDb } from '../../helpers/action-context';
import { enrollRunner, seedFleetHttpAgent, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { bootHttpApp, data, TEST_PASSWORD_HASH } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';
import { seedThreadJobFor, type SeedThreadOptions, type ThreadJobSeed } from '../../helpers/thread-fixtures';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
vi.setConfig({ testTimeout: 30_000 });

const HTML = '<!doctype html><html><body><p>secret plan</p></body></html>';
const SLUG = 'quiet-launch';

interface ToolResultBody { content: string; isError: boolean }

describeIntegration('mock tools in workspace threads (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let prisma: PrismaClient;
  let world: FleetHttpWorld;
  let artifactDir: string;
  let runner: { runnerId: string; apiKey: string };
  let mine: ThreadJobSeed;
  let second: ThreadJobSeed;
  let project: ThreadJobSeed;
  let mockId: string;
  let commentId: string;
  let projectMockId: string;
  let projectCommentId: string;
  let calls = 0;
  const savedArtifactDir = process.env['FLEET_ARTIFACT_DIR'];
  const savedThreadsEnabled = process.env['FLEET_THREADS_ENABLED'];

  const run = async (job: ThreadJobSeed, name: string, input: unknown): Promise<ToolResultBody> => data<ToolResultBody>(
    await request(server)
      .post(`/api/fleet/runner/jobs/${job.jobId}/tools/${name}?leaseEpoch=1`)
      .set({ Authorization: `Bearer ${job.runnerKey}` })
      .send({ toolCallId: `ws-mock-${++calls}`, input })
      .expect(200),
  );
  const ok = async (job: ThreadJobSeed, name: string, input: unknown): Promise<string> => {
    const result = await run(job, name, input);
    expect(result).toMatchObject({ isError: false });
    return result.content;
  };
  const seedJob = (options: SeedThreadOptions) => seedThreadJobFor(prisma, world, runner, options);
  const idOf = (line: string): string => /^mock (\S+) v/.exec(line)?.[1] ?? '';
  const comment = async (onMock: string) => (await prisma.mockComment.create({
    data: { mockId: onMock, version: 1, authorType: 'USER', authorId: world.ids.dev, body: 'Make it blue' },
  })).id;

  /** The five tools that name a mock or a comment, and the listing, aimed at one mock and one of its comments. */
  const aimedAt = (target: string, targetComment: string): [string, object][] => [
    ['koda_publish_mock', { title: 'Taken', html: HTML, mockId: target }],
    ['koda_edit_mock', { mockId: target, edits: [{ oldText: 'secret', newText: 'taken' }] }],
    ['koda_get_mock', { mockId: target }],
    ['koda_list_mock_comments', { mockId: target }],
    ['koda_list_mock_comments', { mockId: target, commentId: targetComment }],
    ['koda_reply_mock_comment', { commentId: targetComment, body: 'Intruding' }],
    ['koda_reply_mock_comment', { commentId: targetComment, resolve: true }],
  ];

  const written = async () => ({
    mocks: await prisma.mock.findMany({ orderBy: { id: 'asc' } }),
    versions: await prisma.mockVersion.findMany({ orderBy: { id: 'asc' } }),
    comments: await prisma.mockComment.findMany({ orderBy: { id: 'asc' } }),
    audits: await prisma.auditEntry.count({ where: { resourceType: { in: ['mock', 'mock-comment'] } } }),
  });

  /** Every call at the target answers as the same call at an id that names nothing, and writes nothing. */
  const expectMissing = async (job: ThreadJobSeed, target: string, targetComment: string) => {
    const controls = aimedAt('missing-mock-id', 'missing-comment-id');
    const before = await written();
    for (const [index, [name, input]] of aimedAt(target, targetComment).entries()) {
      const control = await run(job, name, controls[index]?.[1]);
      expect(control).toEqual({ content: 'not_found', isError: true });
      expect([name, await run(job, name, input)]).toEqual([name, control]);
    }
    expect(await written()).toEqual(before);
  };

  beforeAll(async () => {
    artifactDir = mkdtempSync(join(tmpdir(), 'koda-mock-workspace-tools-'));
    process.env['FLEET_ARTIFACT_DIR'] = artifactDir;
    process.env['FLEET_THREADS_ENABLED'] = 'true';
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    prisma = fixtureDb(app);
    world = await seedFleetHttpWorld(server, prisma);
    app.get<IFleetConfig>(FLEET_CFG, { strict: false }).threadsEnabled = true;
    runner = await enrollRunner(server, world.tokens.root, 'workspace-mocker');
    mine = await seedJob({ kind: 'WORKSPACE' });
    second = await seedJob({ kind: 'WORKSPACE' });
    project = await seedJob({ kind: 'PROJECT' });
  }, 180_000);

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      if (savedArtifactDir === undefined) delete process.env['FLEET_ARTIFACT_DIR'];
      else process.env['FLEET_ARTIFACT_DIR'] = savedArtifactDir;
      if (savedThreadsEnabled === undefined) delete process.env['FLEET_THREADS_ENABLED'];
      else process.env['FLEET_THREADS_ENABLED'] = savedThreadsEnabled;
      rmSync(artifactDir, { recursive: true, force: true });
    }
  });

  it('publishes, edits, lists, reads, lists comments, replies and resolves with no project argument', async () => {
    mockId = idOf(await ok(mine, 'koda_publish_mock', { title: 'Quiet launch', html: HTML }));
    expect(mockId).not.toBe('');
    expect(await ok(mine, 'koda_edit_mock', { mockId, edits: [{ oldText: 'secret plan', newText: 'secret blue plan' }] }))
      .toContain(`mock ${mockId} v2`);
    expect(await ok(mine, 'koda_publish_mock', { title: 'Quiet launch', html: HTML, mockId })).toContain(`mock ${mockId} v3`);
    expect(await ok(mine, 'koda_list_mocks', {})).toContain(`${mockId} Quiet launch v3`);
    expect(await ok(mine, 'koda_get_mock', { mockId })).toContain('secret plan');
    commentId = await comment(mockId);
    expect(await ok(mine, 'koda_list_mock_comments', { mockId })).toContain('Make it blue');
    expect(await ok(mine, 'koda_reply_mock_comment', { commentId, body: 'Done' })).toContain(`on comment ${commentId}`);
    expect(await ok(mine, 'koda_reply_mock_comment', { commentId, resolve: true })).toBe(`comment ${commentId}: resolved`);

    expect(await prisma.mock.findUniqueOrThrow({ where: { id: mockId } }))
      .toMatchObject({ projectId: world.projectId, threadId: mine.threadId, slug: SLUG });
  });

  it('audits them under the workspace keys, with no project and by id', async () => {
    const entries = await prisma.auditEntry.findMany({ where: { resourceType: { in: ['mock', 'mock-comment'] } } });

    expect(entries.map((entry) => entry.key).sort()).toEqual([
      'mock.workspace.comment', 'mock.workspace.comment',
      'mock.workspace.create', 'mock.workspace.create', 'mock.workspace.create',
    ]);
    expect(entries.map((entry) => entry.projectId)).toEqual(entries.map(() => null));
    const summaries = JSON.stringify(entries.map((entry) => entry.summary));
    expect(summaries).toContain(mockId);
    expect(summaries).not.toContain(SLUG);
    expect(summaries).not.toContain('Quiet launch');
    // No mock HTML in a stored tool call.
    const stored = await prisma.assistantToolCall.findMany({ where: { jobId: mine.jobId } });
    expect(JSON.stringify(stored.map((call) => call.content))).not.toContain('<!doctype');
  });

  it('refuses a project argument', async () => {
    for (const [name, input] of [...aimedAt(mockId, commentId), ['koda_list_mocks', {}] as const]) {
      expect(await run(mine, name, { ...input, project: 'web' })).toEqual({ content: 'invalid_input: project', isError: true });
    }
  });

  it('gives the creator the tools with no membership of the home project', async () => {
    const job = await seedJob({ kind: 'WORKSPACE', createdById: world.ids.outsider });

    expect(await ok(job, 'koda_publish_mock', { title: 'Own', html: HTML })).toContain(' v1: own');
  });

  it('refuses a caller who does not hold mock.workspace.create', async () => {
    const user = await prisma.user.create({ data: { email: 'mei@koda.test', name: 'Mei', passwordHash: TEST_PASSWORD_HASH } });
    const job = await seedJob({ kind: 'WORKSPACE', createdById: user.id });
    const before = await written();

    expect(await run(job, 'koda_publish_mock', { title: 'No', html: HTML }))
      .toEqual({ content: 'forbidden: koda_publish_mock needs mock.workspace.create', isError: true });
    expect(await written()).toEqual(before);
  });

  it('refuses an agent as the requester of a workspace turn: its role holds no workspace mock key', async () => {
    const agent = await seedFleetHttpAgent(server, world.tokens.root);
    const job = await seedJob({ kind: 'WORKSPACE', createdById: agent.id });
    await prisma.chatThread.update({ where: { id: job.threadId }, data: { createdByType: 'AGENT' } });
    await prisma.fleetJob.update({ where: { id: job.jobId }, data: { requestedByType: 'AGENT' } });
    const before = await written();
    const refused = (name: string, key: string) => ({ content: `forbidden: ${name} needs ${key}`, isError: true });

    expect(await run(job, 'koda_publish_mock', { title: 'Agent', html: HTML }))
      .toEqual(refused('koda_publish_mock', 'mock.workspace.create'));
    expect(await run(job, 'koda_list_mocks', {})).toEqual(refused('koda_list_mocks', 'mock.workspace.read'));
    expect(await run(job, 'koda_get_mock', { mockId })).toEqual(refused('koda_get_mock', 'mock.workspace.read'));
    expect(await run(job, 'koda_reply_mock_comment', { commentId, body: 'Intruding' }))
      .toEqual(refused('koda_reply_mock_comment', 'mock.workspace.comment'));
    expect(await written()).toEqual(before);
  });

  it('a second workspace thread of the same person lists none of it and reaches none of it by id', async () => {
    expect(await ok(second, 'koda_list_mocks', {})).toBe('no mocks in this thread');
    await expectMissing(second, mockId, commentId);
  });

  it('a project thread of the same person and home project reaches none of it', async () => {
    expect(await ok(project, 'koda_list_mocks', {})).toBe('no mocks in this thread');
    await expectMissing(project, mockId, commentId);
  });

  it('a workspace thread reaches no project mock', async () => {
    projectMockId = idOf(await ok(project, 'koda_publish_mock', { title: 'Shared', html: HTML }));
    projectCommentId = await comment(projectMockId);

    await expectMissing(mine, projectMockId, projectCommentId);
    expect(await ok(mine, 'koda_list_mocks', {})).not.toContain(projectMockId);
    // The project mock is real: its own thread reads it.
    expect(await ok(project, 'koda_get_mock', { mockId: projectMockId })).toContain('secret plan');
  });

  it('shows nothing of the workspace mock on the home project\'s surfaces', async () => {
    const as = { Authorization: `Bearer ${world.tokens.root}` };
    const list = await request(server).get('/api/projects/web/mocks').set(as).expect(200);
    expect(JSON.stringify(list.body)).toContain(projectMockId);
    expect(JSON.stringify(list.body)).not.toContain(mockId);

    await request(server).get(`/api/projects/web/threads/${mine.threadId}/mocks`).set(as).expect(404);
    const threadMocks = await request(server).get(`/api/projects/web/threads/${project.threadId}/mocks`).set(as).expect(200);
    expect(JSON.stringify(threadMocks.body)).not.toContain(mockId);

    const log = await request(server).get(`/api/audit?projectId=${world.projectId}`).set(as).expect(200);
    expect(JSON.stringify(log.body)).toContain(projectMockId);
    expect(JSON.stringify(log.body)).not.toContain(mockId);
    expect(JSON.stringify(log.body)).not.toContain(SLUG);
  });
});
