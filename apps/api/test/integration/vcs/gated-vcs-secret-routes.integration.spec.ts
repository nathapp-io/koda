import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { APPROVAL_REDEEM_HEADER } from '../../../src/approvals/route/approval-gated.decorator';
import { grantKeys } from '../../../src/approvals/test-helpers/approval-fixtures';
import { encryptToken } from '../../../src/common/utils/encryption.util';
import { PermissionCache } from '../../../src/permissions/permission-cache';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { seedFleetHttpAgent, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';
import { seedVcsConnection } from '../../helpers/seed-vcs-connection';
import { canRunDbTests } from '../../helpers/test-environment';

const describeIntegration = canRunDbTests() ? describe : describe.skip;
/** A 32-byte key, hex-encoded, as `encryptToken` expects; stubbed before the app boots. */
const ENCRYPTION_KEY = 'ab'.repeat(32);
interface Pending { id: string; permissionKey: string; projectId: string | null; redeem: boolean }
interface Created { webhookSecret: string; repoName: string }
interface Detail { input: Record<string, unknown>; result: unknown; status: string }

/**
 * US-003's approval behaviour for the VCS secret routes, over the legacy record's rotation.
 *
 * US-012 removed the PAT create and update routes, so the record each case rotates is seeded straight
 * into the table (`seedVcsConnection`) instead of being created through the API. What is left is the
 * `gate-secret` contract of the rotation: a request stores the connection it read, an approved request
 * releases the call, and a redemption after the connection was replaced mismatches instead of rotating
 * the replacement's secret.
 */
describeIntegration('gated VCS secret routes', () => {
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  let world: FleetHttpWorld;
  let agent: Awaited<ReturnType<typeof seedFleetHttpAgent>>;
  let p: { id: string; slug: string };
  let repoSeq = 0;
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const root = () => auth(world.tokens.root);
  const agentAuth = () => auth(agent.apiKey);
  const vcsPath = () => `/api/projects/${p.slug}/vcs`;
  const rotatePath = () => `${vcsPath()}/webhook-secret/rotate`;
  const rotate = (redeem?: string) => {
    const call = request(server()).post(rotatePath()).set(agentAuth());
    return redeem === undefined ? call : call.set(APPROVAL_REDEEM_HEADER, redeem);
  };
  const rootRotate = () => request(server()).post(rotatePath()).set(root());
  /** The project's legacy record; each rotation case needs its own row. */
  const seedConnection = (over: Record<string, unknown> = {}) => seedVcsConnection(db, {
    projectId: p.id, provider: 'github', repoOwner: 'acme', repoName: `widgets${++repoSeq}`,
    encryptedToken: encryptToken('sealed-token', ENCRYPTION_KEY), syncMode: 'off', allowedAuthors: '[]', pollingIntervalMs: 600000,
    webhookSecret: 'ab'.repeat(16), isActive: true, ...over,
  });
  const pending = (response: request.Response) => {
    expect(response.status).toBe(202);
    return data<Pending>(response);
  };
  const approve = (id: string) =>
    request(server()).post(`/api/approvals/${id}/decisions`).set(root()).send({ decision: 'approve' }).expect(200);
  const detail = async (id: string) =>
    data<Detail>(await request(server()).get(`/api/approvals/${id}`).set(root()).expect(200));
  const connection = () => db.vcsConnection.findFirst({ where: { projectId: p.id, fleetRepoId: null } });
  const message = (key: string, status: string) => {
    const catalog = JSON.parse(readFileSync(join(__dirname, '../../../src/i18n/en/approvals.json'), 'utf8')) as Record<string, Record<string, string>>;
    return catalog[key][status];
  };

  beforeAll(async () => {
    vi.stubEnv('VCS_ENCRYPTION_KEY', ENCRYPTION_KEY);
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    p = data<{ id: string; slug: string }>(
      await request(server()).post('/api/projects').set(root()).send({ slug: 'gated-vcs', key: 'GVC', name: 'gated-vcs' }).expect(201),
    );
    agent = await seedFleetHttpAgent(server(), world.tokens.root);
  }, 60_000);
  beforeEach(async () => {
    resetThrottle(app);
    await db.approvalDecision.deleteMany();
    await db.approvalRequest.deleteMany();
    await db.vcsConnection.deleteMany({ where: { projectId: p.id } });
    await grantKeys(db, { type: 'AGENT', id: agent.id }, [
      'project.read', 'vcs.connection.read', 'vcs.webhook-secret.rotate',
    ], p.id);
    await app.get(PermissionCache).invalidate();
  });
  afterAll(async () => { await app?.close(); vi.unstubAllEnvs(); });

  it('US-012: the PAT create and update routes no longer exist', async () => {
    await request(server()).post(vcsPath()).set(root())
      .send({ provider: 'github', repoOwner: 'acme', repoName: 'widgets', token: 'tok-1', syncMode: 'off' })
      .expect(404);
    await request(server()).patch(vcsPath()).set(root()).send({ syncMode: 'polling' }).expect(404);
    expect(await connection()).toBeNull();
  });

  it('US-003 AC-6: rotation opens pending, and redeeming it returns a new secret', async () => {
    const seeded = await seedConnection();
    const before = seeded.webhookSecret;

    const summary = pending(await rotate());
    expect(summary).toMatchObject({ permissionKey: 'vcs.webhook-secret.rotate', redeem: true });

    await approve(summary.id);
    const rotated = data<Created>(await rotate(summary.id).expect(200));

    expect(rotated.webhookSecret).toEqual(expect.any(String));
    expect(rotated.webhookSecret.length).toBeGreaterThan(0);
    expect(rotated.webhookSecret).not.toBe(before);
    expect((await connection())?.webhookSecret).toBe(rotated.webhookSecret);
  });

  it('US-003 AC-7: a rotation request stores the connection and answers only rotated', async () => {
    const seeded = await seedConnection();
    const summary = pending(await rotate());
    await approve(summary.id);
    await rotate(summary.id).expect(200);

    const stored = await detail(summary.id);

    expect(stored.input).toEqual({ slug: p.slug, projectId: p.id, connectionId: seeded.id });
    expect(stored.result).toEqual({ rotated: true });
  });

  it('US-003 AC-8: a rotation redeemed after the connection was replaced mismatches, stays approved', async () => {
    await seedConnection();
    const summary = pending(await rotate());
    await approve(summary.id);

    await db.vcsConnection.deleteMany({ where: { projectId: p.id } });
    const replacement = await seedConnection();
    const replacementSecret = replacement.webhookSecret;

    const response = await rotate(summary.id).expect(409);

    expect(response.body.message).toBe(message('redeemMismatch', '409'));
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: summary.id } })).status).toBe('approved');
    expect((await connection())?.webhookSecret).toBe(replacementSecret);
  });

  it('US-003 AC-9: root rotates at once, opening no request', async () => {
    const seeded = await seedConnection();

    const rotated = data<Created>(await rootRotate().expect(200));

    expect(rotated.webhookSecret.length).toBeGreaterThan(0);
    expect(rotated.webhookSecret).not.toBe(seeded.webhookSecret);
    expect(await db.approvalRequest.count()).toBe(0);
  });
});
