import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { encryptToken } from '../../../src/common/utils/encryption.util';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { FleetReposService } from '../../../src/fleet/repos/fleet-repos.service';
import { ReviewRepoScheduler } from '../../../src/fleet/reviews/review-repo-scheduler';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';

/**
 * US-009 (REVIEW-BUG-4) — the review triggers of a repo whose project was soft-deleted.
 *
 * A project's delete is soft: the repo rows, their credentials and their webhook secret stay in the database.
 * Nothing may act on them, though — no review may be dispatched into a deleted project, and a delivery that
 * names one of its repos must not authenticate, because that would tell the caller the repo still exists and
 * start work for a project a person closed. The rule is the live-project read `findAutoReviewRepo` takes, and
 * the second case proves the route reaches it.
 *
 * The scheduler is spied on, so a delivery that gets that far never starts a real pass.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/review-trigger-follow-ups.integration.spec.ts
 */
const describeIntegration = canRunDbTests() ? describe : describe.skip;

/** A 32-byte key, hex-encoded, as `encryptToken` expects; set before the app boots. */
const ENC_KEY = 'f'.repeat(64);

interface World {
  projectId: string;
  repoId: string;
  secret: string;
}

describeIntegration('review triggers of a soft-deleted project (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let savedEnv: string | undefined;
  let requestSpy: ReturnType<typeof vi.spyOn>;
  let seq = 0;

  const server = () => app.getHttpServer();
  const fleetConfig = (): IFleetConfig => app.get<IFleetConfig>(FLEET_CFG, { strict: false });
  const repos = () => app.get(FleetReposService, { strict: false });

  /**
   * A project with one GitLab repo on the instant trigger, and the webhook secret koda generated for it: the
   * one shape a merge-request delivery both authenticates against and may schedule work from.
   */
  const gitlabRepo = async (): Promise<World> => {
    const n = ++seq;
    const project = await db.project.create({ data: { name: `Review ${n}`, slug: `review-${n}`, key: `RV${n}` } });
    const repo = await db.fleetRepo.create({
      data: {
        projectId: project.id, provider: 'gitlab', owner: 'infra', name: `mr-${n}`, defaultBranch: 'main',
        host: 'https://gitlab.example.com', createdById: 'seed',
        autoReview: true, autoReviewTrigger: 'instant',
      },
    });
    const secret = `secret-${n}-gitlab`;
    await db.fleetRepoGitlabCredential.create({
      data: {
        repoId: repo.id, gitlabProjectId: 42,
        encryptedReadToken: encryptToken('glpat-read', ENC_KEY),
        encryptedWriteToken: encryptToken('glpat-write', ENC_KEY),
        readTokenUserId: 11, readTokenUsername: 'koda-reader',
        writeTokenUserId: 12, writeTokenUsername: 'koda-bot', writeTokenIsBot: true,
        encryptedWebhookSecret: encryptToken(secret, ENC_KEY),
      },
    });
    return { projectId: project.id, repoId: repo.id, secret };
  };

  /** One GitLab merge-request opening delivery, authenticated with the repo's own secret. */
  const deliver = (repoId: string, token: string) =>
    request(server())
      .post(`/api/fleet/webhooks/gitlab/${repoId}`)
      .set('Content-Type', 'application/json')
      .set('X-Gitlab-Token', token)
      .send(JSON.stringify({
        object_kind: 'merge_request',
        object_attributes: { iid: 7, action: 'open', last_commit: { id: 'abc' } },
      }));

  /** The project's soft delete: the rows stay, and every read that joins the project stops finding them. */
  const softDelete = (projectId: string) =>
    db.project.update({ where: { id: projectId }, data: { deletedAt: new Date() } });

  beforeAll(async () => {
    savedEnv = process.env['VCS_ENCRYPTION_KEY'];
    process.env['VCS_ENCRYPTION_KEY'] = ENC_KEY;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false, ownerEmail: null });
    db = fixtureDb(app) as unknown as PrismaClient;
    requestSpy = vi.spyOn(app.get(ReviewRepoScheduler, { strict: false }), 'request').mockResolvedValue(undefined);
    // This deployment accepts deliveries: both kill switches are on.
    fleetConfig().prReviewEnabled = true;
    fleetConfig().sweepEnabled = true;
  }, 90_000);

  beforeEach(() => {
    requestSpy.mockClear();
  });

  afterAll(async () => {
    requestSpy?.mockRestore();
    await app?.close();
    if (savedEnv === undefined) delete process.env['VCS_ENCRYPTION_KEY'];
    else process.env['VCS_ENCRYPTION_KEY'] = savedEnv;
  });

  it('AC-1: findAutoReviewRepo answers null for a repo whose project has deletedAt set', async () => {
    const world = await gitlabRepo();

    // While the project is live the instant path finds the repo, with the whole record the step needs.
    await expect(repos().findAutoReviewRepo(world.repoId))
      .resolves.toMatchObject({ id: world.repoId, provider: 'gitlab' });

    await softDelete(world.projectId);

    await expect(repos().findAutoReviewRepo(world.repoId)).resolves.toBeNull();
    // The row is still there — the delete is soft — so it is the read that refuses it, not a missing row.
    await expect(db.fleetRepo.findUnique({ where: { id: world.repoId } }))
      .resolves.toMatchObject({ id: world.repoId });
  });

  it('AC-2: an authenticated GitLab delivery for a repo whose project is soft-deleted answers 401', async () => {
    const world = await gitlabRepo();

    // The very delivery below authenticates while the project is live, and schedules its review.
    const live = await deliver(world.repoId, world.secret);
    expect(live.status).toBe(202);
    expect(requestSpy).toHaveBeenCalledExactlyOnceWith(world.repoId, { prNumber: 7, headSha: 'abc' });
    requestSpy.mockClear();

    await softDelete(world.projectId);

    const refused = await deliver(world.repoId, world.secret);
    expect(refused.status).toBe(401);
    // Nothing is scheduled for a project nobody can open any more.
    expect(requestSpy).not.toHaveBeenCalled();
  });
});
