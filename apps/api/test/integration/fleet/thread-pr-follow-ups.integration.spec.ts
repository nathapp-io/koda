import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { canRunDbTests } from '../../helpers/test-environment';
import { resetDb } from '../../helpers/reset-db';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { enrollRunner, FLEET_CAPS, FleetHttpWorld, seedFleetHttpWorld } from '../../helpers/fleet-fixtures';
import { putThreadLines, seedThreadJobFor, ThreadJobSeed } from '../../helpers/thread-fixtures';
import { fixtureDb } from '../../helpers/action-context';
import { EMAIL_CFG, type IEmailConfig } from '../../../src/config/email.config';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';

/**
 * pr-commands US-011 — PUBLISH-ENH-1/2/3 over real HTTP + Postgres (AC-6 .. AC-13).
 *
 *  - a project's `threadPrKodaLink` switch decides whether a published thread PR body carries the koda link;
 *  - the project setting is written by `PATCH /api/projects/:slug` and read back by `GET /api/projects/:slug`;
 *  - a `published` line with no `pr` for a turn that asked for a draft PR reports `runner_outdated` on the thread;
 *  - the thread detail reports whether its pinned runner can publish PRs at all.
 *
 * The public web URL (the koda link's base) is set on the injected email config rather than through the environment:
 * `ConfigModule.forRoot` runs the config factories when `app.module.ts` is imported, long before any `beforeAll`, so
 * an env var set here would never reach them — and AC-6 would then pass on an empty body for the wrong reason. The
 * pair of AC-6 cases pins that: the same publish carries the link while the project keeps the setting on.
 *
 * The nax sandbox withholds host Postgres/Docker, so the whole file reports skipped there.
 */
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const TEST_TIMEOUT_MS = 30_000;
const WEB_PUBLIC_URL = 'https://koda.example';

interface ProjectPrLinkBody {
  slug: string;
  threadPrKodaLink: boolean;
}

