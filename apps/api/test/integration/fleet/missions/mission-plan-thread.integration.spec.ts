import { createHash } from 'node:crypto';
import request from 'supertest';
import { NathApplication } from '@nathapp/nestjs-app';
import { PrismaClient } from '../../../../src/generated/prisma/client';
import { GitHubAppClient } from '../../../../src/fleet/git-broker/github-app-client';
import { MISSION_REPOSITORY, type IMissionRepository } from '../../../../src/fleet/missions/domain/mission.domain';
import { fixtureDb } from '../../../helpers/action-context';
import { apiSentence } from '../../../helpers/api-sentence';
import { seedFleetHttpWorld, type FleetHttpWorld } from '../../../helpers/fleet-fixtures';
import { bootHttpApp, data, resetThrottle } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

interface MissionAnswer {
  id: string; approvalRequestId: string; planPath: string; planThreadId: string | null;
  planThreadVersion: number | null; state: string;
}

/** The SHA-256 the upload stores with a draft: the lowercase hex digest of its UTF-8 text. */
const shaOf = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * missions-from-web US-002 — a mission that starts from a stored version of a thread's spec (PG).
 *
 * The mission stores its own copy of the text and the version it came from, the approval request names that
 * version and its hash, and a later version of the draft leaves the mission as it was.
 */
