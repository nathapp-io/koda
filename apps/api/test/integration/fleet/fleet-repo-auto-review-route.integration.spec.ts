import { canRunDbTests } from '../../helpers/test-environment';
/**
 * Fleet auto-review K1 part B — the `PATCH /api/fleet/repos/:id/auto-review` route (US-003).
 *
 * The route is a global, approvable write: a human with `fleet.repo.review.configure` runs it and
 * answers the stored repo; an agent under a human-approval policy opens a request and changes
 * nothing until a human approves, after which the settings are stored as the agent's.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/fleet-repo-auto-review-route.integration.spec.ts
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

interface RepoBody {
  id: string; autoReview: boolean; autoReviewProfiles: string[]; autoReviewMaxCostUsd: string;
  autoReviewEnabledById: string | null; autoReviewEnabledByType: 'USER' | 'AGENT' | null;
  autoReviewEnabledAt: string | null;
  autoReviewTrigger: 'interval' | 'instant' | null;
  autoReviewIntervalMinutes: number | null;
  autoReviewLastPolledAt: string | null;
  gitlabWebhookSecretSet: boolean;
  gitlab: GitLabSummary | null;
}
/** The connection summary the answer carries, without the tokens themselves. */
interface GitLabSummary {
  projectId: number;
  readToken: { username: string; status: string };
  writeToken: { username: string; status: string; isBot: boolean };
}
interface Pending { id: string; permissionKey: string; projectId: string | null }
interface Decided { status: string; result: unknown }

