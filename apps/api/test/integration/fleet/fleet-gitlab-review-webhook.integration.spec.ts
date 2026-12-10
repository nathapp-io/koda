import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { encryptToken } from '../../../src/common/utils/encryption.util';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { PrCommandService } from '../../../src/fleet/reviews/pr-command.service';
import type { AcceptedPrCommand } from '../../../src/fleet/reviews/pr-command';
import { ReviewRepoScheduler } from '../../../src/fleet/reviews/review-repo-scheduler';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { canRunDbTests } from '../../helpers/test-environment';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';

/**
 * US-006 (auto-review-trigger) — `POST /api/fleet/webhooks/gitlab/:repoId` over real HTTP.
 *
 * The route authenticates a delivery with the repo's stored webhook secret (`X-Gitlab-Token`), reads
 * the body GitLab sent, and hands the merge request it names to the same per-repo scheduler the
 * poller uses. Every accepted delivery answers 202; the only refusal is the 401 of a delivery that
 * cannot be authenticated, which is the same answer for an unknown repo, another provider, a repo
 * with no secret, a secret that does not decrypt and a wrong token.
 *
 * The scheduler is spied on, so a delivery that reaches it never starts a real pass.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/fleet-gitlab-review-webhook.integration.spec.ts
 */
const describeIntegration = canRunDbTests() ? describe : describe.skip;

/** A 32-byte key, hex-encoded, as `encryptToken` expects; set before the app boots. */
const ENC_KEY = 'f'.repeat(64);

interface Repo {
  id: string;
  secret: string;
}

