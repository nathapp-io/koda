import { canRunDbTests } from '../../helpers/test-environment';
/**
 * US-002 — the per-repo comment-command switch (`PATCH /api/fleet/repos/:id/comment-commands`).
 *
 * A PR comment command runs on behalf of the principal who switched comment commands on for the
 * repo, so the switch is a global, approvable write under the existing `fleet.repo.review.configure`
 * key: it stores that principal's id, type and the moment it was switched on, and turning it off
 * clears them. It is independent of `autoReview` — its own switch, its own columns.
 *
 * `FleetReposService.findCommentCommandRepo` is the read a comment delivery makes: null when the repo
 * is gone, its project is soft-deleted, or the switch is off.
 *
 * Run: cd apps/api && bun run test:db:up && bun run test:scoped test/integration/fleet/repo-comment-commands.integration.spec.ts
 */
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { FleetReposService } from '../../../src/fleet/repos/fleet-repos.service';
import { PermissionCache } from '../../../src/permissions/permission-cache';
import { grantKeys } from '../../../src/approvals/test-helpers/approval-fixtures';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { seedFleetHttpAgent, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;
const KEY = 'fleet.repo.review.configure';

interface RepoBody { id: string; commentCommands: boolean; commentCommandsEnabledAt: string | null; gitlab: GitLabSummary | null }
/** The connection summary the answer carries, without the tokens themselves. */
interface GitLabSummary {
  projectId: number;
  readToken: { username: string; status: string };
  writeToken: { username: string; status: string; isBot: boolean };
}
interface Pending { id: string; permissionKey: string; projectId: string | null }
interface Decided { status: string; result: unknown }

describeIntegration('fleet repo comment-commands route (PG)', () => {
  let app: NathApplication;
  let db: ReturnType<typeof fixtureDb>;
  let repos: FleetReposService;
  let world: FleetHttpWorld;
  let agent: Awaited<ReturnType<typeof seedFleetHttpAgent>>;
  let seq = 0;
  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const patch = (id: string, body: object, token?: string) =>
    request(server()).patch(`/api/fleet/repos/${id}/comment-commands`).set(auth(token ?? world.tokens.root)).send(body);

  /** A fresh repo on the seeded project, so no case reads a row another case wrote. */
  const repo = (over: Record<string, unknown> = {}) => db.fleetRepo.create({
    data: {
      projectId: world.projectId, provider: 'github', owner: 'acme', name: `comments-${++seq}`,
      defaultBranch: 'main', githubInstallationId: BigInt(77), createdById: world.ids.root, ...over,
    },
  });

  const stored = (id: string) => db.fleetRepo.findUniqueOrThrow({ where: { id } });
  const approve = async (id: string) => data<Decided>(
    await request(server()).post(`/api/approvals/${id}/decisions`).set(auth(world.tokens.root))
      .send({ decision: 'approve' }).expect(200),
  );

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    repos = app.get(FleetReposService);
    world = await seedFleetHttpWorld(server(), db);
    agent = await seedFleetHttpAgent(server(), world.tokens.root);
    // The agent holds the global route key so it reaches the handler; it needs nothing else, because
    // switching comment commands on asks for no other key.
    await grantKeys(db, { type: 'AGENT', id: agent.id }, [KEY], null);
    await app.get(PermissionCache).invalidate();
  }, 90_000);

  afterAll(async () => { await app?.close(); });

  beforeEach(async () => {
    resetThrottle(app);
    await db.approvalDecision.deleteMany();
    await db.approvalRequest.deleteMany();
    await db.approvalPolicy.deleteMany();
  });

  it('AC-1: a principal holding fleet.repo.review.configure stores commentCommands true', async () => {
    const target = await repo();
    const body = data<RepoBody>(await patch(target.id, { enabled: true }).expect(200));
    expect(body).toMatchObject({ id: target.id, commentCommands: true });
    expect((await stored(target.id)).commentCommands).toBe(true);
  });

  it('AC-2: that enable stores the calling principal id and type as the enabler', async () => {
    const target = await repo();
    await patch(target.id, { enabled: true }).expect(200);
    const row = await stored(target.id);
    expect(row.commentCommandsEnabledById).toBe(world.ids.root);
    expect(row.commentCommandsEnabledByType).toBe('USER');
  });

  it('AC-3: disabling stores commentCommands false and nulls the enabler id', async () => {
    const target = await repo({
      commentCommands: true, commentCommandsEnabledById: world.ids.root, commentCommandsEnabledByType: 'USER',
      commentCommandsEnabledAt: new Date('2026-12-01T00:00:00Z'),
    });
    const body = data<RepoBody>(await patch(target.id, { enabled: false }).expect(200));
    expect(body).toMatchObject({ id: target.id, commentCommands: false, commentCommandsEnabledAt: null });
    const row = await stored(target.id);
    expect(row.commentCommands).toBe(false);
    expect(row.commentCommandsEnabledById).toBeNull();
    // The attribution is one setting: turning the switch off clears all of it.
    expect(row.commentCommandsEnabledByType).toBeNull();
    expect(row.commentCommandsEnabledAt).toBeNull();
  });

  it('AC-4: a principal without fleet.repo.review.configure is refused with 403 and the row is unchanged', async () => {
    const target = await repo();
    await patch(target.id, { enabled: true }, world.tokens.dev).expect(403);
    expect((await stored(target.id)).commentCommands).toBe(false);
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('AC-5: an unknown repo id answers 404 from the repo lookup, not from a missing route', async () => {
    const res = await patch('no-such-repo', { enabled: true }).expect(404);
    // The domain refusal, so a missing route's "Cannot PATCH ..." body does not answer this AC.
    expect(JSON.stringify(res.body)).toContain('Fleet repository not found');
  });

  it('AC-6: enabling records an audit entry under the review key', async () => {
    const target = await repo();
    await patch(target.id, { enabled: true }).expect(200);
    expect(await db.auditEntry.findFirst({
      where: { key: KEY, resourceId: target.id, summary: 'comment commands enabled' },
    })).toMatchObject({ resourceType: 'fleet-repo', projectId: world.projectId });
  });

  it('AC-7: the answer has commentCommands true and a commentCommandsEnabledAt timestamp', async () => {
    const target = await repo();
    const body = data<RepoBody>(await patch(target.id, { enabled: true }).expect(200));
    expect(body.commentCommands).toBe(true);
    expect(typeof body.commentCommandsEnabledAt).toBe('string');
    expect(Number.isNaN(Date.parse(body.commentCommandsEnabledAt as string))).toBe(false);
    expect((await stored(target.id)).commentCommandsEnabledAt?.toISOString()).toBe(body.commentCommandsEnabledAt);
  });

  it('AC-8: findCommentCommandRepo answers the repo when the switch is on and its project is live', async () => {
    const target = await repo({ commentCommands: true });
    const found = await repos.findCommentCommandRepo(target.id);
    expect(found).toMatchObject({ id: target.id, projectId: world.projectId, commentCommands: true });
  });

  it('AC-9: findCommentCommandRepo answers null when the project is soft-deleted', async () => {
    const project = await db.project.create({ data: { name: 'gone', slug: 'gone', key: 'GONE' } });
    const target = await repo({ projectId: project.id, commentCommands: true });
    // The switch is still on: the answer is null because the project is not live, not because the read
    // of the repo failed.
    expect((await stored(target.id)).commentCommands).toBe(true);
    await db.project.update({ where: { id: project.id }, data: { deletedAt: new Date() } });
    expect(await repos.findCommentCommandRepo(target.id)).toBeNull();
  });

  it('AC-10: findCommentCommandRepo answers null when the switch is off', async () => {
    const target = await repo();
    expect((await stored(target.id)).commentCommands).toBe(false);
    expect(await repos.findCommentCommandRepo(target.id)).toBeNull();
  });

  it('findCommentCommandRepo answers null for an unknown repo id', async () => {
    expect(await repos.findCommentCommandRepo('no-such-repo')).toBeNull();
  });

  it('an agent with no approval policy waits with 202 and changes nothing', async () => {
    const target = await repo();
    const summary = data<Pending>(await patch(target.id, { enabled: true }, agent.apiKey).expect(202));
    expect(summary).toMatchObject({ permissionKey: KEY, projectId: null });
    expect((await stored(target.id)).commentCommands).toBe(false);
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: summary.id } })).status).toBe('pending');
  });

  it('approving that request enables the switch as the requesting agent', async () => {
    const target = await repo();
    const summary = data<Pending>(await patch(target.id, { enabled: true }, agent.apiKey).expect(202));
    expect((await approve(summary.id)).status).toBe('executed');
    const row = await stored(target.id);
    expect(row.commentCommands).toBe(true);
    // The approval engine re-enters the write as the requesting actor, so the enabler is the agent —
    // the principal the commands will run on behalf of.
    expect(row.commentCommandsEnabledById).toBe(agent.id);
    expect(row.commentCommandsEnabledByType).toBe('AGENT');
    expect(await db.auditEntry.findFirst({
      where: { key: KEY, resourceId: target.id, summary: 'comment commands enabled' },
    })).toMatchObject({ resourceType: 'fleet-repo' });
  });

  it('the answer carries the repo connection summary, so the admin page keeps the row it replaces', async () => {
    const target = await repo({ provider: 'gitlab', githubInstallationId: null });
    await db.fleetRepoGitlabCredential.create({
      data: {
        repoId: target.id, gitlabProjectId: 4711, encryptedReadToken: 'enc-read', encryptedWriteToken: 'enc-write',
        readTokenUserId: 11, readTokenUsername: 'koda-read', writeTokenUserId: 12, writeTokenUsername: 'koda-bot', writeTokenIsBot: true,
      },
    });
    const body = data<RepoBody>(await patch(target.id, { enabled: true }).expect(200));
    expect(body.commentCommands).toBe(true);
    expect(body.gitlab).toMatchObject({
      projectId: 4711,
      readToken: { username: 'koda-read', status: 'ok' },
      writeToken: { username: 'koda-bot', status: 'ok', isBot: true },
    });
  });

  it('a re-enable of an enabled row keeps the original moment and records the new enabler', async () => {
    const openedAt = new Date('2026-12-01T00:00:00.000Z');
    const target = await repo({
      commentCommands: true, commentCommandsEnabledById: world.ids.dev, commentCommandsEnabledByType: 'USER',
      commentCommandsEnabledAt: openedAt,
    });
    await patch(target.id, { enabled: true }).expect(200);
    const row = await stored(target.id);
    // "When comment commands were switched on for this repo", not "when this call arrived" — and the
    // principal is the one the commands now run on behalf of.
    expect(row.commentCommandsEnabledAt?.toISOString()).toBe(openedAt.toISOString());
    expect(row.commentCommandsEnabledById).toBe(world.ids.root);
    expect(row.commentCommandsEnabledByType).toBe('USER');
  });

  it('a body without the field, or with a non-boolean, answers 400 and writes nothing', async () => {
    const target = await repo();
    await patch(target.id, {}).expect(400);
    await patch(target.id, { enabled: 'yes' }).expect(400);
    expect((await stored(target.id)).commentCommands).toBe(false);
    expect(await db.auditEntry.findFirst({ where: { key: KEY, resourceId: target.id } })).toBeNull();
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('the switch is independent of autoReview: enabling one leaves the other alone', async () => {
    const on = await repo({ autoReview: true, autoReviewEnabledById: world.ids.root, autoReviewEnabledByType: 'USER' });
    await patch(on.id, { enabled: true }).expect(200);
    const enabled = await stored(on.id);
    expect(enabled).toMatchObject({ autoReview: true, commentCommands: true });

    const off = await repo({ commentCommands: true });
    await patch(off.id, { enabled: false }).expect(200);
    const disabled = await stored(off.id);
    expect(disabled).toMatchObject({ autoReview: false, commentCommands: false });
  });
});