describeIntegration('a mission from the spec of a thread (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const base = '/api/projects/web/fleet/missions';
  const body = () => ({
    repoId: world.repoId, name: 'demo', model: 'deepseek/model', reviewModel: 'deepseek/reviewer', costCapUsd: 5,
  });
  const start = (payload: object, token = world.tokens.dev) =>
    request(server()).post(base).set(auth(token)).send(payload);
  const get = (path: string, token = world.tokens.dev) => request(server()).get(`${base}${path}`).set(auth(token));
  const missionRepo = () => app.get<IMissionRepository>(MISSION_REPOSITORY);

  /** A PROJECT thread holding one worktree on a repository, with the drafts it stored. */
  const seedThread = async (over: {
    projectId?: string; repoId?: string; feature?: string; versions?: Array<{ version: number; content: string }>;
  } = {}): Promise<{ threadId: string; worktreeId: string }> => {
    const feature = over.feature ?? 'add-auth';
    const thread = await db.chatThread.create({
      data: {
        projectId: over.projectId ?? world.projectId, kind: 'PROJECT', title: 'Thread with a spec',
        createdById: world.ids.dev, backend: { kind: 'native', model: 'm1' }, skills: [],
      },
    });
    const worktree = await db.threadWorktree.create({
      data: {
        threadId: thread.id, repoId: over.repoId ?? world.repoId, feature, baseRef: 'trunk',
        specPath: `.nax/features/${feature}/spec.md`,
      },
    });
    for (const { version, content } of over.versions ?? [{ version: 1, content: '# the spec' }]) {
      await db.threadSpecVersion.create({
        data: { worktreeId: worktree.id, version, content, sha256: shaOf(content), bytes: Buffer.byteLength(content, 'utf8') },
      });
    }
    return { threadId: thread.id, worktreeId: worktree.id };
  };

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
  }, 120_000);
  afterAll(async () => { await app?.close(); });
  afterEach(() => vi.restoreAllMocks());
  beforeEach(async () => {
    resetThrottle(app);
    const github = app.get(GitHubAppClient);
    vi.spyOn(github, 'mintReadOnlyToken').mockResolvedValue({ token: 'read-only', expiresAt: new Date() });
    vi.spyOn(github, 'getFile').mockResolvedValue({ sha: 'a'.repeat(40), size: 4, content: Buffer.from('plan') });
    vi.spyOn(github, 'findBranchHead').mockResolvedValue(null);
    await db.fleetJob.deleteMany();
    await db.approvalDecision.deleteMany();
    await db.approvalRequest.deleteMany();
    await db.fleetMission.deleteMany();
    await db.fleetActivity.deleteMany({ where: { entityType: 'mission' } });
    await db.chatThread.deleteMany();
  });

  it('AC-5: starts from a stored version and stores its text with the version it came from', async () => {
    const { threadId } = await seedThread({ versions: [{ version: 2, content: '# the drafted spec' }] });

    const res = await start({ ...body(), planThread: { threadId, version: 2 } }).expect(201);

    const mission = data<MissionAnswer>(res);
    expect(mission).toMatchObject({
      planPath: 'docs/mission/demo/plan.md', planThreadId: threadId, planThreadVersion: 2,
    });
    expect(await missionRepo().planText(mission.id)).toBe('# the drafted spec');
  });

  it('AC-6: answers none of planText, planSha256, planBaseSha and branchReadyAt', async () => {
    const { threadId } = await seedThread();

    const answer = data<Record<string, unknown>>(await start({ ...body(), planThread: { threadId, version: 1 } }).expect(201));

    for (const key of ['planText', 'planSha256', 'planBaseSha', 'branchReadyAt']) {
      expect(answer).not.toHaveProperty(key);
    }
  });

  it('AC-7: the approval request names the thread, the version and its hash', async () => {
    const { threadId, worktreeId } = await seedThread();
    const stored = await db.threadSpecVersion.findFirstOrThrow({ where: { worktreeId, version: 1 } });

    const mission = data<MissionAnswer>(await start({ ...body(), planThread: { threadId, version: 1 } }).expect(201));

    const ask = await db.approvalRequest.findUniqueOrThrow({ where: { id: mission.approvalRequestId } });
    expect((ask.input as Record<string, unknown>).planThread)
      .toEqual({ threadId, version: 1, sha256: stored.sha256 });
  });

  it('AC-8: a newer version stored after the start leaves the mission text and version as they were', async () => {
    const { threadId, worktreeId } = await seedThread({ versions: [{ version: 1, content: '# the first spec' }] });
    const mission = data<MissionAnswer>(await start({ ...body(), planThread: { threadId, version: 1 } }).expect(201));

    await db.threadSpecVersion.create({
      data: {
        worktreeId, version: 2, content: '# a newer spec', sha256: shaOf('# a newer spec'),
        bytes: Buffer.byteLength('# a newer spec', 'utf8'),
      },
    });

    expect(await missionRepo().planText(mission.id)).toBe('# the first spec');
    expect(data<MissionAnswer>(await get(`/${mission.id}`).expect(200))).toMatchObject({ planThreadVersion: 1 });
  });

  it('AC-9: a version that is not stored answers 404 threads.specVersionNotFound and creates no mission', async () => {
    const { threadId } = await seedThread({ versions: [{ version: 1, content: '# the spec' }] });

    const res = await start({ ...body(), planThread: { threadId, version: 2 } }).expect(404);

    expect(res.body.message).toBe(apiSentence('threads', ['specVersionNotFound', '404']));
    expect(await db.fleetMission.count()).toBe(0);
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('AC-10: a thread of another project answers 404 threads.notFound and creates no mission', async () => {
    const { threadId } = await seedThread({ projectId: world.opsProjectId });

    const res = await start({ ...body(), planThread: { threadId, version: 1 } }).expect(404);

    expect(res.body.message).toBe(apiSentence('threads', ['notFound', '404']));
    expect(await db.fleetMission.count()).toBe(0);
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('refuses a body that gives both plan sources or neither', async () => {
    const { threadId } = await seedThread();

    const both = await start({ ...body(), planPath: 'docs/plan.md', planThread: { threadId, version: 1 } }).expect(400);
    const neither = await start(body()).expect(400);

    const sentence = apiSentence('fleet', ['missions', 'input', '-2']).replace('{reason}', 'plan');
    expect(both.body.message).toBe(sentence);
    expect(neither.body.message).toBe(sentence);
    expect(await db.fleetMission.count()).toBe(0);
  });

  it('AC-14: lists only the missions started from the given thread', async () => {
    const one = await seedThread({ feature: 'one' });
    const two = await seedThread({ feature: 'two' });
    const first = data<MissionAnswer>(
      await start({ ...body(), name: 'one', planThread: { threadId: one.threadId, version: 1 } }).expect(201),
    );
    await request(server()).post(`${base}/${first.id}/stop`).set(auth(world.tokens.dev)).expect(200);
    const second = data<MissionAnswer>(
      await start({ ...body(), name: 'two', planThread: { threadId: two.threadId, version: 1 } }).expect(201),
    );
    await request(server()).post(`${base}/${second.id}/stop`).set(auth(world.tokens.dev)).expect(200);
    await start({ ...body(), name: 'three', planPath: 'docs/plan.md' }).expect(201);

    const listed = data<{ records: MissionAnswer[] }>(await get(`?threadId=${one.threadId}`).expect(200));

    expect(listed.records.map((mission) => mission.id)).toEqual([first.id]);
  });
});
