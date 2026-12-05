import { createHmac } from 'node:crypto';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { ReviewRepoScheduler } from '../../../src/fleet/reviews/review-repo-scheduler';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { canRunDbTests } from '../../helpers/test-environment';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';

/**
 * US-005 (auto-review-trigger) — `POST /api/fleet/webhooks/github` over real HTTP.
 *
 * Every request enters through the app booted by `bootHttpApp`, so the global guards, the raw-body
 * capture and the route's own signature check all run; only the repo lookup and the per-repo
 * scheduler are collaborators of this story, and the scheduler is spied on so a delivery that reaches
 * it never starts a real pass. The signature is computed here, independently of the API: HMAC-SHA256
 * over the exact JSON string that is sent, keyed by the App's webhook secret.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/fleet-github-review-webhook.integration.spec.ts
 */
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const ROUTE = '/api/fleet/webhooks/github';
const SECRET = 'github-app-webhook-secret-us005-0123456789';
const INSTALLATION_ID = 77;

/** The repo row a delivery names by `owner/name`. */
interface RepoRow {
  id: string;
  owner: string;
  name: string;
}

describeIntegration('GitHub review webhook (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let projectId: string;
  let scheduler: ReviewRepoScheduler;
  let seq = 0;
  let spies: { request: ReturnType<typeof vi.spyOn> };
  let savedConfig: Pick<IFleetConfig, 'githubAppWebhookSecret' | 'prReviewEnabled' | 'sweepEnabled'>;

  const server = () => app.getHttpServer();
  const fleetConfig = (): IFleetConfig => app.get<IFleetConfig>(FLEET_CFG, { strict: false });

  /** `sha256=<hex HMAC>` over the exact string that goes on the wire. */
  const sign = (body: string, secret: string = SECRET): string =>
    `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

  /**
   * One delivery. The signed bytes are always the sent string: a case that wants a mismatch signs
   * something else through `signature`.
   */
  const post = (
    body: string,
    options: { event?: string | null; signature?: string } = {},
  ) => {
    const pending = request(server())
      .post(ROUTE)
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', options.signature ?? sign(body));
    if (options.event !== null) pending.set('X-GitHub-Event', options.event ?? 'pull_request');
    return pending.send(body);
  };

  /** A `pull_request` delivery for the repo, with the fields the route reads. */
  const pullRequest = (repo: RepoRow, over: Record<string, unknown> = {}) => ({
    action: 'opened',
    installation: { id: INSTALLATION_ID },
    repository: { full_name: `${repo.owner}/${repo.name}` },
    pull_request: { number: 7, head: { sha: 'abc' } },
    ...over,
  });

  const deliver = (
    repo: RepoRow,
    over: Record<string, unknown> = {},
    options: { event?: string | null; signature?: string } = {},
  ) => post(JSON.stringify(pullRequest(repo, over)), options);

  /** A fresh repo every case reads and no case shares. */
  const repo = (over: Record<string, unknown> = {}) => db.fleetRepo.create({
    data: {
      projectId, provider: 'github', owner: 'acme', name: `hook-${++seq}`,
      defaultBranch: 'main', githubInstallationId: BigInt(INSTALLATION_ID), createdById: 'seed',
      autoReview: false,
      ...over,
    },
  });

  /** An auto-review repo on the instant trigger: the one shape a delivery may act on. */
  const instantRepo = (over: Record<string, unknown> = {}) =>
    repo({ autoReview: true, autoReviewTrigger: 'instant', ...over });

  /**
   * The state every case starts from: this deployment takes deliveries (the App secret), and both
   * kill switches are on. The test fleet config ships all three off, and a case that turns one off
   * is restored by the next case's call.
   */
  const acceptDeliveries = (): void => {
    const cfg = fleetConfig();
    cfg.githubAppWebhookSecret = SECRET;
    cfg.prReviewEnabled = true;
    cfg.sweepEnabled = true;
  };

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false, ownerEmail: null });
    db = fixtureDb(app) as unknown as PrismaClient;
    scheduler = app.get(ReviewRepoScheduler, { strict: false });
    // The whole config is restored once, after the last case: the fleet config object is shared with
    // every other module of this boot.
    const cfg = fleetConfig();
    savedConfig = {
      githubAppWebhookSecret: cfg.githubAppWebhookSecret,
      prReviewEnabled: cfg.prReviewEnabled,
      sweepEnabled: cfg.sweepEnabled,
    };
    acceptDeliveries();
    // A delivery that reaches the scheduler never starts a real pass: the route's whole job is the
    // hand-off, and `ReviewRepoScheduler.request` is what this suite asserts on.
    spies = { request: vi.spyOn(scheduler, 'request').mockResolvedValue(undefined) };
    const project = await db.project.create({ data: { name: 'Webhook', slug: 'webhook-gh', key: 'WHG' } });
    projectId = project.id;
  }, 90_000);

  beforeEach(() => {
    spies.request.mockClear();
    acceptDeliveries();
  });

  afterAll(async () => {
    spies?.request.mockRestore();
    if (savedConfig !== undefined) Object.assign(fleetConfig(), savedConfig);
    await app?.close();
  });

  it('AC-1: without a GitHub App webhook secret the route is a 404 and nothing is dispatched', async () => {
    const target = await instantRepo();
    // The same delivery is accepted while the secret is set, so the 404 below is this route's own
    // refusal and not the 404 of a route that does not exist.
    expect((await deliver(target)).status).toBe(202);
    spies.request.mockClear();

    fleetConfig().githubAppWebhookSecret = null;
    const response = await deliver(target);

    expect(response.status).toBe(404);
    expect(JSON.stringify(response.body)).toContain('GitHub review webhook is not configured');
    expect(spies.request).not.toHaveBeenCalled();
  });

  it('AC-2: a signature over other bytes, or an invalid signature, answers 401', async () => {
    const target = await instantRepo();
    const sent = JSON.stringify(pullRequest(target));

    const otherBytes = await post(sent, { signature: sign(`${sent} `) });
    expect(otherBytes.status).toBe(401);

    const otherSecret = await post(sent, { signature: sign(sent, 'another-secret') });
    expect(otherSecret.status).toBe(401);

    const malformed = await post(sent, { signature: 'sha256=0123456789abcdef' });
    expect(malformed.status).toBe(401);

    const differentLength = await post(sent, { signature: 'sha256=abc' });
    expect(differentLength.status).toBe(401);

    const absent = await post(sent, { signature: '' });
    expect(absent.status).toBe(401);

    expect(spies.request).not.toHaveBeenCalled();
  });

  it('AC-3: a correctly signed delivery with no X-GitHub-Event header answers 400', async () => {
    const target = await instantRepo();

    const response = await deliver(target, {}, { event: null });

    expect(response.status).toBe(400);
    expect(spies.request).not.toHaveBeenCalled();
  });

  it('AC-4: a correctly signed push delivery does not dispatch', async () => {
    const target = await instantRepo();

    const response = await post(JSON.stringify({
      ref: 'refs/heads/main',
      repository: { full_name: `${target.owner}/${target.name}` },
      installation: { id: INSTALLATION_ID },
    }), { event: 'push' });

    expect(response.status).toBe(202);
    expect(spies.request).not.toHaveBeenCalled();
  });

  it('AC-5: a correctly signed pull_request delivery whose action is closed does not dispatch', async () => {
    const target = await instantRepo();

    const response = await deliver(target, { action: 'closed' });

    expect(response.status).toBe(202);
    expect(spies.request).not.toHaveBeenCalled();
  });

  it.each(['opened', 'reopened', 'synchronize', 'ready_for_review'])(
    'AC-8 setup: a correctly signed %s delivery on an instant repo dispatches',
    async (action) => {
      const target = await instantRepo();

      const response = await deliver(target, { action });

      expect(response.status).toBe(202);
      expect(spies.request).toHaveBeenCalledTimes(1);
    },
  );

  it('AC-6: an installation.id that is not the repo row\'s does not dispatch', async () => {
    const target = await instantRepo();

    const response = await deliver(target, { installation: { id: INSTALLATION_ID + 1 } });

    expect(response.status).toBe(202);
    expect(spies.request).not.toHaveBeenCalled();
  });

  it('AC-7: an auto-review repo on the interval trigger answers 202 with { received: true } and does not dispatch', async () => {
    const target = await repo({ autoReview: true, autoReviewTrigger: 'interval', autoReviewIntervalMinutes: 15 });

    const response = await deliver(target);

    expect(response.status).toBe(202);
    expect(data<{ received: boolean }>(response)).toEqual({ received: true });
    expect(spies.request).not.toHaveBeenCalled();
  });

  it('AC-8: a synchronize delivery names the PR and head it dispatches for', async () => {
    const target = await instantRepo();

    const response = await deliver(target, {
      action: 'synchronize',
      pull_request: { number: 7, head: { sha: 'abc' } },
    });

    expect(response.status).toBe(202);
    expect(data<{ received: boolean }>(response)).toEqual({ received: true });
    expect(spies.request).toHaveBeenCalledExactlyOnceWith(target.id, { prNumber: 7, headSha: 'abc' });
  });

  it('AC-9: a full name that differs only in case from the stored owner/name dispatches once', async () => {
    const target = await instantRepo({ owner: 'Acme', name: `Rev-${++seq}` });

    const response = await post(JSON.stringify(pullRequest(target, {
      repository: { full_name: `${target.owner.toUpperCase()}/${target.name.toLowerCase()}` },
    })));

    expect(response.status).toBe(202);
    expect(spies.request).toHaveBeenCalledExactlyOnceWith(target.id, { prNumber: 7, headSha: 'abc' });
  });

  it('AC-10: a repo with autoReview false, or an unknown repo, answers 202 with { received: true } and does not dispatch', async () => {
    const off = await repo({ autoReview: false, autoReviewTrigger: 'instant' });

    const offResponse = await deliver(off);
    expect(offResponse.status).toBe(202);
    expect(data<{ received: boolean }>(offResponse)).toEqual({ received: true });

    const unknown = await post(JSON.stringify({
      action: 'opened',
      installation: { id: INSTALLATION_ID },
      repository: { full_name: `acme/not-registered-${++seq}` },
      pull_request: { number: 7, head: { sha: 'abc' } },
    }));
    expect(unknown.status).toBe(202);
    expect(data<{ received: boolean }>(unknown)).toEqual({ received: true });

    expect(spies.request).not.toHaveBeenCalled();
  });

  it('AC-11: with prReviewEnabled false an instant delivery answers 202 and does not dispatch', async () => {
    const target = await instantRepo();
    fleetConfig().prReviewEnabled = false;

    const response = await deliver(target);

    expect(response.status).toBe(202);
    expect(data<{ received: boolean }>(response)).toEqual({ received: true });
    expect(spies.request).not.toHaveBeenCalled();
  });

  it('AC-11: with sweepEnabled false an instant delivery answers 202 and does not dispatch', async () => {
    const target = await instantRepo();
    fleetConfig().sweepEnabled = false;

    const response = await deliver(target);

    expect(response.status).toBe(202);
    expect(data<{ received: boolean }>(response)).toEqual({ received: true });
    expect(spies.request).not.toHaveBeenCalled();
  });

  it('AC-12: a correctly signed delivery with no pull_request object answers 202 with { received: true }', async () => {
    const target = await instantRepo();
    const payload = pullRequest(target);
    delete (payload as { pull_request?: unknown }).pull_request;

    const response = await post(JSON.stringify(payload), { event: 'pull_request' });

    expect(response.status).toBe(202);
    expect(data<{ received: boolean }>(response)).toEqual({ received: true });
    expect(spies.request).not.toHaveBeenCalled();
  });

  it('AC-12: a correctly signed non-object JSON body with an X-GitHub-Event header answers 202 with { received: true }', async () => {
    const response = await post(JSON.stringify('not-an-object'), { event: 'pull_request' });

    expect(response.status).toBe(202);
    expect(data<{ received: boolean }>(response)).toEqual({ received: true });
    expect(spies.request).not.toHaveBeenCalled();
  });

  /**
   * The wire requirement behind AC-12: authentication precedes the shape checks, so a delivery that is
   * missing a field the route reads — or carries one of another type — is accepted and dropped. None of
   * these may become a 4xx, because GitHub would retry a delivery that can never be read.
   */
  it('wire requirement: a signed delivery missing the fields the route reads answers 202 and does nothing', async () => {
    const target = await instantRepo();
    const deliveries = [
      // No `repository` at all: nothing to resolve to a repo.
      { action: 'opened', installation: { id: INSTALLATION_ID } },
      // An action that is not a string: no event this route classifies.
      { action: 42, installation: { id: INSTALLATION_ID }, repository: { full_name: `${target.owner}/${target.name}` } },
      // A pull request without its head: no PR and head to hand off.
      { action: 'opened', installation: { id: INSTALLATION_ID }, repository: { full_name: `${target.owner}/${target.name}` }, pull_request: { number: 7 } },
    ];

    for (const payload of deliveries) {
      const response = await post(JSON.stringify(payload), { event: 'pull_request' });
      expect(response.status).toBe(202);
      expect(data<{ received: boolean }>(response)).toEqual({ received: true });
    }
    expect(spies.request).not.toHaveBeenCalled();
  });
});