describeIntegration('GitLab review webhook (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let projectId: string;
  let seq = 0;
  let scheduler: ReviewRepoScheduler;
  let requestSpy: ReturnType<typeof vi.spyOn>;
  let commands: PrCommandService;
  let acceptSpy: ReturnType<typeof vi.spyOn>;
  let processSpy: ReturnType<typeof vi.spyOn>;
  let savedEnv: string | undefined;
  const server = () => app.getHttpServer();
  const fleetConfig = (): IFleetConfig => app.get<IFleetConfig>(FLEET_CFG, { strict: false });
  const deliveryPath = (repoId: string) => `/api/fleet/webhooks/gitlab/${repoId}`;

  /** One GitLab merge-request delivery, authenticated with `token`. */
  const deliver = (repoId: string, token: string, over: Record<string, unknown> = {}) =>
    request(server())
      .post(deliveryPath(repoId))
      .set('Content-Type', 'application/json')
      .set('X-Gitlab-Token', token)
      .send(JSON.stringify({
        object_kind: 'merge_request',
        object_attributes: { iid: 7, action: 'open', last_commit: { id: 'abc' } },
        ...over,
      }));

  /** A GitLab note delivery, authenticated with the repo's stored token. */
  const noteDelivery = (repoId: string, token: string, attributes: Record<string, unknown> = {}) =>
    request(server())
      .post(deliveryPath(repoId))
      .set('Content-Type', 'application/json')
      .set('X-Gitlab-Token', token)
      .send(JSON.stringify({
        object_kind: 'note',
        object_attributes: { noteable_type: 'MergeRequest', id: 81, note: '/koda review' },
        merge_request: { iid: 7 },
        user: { username: 'reviewer' },
        ...attributes,
      }));

  /** A raw body, so a case can send something that is not a merge-request object at all. */
  const deliverRaw = (repoId: string, token: string, body: string) =>
    request(server())
      .post(deliveryPath(repoId))
      .set('Content-Type', 'application/json')
      .set('X-Gitlab-Token', token)
      .send(body);

  /**
   * A registered GitLab repo with its own stored webhook secret: every repo answers its own token
   * and no other, which is what the cross-repo case needs.
   */
  const gitlabRepo = async (over: Record<string, unknown> = {}): Promise<Repo> => {
    const secret = `secret-${++seq}-gitlab`;
    const row = await db.fleetRepo.create({
      data: {
        projectId, provider: 'gitlab', owner: 'infra', name: `mr-${seq}`, defaultBranch: 'main',
        host: 'https://gitlab.example.com', createdById: 'seed',
        autoReview: false,
        ...over,
      },
    });
    await db.fleetRepoGitlabCredential.create({
      data: {
        repoId: row.id, gitlabProjectId: 42,
        encryptedReadToken: encryptToken('glpat-read', ENC_KEY),
        encryptedWriteToken: encryptToken('glpat-write', ENC_KEY),
        readTokenUserId: 11, readTokenUsername: 'koda-reader',
        writeTokenUserId: 12, writeTokenUsername: 'koda-bot', writeTokenIsBot: true,
        encryptedWebhookSecret: encryptToken(secret, ENC_KEY),
      },
    });
    return { id: row.id, secret };
  };

  /** An auto-review repo on the instant trigger: the one shape a delivery may schedule work for. */
  const instantRepo = (over: Record<string, unknown> = {}) =>
    gitlabRepo({ autoReview: true, autoReviewTrigger: 'instant', ...over });

  /** This deployment accepts deliveries; both kill switches are on. */
  const acceptDeliveries = (): void => {
    fleetConfig().prReviewEnabled = true;
    fleetConfig().sweepEnabled = true;
  };

  beforeAll(async () => {
    savedEnv = process.env['VCS_ENCRYPTION_KEY'];
    process.env['VCS_ENCRYPTION_KEY'] = ENC_KEY;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false, ownerEmail: null });
    db = fixtureDb(app) as unknown as PrismaClient;
    scheduler = app.get(ReviewRepoScheduler, { strict: false });
    requestSpy = vi.spyOn(scheduler, 'request').mockResolvedValue(undefined);
    commands = app.get(PrCommandService, { strict: false });
    acceptSpy = vi.spyOn(commands, 'accept').mockResolvedValue(null);
    processSpy = vi.spyOn(commands, 'process').mockResolvedValue(undefined);
    const project = await db.project.create({ data: { name: 'Webhook', slug: 'webhook-gl', key: 'WHL' } });
    projectId = project.id;
    acceptDeliveries();
  }, 90_000);

  beforeEach(() => {
    requestSpy.mockClear();
    acceptSpy.mockReset().mockResolvedValue(null);
    processSpy.mockReset().mockResolvedValue(undefined);
    acceptDeliveries();
  });

  afterAll(async () => {
    requestSpy?.mockRestore();
    await app?.close();
    if (savedEnv === undefined) delete process.env['VCS_ENCRYPTION_KEY'];
    else process.env['VCS_ENCRYPTION_KEY'] = savedEnv;
  });

  it('AC-1/2/3: an authenticated merge-request note accepts a command, processes it and answers 202', async () => {
    const repo = await gitlabRepo();
    const accepted: AcceptedPrCommand = {
      delivery: { repoId: repo.id, prNumber: 7, commentId: '81', body: '/koda review', authorLogin: 'reviewer', authorIsBot: false },
      command: 'review',
      commandId: 'command-1',
    };
    acceptSpy.mockResolvedValue(accepted);

    const response = await noteDelivery(repo.id, repo.secret);

    expect(response.status).toBe(202);
    expect(data<{ received: boolean }>(response)).toEqual({ received: true });
    expect(acceptSpy).toHaveBeenCalledExactlyOnceWith({
      repoId: repo.id, prNumber: 7, commentId: '81', body: '/koda review', authorLogin: 'reviewer', authorIsBot: false,
    });
    expect(processSpy).toHaveBeenCalledExactlyOnceWith(accepted);
  });

  it('AC-4: an acceptance database failure answers 5xx and does not process', async () => {
    const repo = await gitlabRepo();
    acceptSpy.mockRejectedValue(new Error('database unavailable'));

    const response = await noteDelivery(repo.id, repo.secret);

    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(processSpy).not.toHaveBeenCalled();
  });

  it('AC-5: a GitLab Issue note is accepted without accepting a command', async () => {
    const repo = await gitlabRepo();
    const response = await noteDelivery(repo.id, repo.secret, {
      object_attributes: { noteable_type: 'Issue', id: 81, note: '/koda review' },
    });
    expect(response.status).toBe(202);
    expect(acceptSpy).not.toHaveBeenCalled();
  });

  it('AC-6: a GitLab note with a wrong token answers 401 without accepting a command', async () => {
    const repo = await gitlabRepo();
    expect((await noteDelivery(repo.id, 'wrong-token')).status).toBe(401);
    expect(acceptSpy).not.toHaveBeenCalled();
  });

  it('AC-7: either disabled kill switch accepts a note without command acceptance', async () => {
    const repo = await gitlabRepo();
    fleetConfig().sweepEnabled = false;
    const noSweep = await noteDelivery(repo.id, repo.secret);
    expect(noSweep.status).toBe(202);

    acceptDeliveries();
    fleetConfig().prReviewEnabled = false;
    const noReview = await noteDelivery(repo.id, repo.secret);
    expect(noReview.status).toBe(202);
    expect(acceptSpy).not.toHaveBeenCalled();
  });

  it('AC-8: a note with a merge-request IID above the Prisma Int range is accepted without command acceptance', async () => {
    const repo = await gitlabRepo();
    const response = await noteDelivery(repo.id, repo.secret, { merge_request: { iid: 2_147_483_648 } });
    expect(response.status).toBe(202);
    expect(acceptSpy).not.toHaveBeenCalled();
  });

  it('AC-8: a note without merge_request.iid is accepted without command acceptance', async () => {
    const repo = await gitlabRepo();
    const response = await noteDelivery(repo.id, repo.secret, { merge_request: {} });
    expect(response.status).toBe(202);
    expect(acceptSpy).not.toHaveBeenCalled();
  });

  it('AC-9: a valid merge_request open delivery for an instant repo schedules that merge request once', async () => {
    const repo = await instantRepo();

    const response = await deliver(repo.id, repo.secret);

    expect(response.status).toBe(202);
    expect(data<{ received: boolean }>(response)).toEqual({ received: true });
    expect(requestSpy).toHaveBeenCalledExactlyOnceWith(repo.id, { prNumber: 7, headSha: 'abc' });
  });

  it('AC-6: a wrong X-Gitlab-Token answers 401, and so does another repo\'s secret', async () => {
    const repo = await instantRepo();
    const other = await instantRepo();

    expect((await deliver(repo.id, 'not-the-secret')).status).toBe(401);
    expect((await deliver(repo.id, `${repo.secret}-wrong`)).status).toBe(401);
    expect((await deliver(repo.id, '')).status).toBe(401);
    // A secret that is genuine, but for another repo, authenticates nothing here.
    expect((await deliver(repo.id, other.secret)).status).toBe(401);

    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('AC-7: an unknown repo, a GitHub repo, a repo with no secret and an undecryptable secret all answer the same 401', async () => {
    const githubRepo = await db.fleetRepo.create({
      data: {
        projectId, provider: 'github', owner: 'acme', name: `gh-${++seq}`, defaultBranch: 'trunk',
        githubInstallationId: BigInt(77), createdById: 'seed',
      },
    });
    const gitlabRow = await db.fleetRepo.create({
      data: {
        projectId, provider: 'gitlab', owner: 'infra', name: `bare-${++seq}`, defaultBranch: 'main',
        host: 'https://gitlab.example.com', createdById: 'seed',
      },
    });
    const brokenRepo = await gitlabRepo();
    await db.fleetRepoGitlabCredential.update({
      where: { repoId: brokenRepo.id },
      data: { encryptedWebhookSecret: 'not-a-ciphertext' },
    });
    const repo = await instantRepo();
    const wrongToken = await deliver(repo.id, 'wrong-token');

    const answers = [
      // An id no repo row holds.
      await deliver('no-such-repo', repo.secret),
      // A repo row that is not a GitLab one, even with a well-formed secret.
      await deliver(githubRepo.id, repo.secret),
      // A GitLab repo whose credential row does not exist yet, so it stores no secret.
      await deliver(gitlabRow.id, repo.secret),
      // A stored secret the key cannot decrypt: a changed encryption key is not an accepted delivery.
      await deliver(brokenRepo.id, brokenRepo.secret),
      wrongToken,
    ];

    for (const answer of answers) {
      expect(answer.status).toBe(401);
      expect(answer.body.message).toBe(wrongToken.body.message);
    }
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('AC-8: an interval repo and a repo with autoReview false answer 202 with { received: true } and schedule nothing', async () => {
    const interval = await gitlabRepo({ autoReview: true, autoReviewTrigger: 'interval', autoReviewIntervalMinutes: 15 });
    const off = await gitlabRepo({ autoReview: false, autoReviewTrigger: 'instant' });

    for (const repo of [interval, off]) {
      const response = await deliver(repo.id, repo.secret);
      expect(response.status).toBe(202);
      expect(data<{ received: boolean }>(response)).toEqual({ received: true });
    }

    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('AC-9: an update delivery with neither oldrev nor a ready-for-review change schedules nothing', async () => {
    const repo = await instantRepo();

    const response = await deliver(repo.id, repo.secret, {
      object_attributes: { iid: 7, action: 'update', last_commit: { id: 'abc' } },
    });

    expect(response.status).toBe(202);
    expect(data<{ received: boolean }>(response)).toEqual({ received: true });
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('AC-10: an update delivery with oldrev schedules once, and so does one that leaves draft', async () => {
    const repo = await instantRepo();

    const newCommits = await deliver(repo.id, repo.secret, {
      object_attributes: { iid: 7, action: 'update', oldrev: 'aaa111', last_commit: { id: 'abc' } },
    });
    expect(newCommits.status).toBe(202);
    expect(requestSpy).toHaveBeenCalledExactlyOnceWith(repo.id, { prNumber: 7, headSha: 'abc' });

    requestSpy.mockClear();
    const readyForReview = await deliver(repo.id, repo.secret, {
      object_attributes: { iid: 7, action: 'update', last_commit: { id: 'def' } },
      changes: { draft: { previous: true, current: false } },
    });
    expect(readyForReview.status).toBe(202);
    expect(requestSpy).toHaveBeenCalledExactlyOnceWith(repo.id, { prNumber: 7, headSha: 'def' });
  });

  it('AC-10: another merge_request action schedules nothing', async () => {
    const repo = await instantRepo();

    const response = await deliver(repo.id, repo.secret, {
      object_attributes: { iid: 7, action: 'close', last_commit: { id: 'abc' } },
    });

    expect(response.status).toBe(202);
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('AC-11: a note delivery, a non-object body and an open body without last_commit answer 202 with { received: true }', async () => {
    const repo = await instantRepo();

    const note = await deliver(repo.id, repo.secret, { object_kind: 'note', object_attributes: {} });
    expect(note.status).toBe(202);
    expect(data<{ received: boolean }>(note)).toEqual({ received: true });

    const notAnObject = await deliverRaw(repo.id, repo.secret, JSON.stringify('not-an-object'));
    expect(notAnObject.status).toBe(202);
    expect(data<{ received: boolean }>(notAnObject)).toEqual({ received: true });

    const noLastCommit = await deliver(repo.id, repo.secret, {
      object_attributes: { iid: 7, action: 'open' },
    });
    expect(noLastCommit.status).toBe(202);
    expect(data<{ received: boolean }>(noLastCommit)).toEqual({ received: true });

    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('wire requirement: an authenticated body missing a field the route reads is accepted and dropped', async () => {
    const repo = await instantRepo();
    const bodies = [
      // No object_attributes at all: nothing names a merge request.
      { object_kind: 'merge_request' },
      // An iid that is not a number: no merge request this route can name.
      { object_kind: 'merge_request', object_attributes: { iid: 'seven', action: 'open', last_commit: { id: 'abc' } } },
      // A last_commit without its id.
      { object_kind: 'merge_request', object_attributes: { iid: 7, action: 'open', last_commit: {} } },
    ];

    for (const body of bodies) {
      const response = await deliverRaw(repo.id, repo.secret, JSON.stringify(body));
      expect(response.status).toBe(202);
      expect(data<{ received: boolean }>(response)).toEqual({ received: true });
    }
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('AC-14: with prReviewEnabled or sweepEnabled false a valid delivery answers 202 and schedules nothing', async () => {
    const repo = await instantRepo();

    fleetConfig().prReviewEnabled = false;
    const noReview = await deliver(repo.id, repo.secret);
    expect(noReview.status).toBe(202);
    expect(data<{ received: boolean }>(noReview)).toEqual({ received: true });

    acceptDeliveries();
    fleetConfig().sweepEnabled = false;
    const noSweep = await deliver(repo.id, repo.secret);
    expect(noSweep.status).toBe(202);
    expect(data<{ received: boolean }>(noSweep)).toEqual({ received: true });

    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('AC-14: the kill switches are read only after the delivery is authenticated', async () => {
    const repo = await instantRepo();
    fleetConfig().prReviewEnabled = false;
    fleetConfig().sweepEnabled = false;

    // A wrong token is still a 401: an unauthenticated caller learns nothing about these switches.
    expect((await deliver(repo.id, 'wrong-token')).status).toBe(401);
  });
});