describeIntegration('pr-commands US-011: thread PR body settings and follow-ups (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let publisher: { runnerId: string; apiKey: string };
  let plain: { runnerId: string; apiKey: string };
  let fleet: IFleetConfig | undefined;
  let savedFleet: Pick<IFleetConfig, 'threadsEnabled' | 'artifactDir'> | undefined;
  let email: IEmailConfig | undefined;
  let savedWebPublicUrl: string | null = null;
  let domain: string | undefined;

  const server = () => app.getHttpServer();
  const as = (who: keyof FleetHttpWorld['tokens']) => ({ Authorization: `Bearer ${world.tokens[who]}` });

  const createProject = async (slug: string, key: string): Promise<ProjectPrLinkBody> => {
    resetThrottle(app);
    const res = await request(server()).post('/api/projects').set(as('root')).send({ name: slug, slug, key }).expect(201);
    return data<ProjectPrLinkBody>(res);
  };

  const projectRead = async (slug: string): Promise<ProjectPrLinkBody> => {
    const res = await request(server()).get(`/api/projects/${slug}`).set(as('root')).expect(200);
    return data<ProjectPrLinkBody>(res);
  };

  const patchProject = async (slug: string, body: Record<string, unknown>): Promise<ProjectPrLinkBody> => {
    const res = await request(server()).patch(`/api/projects/${slug}`).set(as('root')).send(body).expect(200);
    return data<ProjectPrLinkBody>(res);
  };

  // thread-grow-in-place US-016: the eleven per-worktree columns are gone, so a REPO thread carries its checkout on
  // a worktree row (created here with the thread, the way a REPO create does).
  const makeThread = (over: Record<string, unknown> = {}) => {
    const feature = `pr-follow-up-${randomUUID()}`;
    const specPath = '.nax/features/pr-follow-ups/spec.md';
    return db.chatThread.create({ data: {
      projectId: world.projectId, repoId: world.repoId, baseRef: 'trunk', feature,
      title: 'Ship the switch', createdById: world.ids.dev, backend: { kind: 'native', model: 'm1' }, skills: [],
      specPath, runnerId: publisher.runnerId, ...over,
      worktrees: { create: { repoId: world.repoId, feature, baseRef: 'trunk', specPath } },
    } });
  };

  const publish = (threadId: string, body: Record<string, unknown>) =>
    request(server()).post(`/api/projects/web/threads/${threadId}/publish`).set(as('dev')).send(body).expect(200);

  const detail = async (threadId: string): Promise<Record<string, unknown>> => {
    const res = await request(server()).get(`/api/projects/web/threads/${threadId}`).set(as('dev')).expect(200);
    return data<Record<string, unknown>>(res);
  };

  const fresh = (feature: string): Promise<ThreadJobSeed> => seedThreadJobFor(db, world, plain, { feature });
  const ingest = async (seed: ThreadJobSeed, line: object): Promise<void> => {
    await putThreadLines(server(), seed.runnerKey, { id: seed.jobId }, [JSON.stringify(line)]);
  };
  const published = (): object =>
    ({ type: 'published', sha: 'a'.repeat(40), paths: ['docs/spec.md'], ignored: [], specPresent: true });

  beforeAll(async () => {
    domain = mkdtempSync(join(tmpdir(), 'koda-thread-pr-follow-ups-'));
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    // Both settings are read from the injected config objects, which is what the publish path sees.
    fleet = app.get<IFleetConfig>(FLEET_CFG);
    savedFleet = { threadsEnabled: fleet.threadsEnabled, artifactDir: fleet.artifactDir };
    fleet.threadsEnabled = true;
    fleet.artifactDir = domain;
    email = app.get<IEmailConfig>(EMAIL_CFG);
    savedWebPublicUrl = email.webPublicUrl;
    email.webPublicUrl = WEB_PUBLIC_URL;
    world = await seedFleetHttpWorld(server(), db);
    resetThrottle(app);
    // PUBLISH-ENH-3 reads the pinned runner's stored capabilities, so the two runners differ in exactly that flag.
    publisher = await enrollRunner(server(), world.tokens.root, 'thread-pr-publisher', {
      capabilities: { ...FLEET_CAPS, threadWrite: true, threadPublishPr: true },
    });
    plain = await enrollRunner(server(), world.tokens.root, 'thread-pr-plain', {
      capabilities: { ...FLEET_CAPS, threadWrite: true },
    });
    for (const runner of [publisher, plain]) {
      await db.runner.update({
        where: { id: runner.runnerId },
        data: { protocolVersion: 4, lastSeenAt: new Date(), enabled: true, capacity: 1 },
      });
    }
  }, 60_000);

  afterAll(async () => {
    try { await app?.close(); }
    finally {
      // The config providers are singletons shared with every later spec in this DB batch: put them back.
      if (fleet && savedFleet) Object.assign(fleet, savedFleet);
      if (email) email.webPublicUrl = savedWebPublicUrl;
      if (domain) rmSync(domain, { recursive: true, force: true });
    }
  });

  it('AC-6: a publish with a PR in a project with threadPrKodaLink false stores a prBody without the koda link', async () => {
    try {
      await patchProject('web', { threadPrKodaLink: false });
      const thread = await makeThread({ mode: 'full' });

      const res = await publish(thread.id, { openPr: true });
      const { jobId } = res.body.data as { jobId: string };

      const turn = await db.fleetThreadTurn.findUniqueOrThrow({ where: { jobId } });
      expect(turn.prBody).toEqual(expect.stringContaining('Ship the switch'));
      expect(turn.prBody).not.toContain(WEB_PUBLIC_URL);
      expect(turn.prBody).not.toContain(`/web/threads/${thread.id}`);
    } finally {
      await patchProject('web', { threadPrKodaLink: true });
    }
  }, TEST_TIMEOUT_MS);

  it('AC-6: the same publish carries the koda link while the project keeps the setting on', async () => {
    const thread = await makeThread({ mode: 'full' });

    const res = await publish(thread.id, { openPr: true });
    const { jobId } = res.body.data as { jobId: string };

    const turn = await db.fleetThreadTurn.findUniqueOrThrow({ where: { jobId } });
    expect(turn.prBody).toContain(`${WEB_PUBLIC_URL}/web/threads/${thread.id}`);
  }, TEST_TIMEOUT_MS);

  it('AC-7: PATCH { threadPrKodaLink: false } stores false and the project read answers false', async () => {
    await createProject('pr-link-off', 'PLO');

    const updated = await patchProject('pr-link-off', { threadPrKodaLink: false });

    expect(updated.threadPrKodaLink).toBe(false);
    expect(await db.project.findUniqueOrThrow({ where: { slug: 'pr-link-off' } })).toMatchObject({ threadPrKodaLink: false });
    expect(await projectRead('pr-link-off')).toMatchObject({ threadPrKodaLink: false });
  }, TEST_TIMEOUT_MS);

  it('AC-8: a new project reads threadPrKodaLink true', async () => {
    const created = await createProject('pr-link-default', 'PLD');

    expect(created.threadPrKodaLink).toBe(true);
    expect(await projectRead('pr-link-default')).toMatchObject({ threadPrKodaLink: true });
  }, TEST_TIMEOUT_MS);

  it('AC-9: a published line without pr on an openPr turn sets prError runner_outdated', async () => {
    const seed = await fresh(`pr-follow-up-open-${randomUUID()}`);
    await db.fleetThreadTurn.update({ where: { jobId: seed.jobId }, data: { openPr: true } });

    await ingest(seed, published());

    expect(await db.threadWorktree.findFirstOrThrow({ where: { threadId: seed.threadId }, select: { prError: true } }))
      .toEqual({ prError: 'runner_outdated' });
  }, TEST_TIMEOUT_MS);

  it('AC-10: a published line without pr on a turn that did not ask for a PR leaves prError unchanged', async () => {
    const seed = await fresh(`pr-follow-up-local-${randomUUID()}`);
    await db.threadWorktree.updateMany({ where: { threadId: seed.threadId }, data: { prError: 'push_failed' } });

    await ingest(seed, published());

    expect(await db.threadWorktree.findFirstOrThrow({ where: { threadId: seed.threadId }, select: { prError: true } }))
      .toEqual({ prError: 'push_failed' });
  }, TEST_TIMEOUT_MS);

  it('AC-11: the detail of a thread pinned to a PR-capable runner answers publishPrSupported true', async () => {
    const thread = await makeThread();

    expect(await detail(thread.id)).toMatchObject({ publishPrSupported: true });
  }, TEST_TIMEOUT_MS);

  it('AC-12: the detail of a thread pinned to a runner without threadPublishPr answers publishPrSupported false', async () => {
    const thread = await makeThread({ runnerId: plain.runnerId });

    expect(await detail(thread.id)).toMatchObject({ publishPrSupported: false });
  }, TEST_TIMEOUT_MS);

  it('AC-13: the detail of a thread with no runner answers publishPrSupported null', async () => {
    const thread = await makeThread({ runnerId: null });

    const body = await detail(thread.id);

    expect(body.publishPrSupported).toBeNull();
    expect(body).toHaveProperty('publishPrSupported');
  }, TEST_TIMEOUT_MS);
});
