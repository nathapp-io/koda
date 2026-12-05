import request from 'supertest';
import { promises as dns } from 'node:dns';
import { isIP } from 'node:net';
import type { NathApplication } from '@nathapp/nestjs-app';
import { APPROVAL_REDEEM_HEADER } from '../../../src/approvals/route/approval-gated.decorator';
import { grantKeys } from '../../../src/approvals/test-helpers/approval-fixtures';
import { decryptToken, encryptToken } from '../../../src/common/utils/encryption.util';
import { EMAIL_CFG, type IEmailConfig } from '../../../src/config/email.config';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import { GitLabAccessChecker } from '../../../src/fleet/git-broker/gitlab-access-checker';
import { ReviewRepoScheduler } from '../../../src/fleet/reviews/review-repo-scheduler';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { PermissionCache } from '../../../src/permissions/permission-cache';
import { canRunDbTests } from '../../helpers/test-environment';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data, resetThrottle, TEST_PASSWORD } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';

/**
 * US-006 (auto-review-trigger) — `POST /api/fleet/repos/:id/gitlab-webhook-secret` over real HTTP,
 * and the delivery the secret it hands out authenticates.
 *
 * The secret is a redeemable write, so the cases below walk the whole approval path: an agent under
 * no policy opens a pending request, a decider approves it, and the requester redeems it — the one
 * answer that ever carries the plaintext secret. The stored row keeps ciphertext only, and the
 * GitLab delivery route (US-006) is the reader that proves which secret is stored right now.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/fleet-gitlab-webhook-secret.integration.spec.ts
 */
const describeIntegration = canRunDbTests() ? describe : describe.skip;

/** A 32-byte key, hex-encoded, as `encryptToken` expects; set before the app boots. */
const ENC_KEY = 'e'.repeat(64);
/** A fresh 32-byte secret in base64url is 43 characters, all of them URL-safe. */
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
/** The public base URL the secret's `url` hangs off. */
const HOOK_BASE = 'https://hooks.koda.example/api';

interface Pending { id: string; permissionKey: string; projectId: string | null; redeem: boolean }
interface Issued { url: string; secret: string }
interface Detail { input: Record<string, unknown>; result: unknown; status: string }