describeIntegration('fleet repo auto-review route (PG)', () => {
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  let world: FleetHttpWorld;
  let agent: Awaited<ReturnType<typeof seedFleetHttpAgent>>;
  let seq = 0;
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const patch = (id: string, body: unknown, token?: string) =>
    request(server()).patch(`/api/fleet/repos/${id}/auto-review`).set(auth(token ?? world.tokens.root)).send(body);

  /** A fresh GitHub repo on the seeded project, so no case reads a row another case wrote. */
  const repo = (over: Record<string, unknown> = {}) => db.fleetRepo.create({
    data: {
      projectId: world.projectId, provider: 'github', owner: 'acme', name: `review-${++seq}`,
      defaultBranch: 'main', githubInstallationId: BigInt(77), createdById: world.ids.root, ...over,
    },
  });

  /** The policy that makes an agent's auto-review write wait for a human (AC-8). */
  const humanPolicy = () => db.approvalPolicy.create({
    data: {
      selector: `*|${KEY}|type:AGENT`, projectId: null, permissionPattern: KEY, principalType: 'AGENT',
      mode: 'human', updatedByType: 'SYSTEM', updatedById: 'test',
    },
  });

  const stored = (id: string) => db.fleetRepo.findUniqueOrThrow({ where: { id } });
  const approve = async (id: string) => data<Decided>(
    await request(server()).post(`/api/approvals/${id}/decisions`).set(auth(world.tokens.root))
      .send({ decision: 'approve' }).expect(200),
  );
  /** Waits until a backend is blocked on a lock, so a concurrent write is provably waiting, not racing. */
  const waitForWaitingBackend = async (): Promise<void> => {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const rows = await db.$queryRaw<Array<{ waiting: number }>>`SELECT count(*)::int AS "waiting" FROM pg_locks WHERE NOT granted`;
      if ((rows[0]?.waiting ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('no backend became blocked on a lock');
  };

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    agent = await seedFleetHttpAgent(server(), world.tokens.root);
    // The agent needs the global route key to reach the handler and dispatch reach in the repo's
    // project, because enabling auto-review is only allowed for a principal that may dispatch there.
    await grantKeys(db, { type: 'AGENT', id: agent.id }, [KEY], null);
    await grantKeys(db, { type: 'AGENT', id: agent.id }, ['fleet.job.dispatch'], world.projectId);
    await app.get(PermissionCache).invalidate();
  }, 90_000);

  afterAll(async () => { await app?.close(); });

  beforeEach(async () => {
    resetThrottle(app);
    await db.approvalDecision.deleteMany();
    await db.approvalRequest.deleteMany();
    await db.approvalPolicy.deleteMany();
  });

  it('AC-1/AC-2: a global admin enables auto-review and is recorded as the enabler', async () => {
    const target = await repo();
    const body = data<RepoBody>(
      await patch(target.id, { enabled: true, profiles: ['native-ds'], maxCostUsd: 2.5 }).expect(200),
    );
    expect(body).toMatchObject({
      id: target.id, autoReview: true, autoReviewProfiles: ['native-ds'], autoReviewMaxCostUsd: '2.5000',
      autoReviewEnabledById: world.ids.root, autoReviewEnabledByType: 'USER',
    });
    expect(body.autoReviewEnabledAt).toEqual(expect.any(String));
    expect(await stored(target.id)).toMatchObject({
      autoReview: true, autoReviewEnabledById: world.ids.root, autoReviewEnabledByType: 'USER',
    });
    // The settings change is an audited repo write, with its own key.
    expect(await db.auditEntry.findFirst({ where: { key: KEY, resourceId: target.id } }))
      .toMatchObject({ resourceType: 'fleet-repo', projectId: world.projectId, summary: 'enabled; trigger=default; intervalMinutes=default' });
  });

  /**
   * US-009 (REVIEW-ENH-2): the summary used to be the bare `enabled`, which says nothing about what the repo
   * reviews on. It now names the timing the write asked for, with `default` for the half the write left alone.
   */
  it('AC-8: enabling with trigger instant and no interval records the timing in the summary', async () => {
    const target = await repo();

    await patch(target.id, { enabled: true, trigger: 'instant' }).expect(200);

    expect(await db.auditEntry.findFirst({ where: { key: KEY, resourceId: target.id } }))
      .toMatchObject({ summary: 'enabled; trigger=instant; intervalMinutes=default' });
  });

  /**
   * AC-9: minutes are only storable beside an `interval` trigger, so the repo already carries one and the body
   * keeps it (`no trigger`). The summary names what the body named: the default trigger, and the 30 minutes.
   */
  it('AC-9: enabling with no trigger and interval 30 records the timing in the summary', async () => {
    const target = await repo({ autoReviewTrigger: 'interval' });

    const body = data<RepoBody>(await patch(target.id, { enabled: true, intervalMinutes: 30 }).expect(200));
    expect(body).toMatchObject({ autoReview: true, autoReviewTrigger: 'interval', autoReviewIntervalMinutes: 30 });

    expect(await db.auditEntry.findFirst({ where: { key: KEY, resourceId: target.id } }))
      .toMatchObject({ summary: 'enabled; trigger=default; intervalMinutes=30' });
  });

  it('AC-3: disabling answers autoReview false and clears the enabled timestamp', async () => {
    const target = await repo({
      autoReview: true, autoReviewEnabledById: world.ids.root, autoReviewEnabledByType: 'USER',
      autoReviewEnabledAt: new Date('2026-11-01T00:00:00Z'),
    });
    const body = data<RepoBody>(await patch(target.id, { enabled: false }).expect(200));
    expect(body).toMatchObject({ id: target.id, autoReview: false, autoReviewEnabledAt: null });
    expect(await stored(target.id)).toMatchObject({
      autoReview: false, autoReviewEnabledAt: null, autoReviewEnabledById: null, autoReviewEnabledByType: null,
    });
  });

  it('AC-4: a user without fleet.repo.review.configure is refused with 403', async () => {
    const target = await repo();
    await patch(target.id, { enabled: true }, world.tokens.dev).expect(403);
    expect((await stored(target.id)).autoReview).toBe(false);
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('AC-6: enables auto-review on a connected GitLab repo and stores it', async () => {
    const target = await repo({ provider: 'gitlab', githubInstallationId: null });
    await db.fleetRepoGitlabCredential.create({
      data: {
        repoId: target.id, gitlabProjectId: 4711, encryptedReadToken: 'enc-read', encryptedWriteToken: 'enc-write',
        readTokenUserId: 11, readTokenUsername: 'koda-read', writeTokenUserId: 12, writeTokenUsername: 'koda-bot', writeTokenIsBot: true,
      },
    });
    const body = data<RepoBody>(await patch(target.id, { enabled: true }).expect(200));
    expect(body).toMatchObject({ id: target.id, autoReview: true, autoReviewEnabledById: world.ids.root });
    expect((await stored(target.id)).autoReview).toBe(true);
    // The answer carries the repo's connection summary: the admin repos page replaces its whole row
    // with this answer, so a bare row would make the connected GitLab repo look disconnected and
    // drop every switch the row holds (the connection decides whether they mount at all).
    expect(body.gitlab).toMatchObject({
      projectId: 4711,
      readToken: { username: 'koda-read', status: 'ok' },
      writeToken: { username: 'koda-bot', status: 'ok', isBot: true },
    });
  });

  it('AC-7: GitLab without credentials is 422 and stores nothing', async () => {
    const target = await repo({ provider: 'gitlab', githubInstallationId: null });
    const res = await patch(target.id, { enabled: true }).expect(422);
    expect(JSON.stringify(res.body)).toContain('gitlab credentials required');
    expect((await stored(target.id)).autoReview).toBe(false);
    expect(await db.auditEntry.findFirst({ where: { key: KEY, resourceId: target.id } })).toBeNull();
  });

  it('AC-6: an unknown repo id answers 404 from the repo lookup, not from a missing route', async () => {
    const res = await patch('no-such-repo', { enabled: true }).expect(404);
    // The domain refusal, so a missing route's "Cannot PATCH ..." body does not answer this AC.
    expect(JSON.stringify(res.body)).toContain('Fleet repository not found');
  });

  it('AC-7: a non-boolean enabled answers 400 and stores nothing', async () => {
    const target = await repo();
    await patch(target.id, { enabled: 'yes' }).expect(400);
    expect((await stored(target.id)).autoReview).toBe(false);
  });

  /**
   * An explicit `null` in either optional field must be a validation error, not a 500: `profiles: null`
   * used to reach `[...null]` in the service (TypeError) and `maxCostUsd: null` used to store the string
   * `'null'` in the Decimal column. Both are checked with the switch on and off, because the DTO validates
   * these fields whatever `enabled` is.
   */
  it.each([true, false])('rejects profiles: null with 400 when enabled is %s', async (enabled) => {
    const target = await repo();
    await patch(target.id, { enabled, profiles: null }).expect(400);
    const row = await stored(target.id);
    expect(row.autoReview).toBe(false);
    expect(row.autoReviewProfiles).toEqual([]);
  });

  it.each([true, false])('rejects maxCostUsd: null with 400 when enabled is %s', async (enabled) => {
    const target = await repo();
    await patch(target.id, { enabled, maxCostUsd: null }).expect(400);
    const row = await stored(target.id);
    expect(row.autoReview).toBe(false);
    // The stored default 1.0000 is untouched: nothing was written as the string 'null'.
    expect(Number(row.autoReviewMaxCostUsd)).toBe(1);
  });

  it('AC-8: an agent under a human-approval policy waits with 202 and changes nothing', async () => {
    const target = await repo();
    await humanPolicy();
    const summary = data<Pending>(await patch(target.id, { enabled: true }, agent.apiKey).expect(202));
    expect(summary).toMatchObject({ permissionKey: KEY, projectId: null });
    expect((await stored(target.id)).autoReview).toBe(false);
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: summary.id } })).status).toBe('pending');
  });

  it('AC-9: approving that request enables auto-review for the requesting agent', async () => {
    const target = await repo();
    await humanPolicy();
    const summary = data<Pending>(await patch(target.id, { enabled: true }, agent.apiKey).expect(202));
    expect((await approve(summary.id)).status).toBe('executed');
    const row = await stored(target.id);
    expect(row).toMatchObject({
      autoReview: true, autoReviewEnabledByType: 'AGENT', autoReviewEnabledById: agent.id,
    });
    expect(row.autoReviewEnabledAt).not.toBeNull();
  });

  it('AC-10: the repo listing carries autoReviewEnabledAt for every repo', async () => {
    const enabled = await repo({ autoReview: true, autoReviewEnabledAt: new Date('2026-11-01T00:00:00Z') });
    const disabled = await repo();
    const page = data<{ records: RepoBody[] }>(await request(server()).get('/api/fleet/repos').set(auth(world.tokens.root)).expect(200));
    const names = page.records.map((record) => record.id);
    expect(names).toEqual(expect.arrayContaining([enabled.id, disabled.id]));
    expect(page.records.every((record) => Object.hasOwn(record, 'autoReviewEnabledAt'))).toBe(true);
    expect(page.records.find((record) => record.id === enabled.id)?.autoReviewEnabledAt).toBe('2026-11-01T00:00:00.000Z');
    expect(page.records.find((record) => record.id === disabled.id)?.autoReviewEnabledAt).toBeNull();
  });

  /**
   * US-002: the per-repo timing. The two columns are one setting, so the route applies both whether
   * the switch is being turned on or off, and a stored interval is non-null only while the stored
   * trigger is `interval`.
   */
  it('AC-7: stores the interval trigger with its minutes', async () => {
    const target = await repo();
    const body = data<RepoBody>(await patch(target.id, { enabled: true, trigger: 'interval', intervalMinutes: 30 }).expect(200));

    expect(body).toMatchObject({ id: target.id, autoReviewTrigger: 'interval', autoReviewIntervalMinutes: 30 });
    expect(await stored(target.id)).toMatchObject({ autoReviewTrigger: 'interval', autoReviewIntervalMinutes: 30 });
  });

  it('AC-8: refuses minutes with an instant trigger and stores nothing', async () => {
    const target = await repo();
    const refused = await patch(target.id, { enabled: true, trigger: 'instant', intervalMinutes: 30 }).expect(400);
    // The refusal is a translated i18n message, not the key the service throws with.
    expect((refused.body as { message?: string }).message)
      .toBe('Interval minutes can only be set while the trigger is "interval"');

    const row = await stored(target.id);
    expect(row.autoReview).toBe(false);
    expect(row.autoReviewTrigger).toBeNull();
    expect(row.autoReviewIntervalMinutes).toBeNull();
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('AC-9: an instant trigger clears the stored minutes', async () => {
    const target = await repo({ autoReview: true, autoReviewTrigger: 'interval', autoReviewIntervalMinutes: 30 });
    const body = data<RepoBody>(await patch(target.id, { enabled: true, trigger: 'instant' }).expect(200));

    expect(body).toMatchObject({ autoReviewTrigger: 'instant', autoReviewIntervalMinutes: null });
    expect(await stored(target.id)).toMatchObject({ autoReviewTrigger: 'instant', autoReviewIntervalMinutes: null });
  });

  it('AC-10: a body without timing keeps the stored trigger', async () => {
    const target = await repo({ autoReview: true, autoReviewTrigger: 'instant' });
    const body = data<RepoBody>(await patch(target.id, { enabled: true }).expect(200));

    expect(body).toMatchObject({ autoReview: true, autoReviewTrigger: 'instant' });
    expect(await stored(target.id)).toMatchObject({ autoReviewTrigger: 'instant' });
  });

  it('AC-11: disabling keeps the stored trigger', async () => {
    const target = await repo({
      autoReview: true, autoReviewTrigger: 'instant', autoReviewEnabledById: world.ids.root,
      autoReviewEnabledByType: 'USER', autoReviewEnabledAt: new Date('2026-11-01T00:00:00Z'),
    });
    const body = data<RepoBody>(await patch(target.id, { enabled: false }).expect(200));

    expect(body).toMatchObject({ autoReview: false, autoReviewTrigger: 'instant', autoReviewEnabledAt: null });
    expect(await stored(target.id)).toMatchObject({ autoReview: false, autoReviewTrigger: 'instant' });
  });

  /**
   * B3: the minutes invariant is decided against the stored trigger, so the row's timing must not change
   * between that read and the write. The read is a locking read: a concurrent trigger change lands first and
   * the minutes-only request then validates against the committed trigger. Without the lock it read the old
   * interval row, waited at its own UPDATE, and stored `instant` beside 30 minutes.
   */
  it('B3: refuses minutes that a concurrently committed trigger change made invalid', async () => {
    const target = await repo({ autoReview: true, autoReviewTrigger: 'interval', autoReviewIntervalMinutes: 5 });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    // The other writer holds the row and switches it to instant; it commits once the request is provably blocked.
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "FleetRepo" WHERE "id" = ${target.id} FOR UPDATE`;
      await held;
      await tx.fleetRepo.update({
        where: { id: target.id },
        data: { autoReviewTrigger: 'instant', autoReviewIntervalMinutes: null },
      });
    }, { timeout: 20_000 });

    // Started before the trigger change lands, so the two writes really do overlap.
    const minutesOnly = new Promise<{ status: number }>((resolve, reject) => {
      patch(target.id, { enabled: true, intervalMinutes: 30 }).end((error, response) => {
        if (error) reject(error);
        else resolve(response as { status: number });
      });
    });
    await waitForWaitingBackend();
    release();
    await holder;

    expect((await minutesOnly).status).toBe(400);
    expect(await stored(target.id)).toMatchObject({ autoReviewTrigger: 'instant', autoReviewIntervalMinutes: null });
  });

  it('AC-12: the repo listing answers gitlabWebhookSecretSet false for a GitHub repo', async () => {
    const target = await repo();
    const page = data<{ records: RepoBody[] }>(await request(server()).get('/api/fleet/repos').set(auth(world.tokens.root)).expect(200));

    const listed = page.records.find((record) => record.id === target.id);
    expect(listed?.gitlabWebhookSecretSet).toBe(false);
    // The other three review fields are on the same read, so the dialog can render without a second one.
    expect(listed).toMatchObject({ autoReviewTrigger: null, autoReviewIntervalMinutes: null, autoReviewLastPolledAt: null });
  });
});
