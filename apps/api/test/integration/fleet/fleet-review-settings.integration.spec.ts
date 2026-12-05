import { canRunDbTests } from '../../helpers/test-environment';
/**
 * US-002 — the instance review timing: `GET` / `PATCH /api/fleet/review-settings`.
 *
 * The read answers the timing and the webhook facts an admin needs to switch instant mode on; a
 * missing row is the documented default (`interval` / 5) and reading must not create one. The write
 * is a global, approvable write: a human with `fleet.repo.review.configure` runs it and answers the
 * new setting; an agent under a human-approval policy opens a request and changes nothing until a
 * human approves, after which the setting is stored and audited.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/fleet-review-settings.integration.spec.ts
 */
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { grantKeys } from '../../../src/approvals/test-helpers/approval-fixtures';
import { PermissionCache } from '../../../src/permissions/permission-cache';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { seedFleetHttpAgent, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const KEY = 'fleet.repo.review.configure';
/** The public base URL this boot is given, so the webhook URLs are the ones a deployment would show. */
const WEBHOOK_BASE = 'https://hooks.example/api';
const WEBHOOK_SECRET = 'webhook-secret-for-review-settings';

interface SettingsBody {
  trigger: 'interval' | 'instant';
  intervalMinutes: number;
  githubWebhookUrl: string | null;
  githubWebhookConfigured: boolean;
  webhookBaseUrl: string | null;
}
interface Pending { id: string; permissionKey: string; projectId: string | null }
interface Decided { status: string; result: unknown }

describeIntegration('fleet review settings routes (PG)', () => {
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  let world: FleetHttpWorld;
  let agent: Awaited<ReturnType<typeof seedFleetHttpAgent>>;
  const previousEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = ['FLEET_WEBHOOK_PUBLIC_URL', 'GITHUB_APP_WEBHOOK_SECRET'];
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const get = (token?: string) => request(server()).get('/api/fleet/review-settings').set(auth(token ?? world.tokens.root));
  const patch = (body: unknown, token?: string) =>
    request(server()).patch('/api/fleet/review-settings').set(auth(token ?? world.tokens.root)).send(body);
  /** The one stored row, or null when nothing was ever written. */
  const stored = () => db.fleetReviewSetting.findUnique({ where: { id: 'default' } });

  /** The policy that makes an agent's settings write wait for a human (AC-3). */
  const humanPolicy = () => db.approvalPolicy.create({
    data: {
      selector: `*|${KEY}|type:AGENT`, projectId: null, permissionPattern: KEY, principalType: 'AGENT',
      mode: 'human', updatedByType: 'SYSTEM', updatedById: 'test',
    },
  });

  const approve = async (id: string) => data<Decided>(
    await request(server()).post(`/api/approvals/${id}/decisions`).set(auth(world.tokens.root))
      .send({ decision: 'approve' }).expect(200),
  );

  beforeAll(async () => {
    // The config factories read process.env while the app is created, so the public base URL and the
    // webhook secret are set for this boot only and restored afterwards.
    for (const key of ENV_KEYS) previousEnv[key] = process.env[key];
    process.env.FLEET_WEBHOOK_PUBLIC_URL = WEBHOOK_BASE;
    process.env.GITHUB_APP_WEBHOOK_SECRET = WEBHOOK_SECRET;
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    agent = await seedFleetHttpAgent(server(), world.tokens.root);
    // The agent holds the key the route asks for, so only the approval policy stands between it and
    // the write.
    await grantKeys(db, { type: 'AGENT', id: agent.id }, [KEY], null);
    await app.get(PermissionCache).invalidate();
  }, 90_000);

  afterAll(async () => {
    await app?.close();
    for (const key of ENV_KEYS) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  });

  beforeEach(async () => {
    resetThrottle(app);
    await db.approvalDecision.deleteMany();
    await db.approvalRequest.deleteMany();
    await db.approvalPolicy.deleteMany();
    // Every case starts from the "nothing was ever written" state the default is about.
    await db.fleetReviewSetting.deleteMany();
  });

  it('AC-1: answers the interval default when no row was ever written, and writes none', async () => {
    const body = data<SettingsBody>(await get().expect(200));

    expect(body).toMatchObject({ trigger: 'interval', intervalMinutes: 5 });
    // A read must not seed the row: a GET that wrote would need a migration seed or an insert.
    expect(await stored()).toBeNull();
  });

  it('AC-2: derives the GitHub webhook URL from the configured public base', async () => {
    const body = data<SettingsBody>(await get().expect(200));

    expect(body).toMatchObject({
      githubWebhookUrl: `${WEBHOOK_BASE}/fleet/webhooks/github`,
      webhookBaseUrl: WEBHOOK_BASE,
      // The boot is given a webhook secret, so the route can verify what GitHub sends.
      githubWebhookConfigured: true,
    });
  });

  it('AC-3: an approved PATCH stores the trigger the agent asked for', async () => {
    await humanPolicy();
    const summary = data<Pending>(await patch({ trigger: 'instant' }, agent.apiKey).expect(202));
    expect(summary).toMatchObject({ permissionKey: KEY, projectId: null });
    expect(await stored()).toBeNull();

    expect((await approve(summary.id)).status).toBe('executed');
    // The instance interval is kept: the body named only the trigger.
    expect(await stored()).toMatchObject({ trigger: 'instant', intervalMinutes: 5 });
  });

  it('AC-4: an out-of-range interval answers 400 and stores nothing', async () => {
    const refused = await patch({ intervalMinutes: 0 }).expect(400);
    // The DTO's message is an i18n key and the validation filter translates it, so the client reads
    // the sentence rather than the key (#466).
    expect(JSON.stringify(refused.body)).toContain('Interval minutes must be a whole number from 1 to 1440');
    expect(await stored()).toBeNull();

    // The upper bound is refused the same way, and so is a value that is not a whole number.
    await patch({ intervalMinutes: 1441 }).expect(400);
    await patch({ intervalMinutes: 5.5 }).expect(400);
    await patch({ trigger: 'sometimes' }).expect(400);
    expect(await stored()).toBeNull();
  });

  it('AC-5: a caller without fleet.repo.review.configure is refused with 403', async () => {
    await patch({ trigger: 'instant' }, world.tokens.dev).expect(403);
    expect(await stored()).toBeNull();
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('AC-6: an applied PATCH records the change against the setting row', async () => {
    const body = data<SettingsBody>(await patch({ trigger: 'instant', intervalMinutes: 30 }).expect(200));
    expect(body).toMatchObject({
      trigger: 'instant', intervalMinutes: 30, githubWebhookUrl: `${WEBHOOK_BASE}/fleet/webhooks/github`,
    });
    expect(await stored()).toMatchObject({ trigger: 'instant', intervalMinutes: 30 });

    expect(await db.auditEntry.findFirst({ where: { resourceType: 'fleet-review-setting' } }))
      .toMatchObject({ key: KEY, resourceId: 'default', resourceType: 'fleet-review-setting' });
  });

  it('keeps the stored field a body omits and replaces the one it names', async () => {
    await patch({ trigger: 'instant', intervalMinutes: 30 }).expect(200);

    const body = data<SettingsBody>(await patch({ intervalMinutes: 45 }).expect(200));

    expect(body).toMatchObject({ trigger: 'instant', intervalMinutes: 45 });
    expect(await stored()).toMatchObject({ trigger: 'instant', intervalMinutes: 45 });
  });
});