describeIntegration('the GitLab review webhook secret (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let root: string;
  let rootId: string;
  let agent: string;
  let projectId: string;
  let seq = 0;
  let scheduler: ReviewRepoScheduler;
  let requestSpy: ReturnType<typeof vi.spyOn>;
  let dnsLookup: ReturnType<typeof vi.spyOn>;
  let savedEnv: string | undefined;
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const fleetConfig = (): IFleetConfig => app.get<IFleetConfig>(FLEET_CFG, { strict: false });
  const emailConfig = (): IEmailConfig => app.get<IEmailConfig>(EMAIL_CFG, { strict: false });

  /** The route this story adds, and the delivery route that reads the secret it stores. */
  const secretPath = (repoId: string) => `/api/fleet/repos/${repoId}/gitlab-webhook-secret`;
  const deliveryPath = (repoId: string) => `/api/fleet/webhooks/gitlab/${repoId}`;

  const pending = (response: request.Response) => {
    expect(response.status).toBe(202);
    const summary = data<Pending>(response);
    expect(summary).toMatchObject({ permissionKey: 'fleet.repo.credentials.update', projectId: null, redeem: true });
    return summary;
  };
  const approve = (id: string) =>
    request(server).post(`/api/approvals/${id}/decisions`).set(auth(root)).send({ decision: 'approve' }).expect(200);
  const detail = async (id: string) =>
    data<Detail>(await request(server).get(`/api/approvals/${id}`).set(auth(root)).expect(200));

  /** An agent's call: it opens the request, and redeems it once approved. */
  const openSecret = (repoId: string) =>
    request(server).post(secretPath(repoId)).set(auth(agent)).then(pending);
  const redeemSecret = (repoId: string, requestId: string) =>
    request(server).post(secretPath(repoId)).set(auth(agent)).set(APPROVAL_REDEEM_HEADER, requestId);

  const storedCredential = (repoId: string) =>
    db.fleetRepoGitlabCredential.findUniqueOrThrow({ where: { repoId } });

  /**
   * A registered GitLab repo with its credential row. `webhookSecret` sets the stored secret the
   * delivery route compares against; `null` leaves the column empty, and the string is encrypted the
   * way the store writes it, so the route's own decryption is what the case exercises.
   */
  const gitlabRepo = async (
    over: Record<string, unknown> = {},
    webhookSecret: string | null = null,
  ): Promise<string> => {
    const row = await db.fleetRepo.create({
      data: {
        projectId, provider: 'gitlab', owner: 'infra', name: `hooks-${++seq}`, defaultBranch: 'main',
        host: 'https://gitlab.example.com', createdById: rootId,
        autoReview: true, autoReviewTrigger: 'instant',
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
        encryptedWebhookSecret: webhookSecret === null ? null : encryptToken(webhookSecret, ENC_KEY),
      },
    });
    return row.id;
  };

  /** One GitLab merge-request delivery, authenticated with `token`. */
  const deliver = (repoId: string, token: string, over: Record<string, unknown> = {}) =>
    request(server)
      .post(deliveryPath(repoId))
      .set('Content-Type', 'application/json')
      .set('X-Gitlab-Token', token)
      .send(JSON.stringify({
        object_kind: 'merge_request',
        object_attributes: { iid: 7, action: 'open', last_commit: { id: 'abc' } },
        ...over,
      }));

  /** This deployment accepts deliveries and holds a public hook URL, as an admin sets them. */
  const acceptDeliveries = (): void => {
    fleetConfig().prReviewEnabled = true;
    fleetConfig().sweepEnabled = true;
    fleetConfig().webhookPublicUrl = HOOK_BASE;
  };

  beforeAll(async () => {
    savedEnv = process.env['VCS_ENCRYPTION_KEY'];
    process.env['VCS_ENCRYPTION_KEY'] = ENC_KEY;
    dnsLookup = vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '192.168.1.20', family: isIP('192.168.1.20') },
    ] as never);
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    db = fixtureDb(app) as unknown as PrismaClient;
    scheduler = app.get(ReviewRepoScheduler, { strict: false });
    requestSpy = vi.spyOn(scheduler, 'request').mockResolvedValue(undefined);

    root = data<{ accessToken: string }>(
      await request(server).post('/api/auth/register').send({ email: 'root@koda.test', name: 'Root', password: TEST_PASSWORD }).expect(201),
    ).accessToken;
    rootId = (await db.user.findUniqueOrThrow({ where: { email: 'root@koda.test' } })).id;
    await request(server).post('/api/projects').set(auth(root)).send({ name: 'Ops', slug: 'ops', key: 'OPS' }).expect(201);
    projectId = (await db.project.findUniqueOrThrow({ where: { slug: 'ops' } })).id;

    const created = data<{ agent: { id: string }; apiKey: string }>(
      await request(server).post('/api/agents').set(auth(root))
        .send({ name: 'secret-maker', slug: 'secret-maker', capabilities: ['typescript'] }).expect(201),
    );
    agent = created.apiKey;
    await grantKeys(db, { type: 'AGENT', id: created.agent.id }, ['fleet.repo.credentials.update'], null);

    // The rotation route (AC-15) verifies the new token against the forge; gitlab.com is not served
    // locally, so the client is stubbed while the host rule (see the dns stub above) stays strict.
    const checker = app.get(GitLabAccessChecker, { strict: false });
    vi.spyOn(checker, 'getTokenSelf').mockResolvedValue({ scopes: ['api', 'write_repository'], expiresAt: null });
    vi.spyOn(checker, 'getCurrentUser').mockResolvedValue({ id: 12, username: 'koda-bot-2', bot: true });
    vi.spyOn(checker, 'findProject').mockResolvedValue({ id: 42, owner: 'infra', name: 'deploy', defaultBranch: 'main', accessLevel: 30 });
    acceptDeliveries();
  }, 90_000);

  beforeEach(async () => {
    resetThrottle(app);
    requestSpy.mockClear();
    acceptDeliveries();
    emailConfig().webPublicUrl = null;
    await db.approvalRequest.deleteMany();
    await db.auditEntry.deleteMany({ where: { key: 'fleet.repo.credentials.update' } });
    await app.get(PermissionCache).invalidate();
  });

  afterAll(async () => {
    requestSpy?.mockRestore();
    dnsLookup.mockRestore();
    await app?.close();
    if (savedEnv === undefined) delete process.env['VCS_ENCRYPTION_KEY'];
    else process.env['VCS_ENCRYPTION_KEY'] = savedEnv;
  });

  it('AC-1: a redeemed call answers a 43-character secret and the URL it belongs to', async () => {
    const repoId = await gitlabRepo();
    const opened = await openSecret(repoId);
    await approve(opened.id);

    const res = await redeemSecret(repoId, opened.id).expect(200);

    const issued = data<Issued>(res);
    expect(issued.secret).toMatch(SECRET_RE);
    expect(issued.secret).toHaveLength(43);
    expect(issued.url).toBe(`${HOOK_BASE}/fleet/webhooks/gitlab/${repoId}`);
  });

  it('AC-2: the stored webhook secret is the ciphertext of the returned secret, never the secret', async () => {
    const repoId = await gitlabRepo();
    const opened = await openSecret(repoId);
    await approve(opened.id);
    const issued = data<Issued>(await redeemSecret(repoId, opened.id).expect(200));

    const stored = await storedCredential(repoId);

    expect(stored.encryptedWebhookSecret).not.toBe(issued.secret);
    expect(decryptToken(stored.encryptedWebhookSecret ?? '', ENC_KEY)).toBe(issued.secret);
  });

  it('AC-3: after a second regeneration a delivery carrying the first secret answers 401', async () => {
    const repoId = await gitlabRepo();
    const first = await openSecret(repoId);
    await approve(first.id);
    const firstSecret = data<Issued>(await redeemSecret(repoId, first.id).expect(200)).secret;

    // The secret the first call handed out authenticates a delivery.
    expect((await deliver(repoId, firstSecret)).status).toBe(202);

    const second = await openSecret(repoId);
    await approve(second.id);
    const secondSecret = data<Issued>(await redeemSecret(repoId, second.id).expect(200)).secret;

    // Regeneration replaces the stored secret: the old one is refused from that moment on.
    expect(secondSecret).not.toBe(firstSecret);
    expect((await deliver(repoId, firstSecret)).status).toBe(401);
    expect((await deliver(repoId, secondSecret)).status).toBe(202);
  });

  it('AC-4: a GitHub repo is a 400 repo_not_gitlab', async () => {
    const githubRepo = await db.fleetRepo.create({
      data: {
        projectId, provider: 'github', owner: 'acme', name: `app-${++seq}`, defaultBranch: 'trunk',
        githubInstallationId: BigInt(77), createdById: rootId,
      },
    });

    const res = await request(server).post(secretPath(githubRepo.id)).set(auth(root)).expect(400);

    expect(res.body.message).toBe('This repository is not a GitLab repository');
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('AC-4: a GitLab repo without a credential row is a 400 gitlab_credentials_required', async () => {
    const row = await db.fleetRepo.create({
      data: {
        projectId, provider: 'gitlab', owner: 'infra', name: `bare-${++seq}`, defaultBranch: 'main',
        host: 'https://gitlab.example.com', createdById: rootId,
      },
    });

    const res = await request(server).post(secretPath(row.id)).set(auth(root)).expect(400);

    expect(res.body.message).toBe('This GitLab repository has no stored credential yet');
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('AC-4: without a webhook base URL the route is a 400 webhook_url_unset', async () => {
    const repoId = await gitlabRepo();
    fleetConfig().webhookPublicUrl = null;
    emailConfig().webPublicUrl = null;

    const res = await request(server).post(secretPath(repoId)).set(auth(root)).expect(400);

    expect(res.body.message).toBe('No public webhook URL is configured (FLEET_WEBHOOK_PUBLIC_URL)');
    // Nothing was written: the refusal precedes the secret generation.
    expect((await storedCredential(repoId)).encryptedWebhookSecret).toBeNull();
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('AC-12: a redeemed call records an audit entry with summary "webhook secret regenerated"', async () => {
    const repoId = await gitlabRepo();
    const opened = await openSecret(repoId);
    await approve(opened.id);
    const issued = data<Issued>(await redeemSecret(repoId, opened.id).expect(200));

    const entries = await db.auditEntry.findMany({ where: { key: 'fleet.repo.credentials.update', resourceId: repoId } });

    expect(entries).toHaveLength(1);
    expect(entries[0].summary).toBe('webhook secret regenerated');
    // The audit entry names the write, never the secret it wrote.
    expect(JSON.stringify(entries)).not.toContain(issued.secret);
  });

  it('AC-13: the approval request behind a redeemed call stores a null result', async () => {
    const repoId = await gitlabRepo();
    const opened = await openSecret(repoId);
    await approve(opened.id);
    const issued = data<Issued>(await redeemSecret(repoId, opened.id).expect(200));

    const stored = await detail(opened.id);

    expect(stored.status).toBe('executed');
    expect(stored.result).toBeNull();
    // The one-time secret exists in the redemption's answer only.
    expect(JSON.stringify(stored)).not.toContain(issued.secret);
    expect(stored.input).toEqual({ id: repoId });
  });

  it('AC-15: rotating the tokens through the credential route keeps the stored webhook secret working', async () => {
    const repoId = await gitlabRepo();
    const opened = await openSecret(repoId);
    await approve(opened.id);
    const issued = data<Issued>(await redeemSecret(repoId, opened.id).expect(200));
    const before = await storedCredential(repoId);

    await request(server).patch(`/api/fleet/repos/${repoId}/gitlab-credentials`).set(auth(root))
      .send({ writeToken: 'glpat-write-2' }).expect(200);

    const after = await storedCredential(repoId);
    // The rotation replaced the write token and left the independently stored webhook secret alone.
    expect(decryptToken(after.encryptedWriteToken, ENC_KEY)).toBe('glpat-write-2');
    expect(decryptToken(after.encryptedReadToken, ENC_KEY)).toBe('glpat-read');
    expect(after.encryptedWebhookSecret).toBe(before.encryptedWebhookSecret);

    // The delivery still authenticates with the unchanged secret, and it still reaches the scheduler.
    const res = await deliver(repoId, issued.secret);
    expect(res.status).toBe(202);
    expect(data<{ received: boolean }>(res)).toEqual({ received: true });
    expect(requestSpy).toHaveBeenCalledExactlyOnceWith(repoId, { prNumber: 7, headSha: 'abc' });
  });
});
