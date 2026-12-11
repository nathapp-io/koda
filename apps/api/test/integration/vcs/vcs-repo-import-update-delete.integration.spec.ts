import request from 'supertest';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { ApprovalRouteGate } from '../../../src/approvals/route/approval-route-gate';
import { grantKeys, seedWaitPolicy } from '../../../src/approvals/test-helpers/approval-fixtures';
import { PermissionCache } from '../../../src/permissions/permission-cache';
import type { RepoImportDto } from '../../../src/vcs/dto/repo-import.dto';
import { fixtureDb } from '../../helpers/action-context';
import { bootHttpApp, data, resetThrottle } from '../../helpers/http-app';
import { seedFleetHttpAgent, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { resetDb } from '../../helpers/reset-db';
import { seedVcsConnection } from '../../helpers/seed-vcs-connection';
import { canRunDbTests } from '../../helpers/test-environment';

const describeIntegration = canRunDbTests() ? describe : describe.skip;

interface Pending { id: string; permissionKey: string; projectId: string }
interface Settled { status: string; result: { error?: string; name?: string } | null }

/**
 * US-007: update and delete of the per-repo issue imports.
 *
 * Every case works on a project, a repo and a record it creates for itself: `VcsConnection.fleetRepoId`
 * is unique, so a record another case created would collide with this one.
 */
describeIntegration('per-repo issue import update and delete', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  /** The human member of each case's project: a direct human satisfies every approval mode. */
  let human: string;
  /** An agent holding the same keys — the caller an approval policy makes wait. */
  let member: { id: string; apiKey: string };
  /** An agent holding project access and vcs.connection.read only. */
  let reader: { id: string; apiKey: string };
  let project: { id: string; slug: string };
  /** A project this case may also hold, to prove the routes never cross projects. */
  let other: { id: string; slug: string };
  let repoId: string;
  let sequence = 0;
  /** Project keys are 2-6 uppercase letters and unique instance-wide. */
  let keySequence = 0;
  const nextKey = () => {
    let value = ++keySequence;
    let out = '';
    do {
      out = String.fromCharCode(65 + (value % 26)) + out;
      value = Math.floor(value / 26);
    } while (value > 0);
    return out.padStart(3, 'A');
  };

  const server = () => app.getHttpServer();
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const root = () => auth(world.tokens.root);
  const base = (slug = project.slug) => `/api/projects/${slug}/vcs/repo-imports`;
  const patch = (body: Record<string, unknown>, id = repoId, token = human, slug = project.slug) =>
    request(server()).patch(`${base(slug)}/${id}`).set(auth(token)).send(body);
  const remove = (id = repoId, token = human, slug = project.slug) =>
    request(server()).delete(`${base(slug)}/${id}`).set(auth(token));
  const approve = async (id: string) =>
    data<Settled>(await request(server()).post(`/api/approvals/${id}/decisions`).set(root())
      .send({ decision: 'approve' }).expect(200));
  const pending = (response: request.Response) => {
    expect(response.status).toBe(202);
    return data<Pending>(response);
  };
  const records = (projectId = project.id) =>
    db.vcsConnection.findMany({ where: { projectId, fleetRepoId: { not: null } }, orderBy: { createdAt: 'asc' } });
  const recordOf = (id = repoId) => db.vcsConnection.findUnique({ where: { fleetRepoId: id } });

  const boundRecord = (fleetRepoId: string, over: Record<string, unknown> = {}, projectId = project.id) => seedVcsConnection(db, {
    projectId, provider: 'github', repoOwner: 'acme', repoName: 'app', encryptedToken: null,
    fleetRepoId, syncMode: 'polling', allowedAuthors: '[]', pollingIntervalMs: 60000, webhookSecret: null,
    isActive: true, ...over,
  });
  const legacyRecord = (over: Record<string, unknown> = {}) => seedVcsConnection(db, {
    projectId: project.id, provider: 'github', repoOwner: 'acme', repoName: 'legacy', encryptedToken: 'pat',
    syncMode: 'polling', allowedAuthors: '[]', pollingIntervalMs: 60000, webhookSecret: null, isActive: true, ...over,
  });
  const newProject = async (name: string) => data<{ id: string; slug: string }>(
    await request(server()).post('/api/projects').set(root())
      .send({ slug: `${name}-${sequence}`, key: nextKey(), name })
      .expect(201),
  );
  const newRepo = async (projectId: string, name: string) => (await db.fleetRepo.create({
    data: {
      projectId, provider: 'github', owner: 'acme', name: `${name}-${sequence}`, defaultBranch: 'main',
      githubInstallationId: 77n, createdById: world.ids.root,
    },
  })).id;

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: true, ownerEmail: null });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server(), db);
    human = world.tokens.dev;
    member = await seedFleetHttpAgent(server(), world.tokens.root);
    reader = await seedFleetHttpAgent(server(), world.tokens.root);
  }, 60000);
  beforeEach(async () => {
    resetThrottle(app);
    sequence++;
    project = await newProject('repo-import');
    other = await newProject('repo-import-other');
    repoId = await newRepo(project.id, 'app');
    await grantKeys(db, { type: 'USER', id: world.ids.dev }, [
      'project.read', 'vcs.connection.read', 'vcs.connection.update', 'vcs.connection.delete',
    ], project.id);
    for (const agent of [member, reader]) {
      await grantKeys(db, { type: 'AGENT', id: agent.id }, [
        'project.read', 'vcs.connection.read', 'vcs.connection.update', 'vcs.connection.delete',
      ], project.id);
    }
    await grantKeys(db, { type: 'AGENT', id: member.id }, [
      'project.read', 'vcs.connection.read', 'vcs.connection.update', 'vcs.connection.delete',
    ], other.id);
    await app.get(PermissionCache).invalidate();
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => { await app?.close(); });

  it('AC-1: stores allowedAuthors as the JSON string of the list it was sent', async () => {
    const record = await boundRecord(repoId);

    const answer = data<RepoImportDto>(await patch({ allowedAuthors: ['alice'] }).expect(200));

    expect(await db.vcsConnection.findUniqueOrThrow({ where: { id: record.id } }))
      .toMatchObject({ allowedAuthors: '["alice"]' });
    expect(answer).toMatchObject({ id: record.id, fleetRepoId: repoId, allowedAuthors: ['alice'] });
  });

  it('AC-2: stores the sync mode the patch carries', async () => {
    const record = await boundRecord(repoId);
    expect(record.syncMode).toBe('polling');

    const answer = data<RepoImportDto>(await patch({ syncMode: 'off' }).expect(200));

    expect(await db.vcsConnection.findUniqueOrThrow({ where: { id: record.id } })).toMatchObject({ syncMode: 'off' });
    expect(answer).toMatchObject({ id: record.id, syncMode: 'off' });
  });

  it('AC-2: changes only the fields the patch carries', async () => {
    const record = await boundRecord(repoId, { allowedAuthors: '["bob"]', pollingIntervalMs: 900000 });

    await patch({ syncMode: 'off' }).expect(200);

    expect(await db.vcsConnection.findUniqueOrThrow({ where: { id: record.id } })).toMatchObject({
      syncMode: 'off', allowedAuthors: '["bob"]', pollingIntervalMs: 900000, encryptedToken: null, webhookSecret: null,
    });
  });

  it.each([[59999], [86400001]])('AC-3: refuses the polling interval %s with 400 and writes nothing', async (pollingIntervalMs) => {
    const record = await boundRecord(repoId);

    await patch({ pollingIntervalMs }).expect(400);

    expect(await db.vcsConnection.findUniqueOrThrow({ where: { id: record.id } }))
      .toMatchObject({ pollingIntervalMs: 60000 });
  });

  /**
   * B4 (branch fix): a PATCH carrying an explicit null must be refused, not written. `allowedAuthors: null`
   * used to pass validation, be stored as `"null"` and be read back as "everyone" — silently replacing an
   * author restriction with no restriction at all.
   */
  it.each([['allowedAuthors', null], ['pollingIntervalMs', null], ['syncMode', null]])(
    'B4: refuses an explicit null for %s with 400 and keeps the stored settings',
    async (property, value) => {
      const record = await boundRecord(repoId, { allowedAuthors: '["alice"]', pollingIntervalMs: 900000 });

      await patch({ [property]: value }).expect(400);

      expect(await db.vcsConnection.findUniqueOrThrow({ where: { id: record.id } })).toMatchObject({
        allowedAuthors: '["alice"]', pollingIntervalMs: 900000, syncMode: 'polling',
      });
    },
  );

  it('AC-4: answers 404 for a repo of this project with no record', async () => {
    const bare = await newRepo(project.id, 'bare');
    await boundRecord(repoId);

    await patch({ syncMode: 'off' }, bare).expect(404);
    await remove(bare).expect(404);

    expect(await records()).toMatchObject([{ fleetRepoId: repoId, syncMode: 'polling' }]);

    // Control: the routes exist and act on the repo that does have a record.
    await patch({ syncMode: 'off' }).expect(200);
    expect(await records()).toMatchObject([{ fleetRepoId: repoId, syncMode: 'off' }]);
  });

  it('AC-4: answers 404 for an unknown repo', async () => {
    await boundRecord(repoId);

    await patch({ syncMode: 'off' }, '00000000-0000-0000-0000-000000000000').expect(404);
    await remove('00000000-0000-0000-0000-000000000000').expect(404);

    // Control: the same route answers this project's own repo, so the 404 above is the target's.
    await patch({ syncMode: 'off' }).expect(200);
  });

  it('AC-9: answers 404 for a DELETE of a repo of this project with no record', async () => {
    const bare = await newRepo(project.id, 'bare-delete');
    const own = await boundRecord(repoId);

    await remove(bare).expect(404);

    // Nothing was deleted: this project's record is still there.
    expect(await db.vcsConnection.findUnique({ where: { id: own.id } })).not.toBeNull();

    // Control: the same route deletes the repo that does have a record.
    await remove().expect(204);
    expect(await db.vcsConnection.findUnique({ where: { id: own.id } })).toBeNull();
  });

  it('AC-5: answers 404, not 202, for a repo of another project while a policy asks for approval', async () => {
    await seedWaitPolicy(db, 'vcs.connection.update', other.id);
    const foreign = await newRepo(other.id, 'foreign');
    const foreignRecord = await boundRecord(foreign, {}, other.id);

    // The route is scoped to `other`, and the repo it is given belongs to this project: the target
    // resolves to nothing, before the gate can open a request.
    await patch({ syncMode: 'off' }, repoId, member.apiKey, other.slug).expect(404);

    expect(await db.approvalRequest.count({ where: { projectId: other.id } })).toBe(0);
    expect(await db.vcsConnection.findUniqueOrThrow({ where: { id: foreignRecord.id } }))
      .toMatchObject({ syncMode: 'polling' });

    // Control: the same caller on its own project's repo does wait, so the policy is in force here.
    await boundRecord(repoId);
    pending(await patch({ syncMode: 'off' }, repoId, member.apiKey));
    expect(await db.approvalRequest.count({ where: { projectId: project.id } })).toBe(1);
  });

  it('AC-5: never reads a record of another project through this project\'s route', async () => {
    await seedWaitPolicy(db, 'vcs.connection.update', project.id);
    // A record that names a repo of this project is still the other project's record.
    const foreignRecord = await boundRecord(repoId, {}, other.id);

    await patch({ syncMode: 'off' }, repoId, member.apiKey).expect(404);

    expect(await db.approvalRequest.count({ where: { projectId: project.id } })).toBe(0);
    expect(await db.vcsConnection.findUniqueOrThrow({ where: { id: foreignRecord.id } }))
      .toMatchObject({ projectId: other.id, syncMode: 'polling' });

    // Control: this project's own record is the one the route acts on.
    await db.vcsConnection.deleteMany({ where: { id: foreignRecord.id } });
    await boundRecord(repoId);
    await patch({ syncMode: 'off' }, repoId, member.apiKey).expect(202);
  });

  it('AC-6: records a vcs.connection.update audit entry for the record', async () => {
    const record = await boundRecord(repoId);

    await patch({ syncMode: 'off' }).expect(200);

    const entries = await db.auditEntry.findMany({ where: { key: 'vcs.connection.update', resourceId: record.id } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      resourceType: 'vcs-connection', projectId: project.id, actorType: 'USER', actorId: world.ids.dev,
    });
    expect(entries[0].summary).toContain('github acme/app');
  });

  it('AC-7: answers 204 and the record no longer exists', async () => {
    const record = await boundRecord(repoId);

    await remove().expect(204);

    expect(await db.vcsConnection.findUnique({ where: { id: record.id } })).toBeNull();
  });

  it('AC-8: leaves the project\'s legacy record in place', async () => {
    const legacy = await legacyRecord();
    await boundRecord(repoId);

    await remove().expect(204);

    expect(await db.vcsConnection.findUnique({ where: { id: legacy.id } })).toMatchObject({ fleetRepoId: null });
    expect(await records()).toEqual([]);
  });

  it('AC-10: answers 404 for another project\'s repo and deletes nothing', async () => {
    await seedWaitPolicy(db, 'vcs.connection.delete', other.id);
    const foreign = await newRepo(other.id, 'foreign');
    const foreignRecord = await boundRecord(foreign, {}, other.id);
    const own = await boundRecord(repoId);

    await remove(repoId, member.apiKey, other.slug).expect(404);

    expect(await db.approvalRequest.count({ where: { projectId: other.id } })).toBe(0);
    expect(await db.vcsConnection.findUnique({ where: { id: foreignRecord.id } })).not.toBeNull();
    expect(await db.vcsConnection.findUnique({ where: { id: own.id } })).not.toBeNull();

    // Control: the same route deletes this project's own record.
    await remove().expect(204);
    expect(await db.vcsConnection.findUnique({ where: { id: own.id } })).toBeNull();
  });

  it('AC-11: records a vcs.connection.delete audit entry for the deleted record', async () => {
    const record = await boundRecord(repoId);

    await remove().expect(204);

    const entries = await db.auditEntry.findMany({ where: { key: 'vcs.connection.delete', resourceId: record.id } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ resourceType: 'vcs-connection', projectId: project.id, actorType: 'USER' });
    expect(entries[0].summary).toContain('github acme/app');
  });

  it('answers 202 and writes nothing when a policy requires approval, and the approval applies it', async () => {
    const record = await boundRecord(repoId);
    await seedWaitPolicy(db, 'vcs.connection.update', project.id);

    const request_ = pending(await patch({ syncMode: 'off' }, repoId, member.apiKey));
    expect(request_).toMatchObject({ permissionKey: 'vcs.connection.update', projectId: project.id });
    expect(await db.vcsConnection.findUniqueOrThrow({ where: { id: record.id } })).toMatchObject({ syncMode: 'polling' });

    expect(await approve(request_.id)).toMatchObject({ status: 'executed' });
    expect(await db.vcsConnection.findUniqueOrThrow({ where: { id: record.id } })).toMatchObject({ syncMode: 'off' });
  });

  it('refuses a caller without vcs.connection.update or vcs.connection.delete with 403', async () => {
    const record = await boundRecord(repoId);
    await db.roleBinding.deleteMany({ where: { principalType: 'AGENT', principalId: reader.id } });
    await grantKeys(db, { type: 'AGENT', id: reader.id }, ['project.read', 'vcs.connection.read'], project.id);
    await app.get(PermissionCache).invalidate();

    await patch({ syncMode: 'off' }, repoId, reader.apiKey).expect(403);
    await remove(repoId, reader.apiKey).expect(403);

    expect(await db.vcsConnection.findUniqueOrThrow({ where: { id: record.id } })).toMatchObject({ syncMode: 'polling' });
  });

  // ── AC-15: the record a request pinned is re-read when the request executes ──────────────────

  it('AC-15: an immediate PATCH whose record vanished before the command ran answers 404 and writes nothing', async () => {
    const record = await boundRecord(repoId);
    const gate = ApprovalRouteGate.prototype.run;
    // The controller read and pinned the record; this deletes it before the gate executes the command.
    vi.spyOn(ApprovalRouteGate.prototype, 'run').mockImplementation(async function (call) {
      await db.vcsConnection.deleteMany({ where: { id: record.id } });
      return gate.call(this, call);
    });

    await patch({ syncMode: 'off' }).expect(404);

    expect(await recordOf(repoId)).toBeNull();
  });

  it('AC-15: an immediate DELETE whose record was replaced before the command ran answers 404 and keeps the replacement', async () => {
    const record = await boundRecord(repoId);
    const gate = ApprovalRouteGate.prototype.run;
    vi.spyOn(ApprovalRouteGate.prototype, 'run').mockImplementation(async function (call) {
      await db.vcsConnection.deleteMany({ where: { id: record.id } });
      await boundRecord(repoId, { syncMode: 'off' });
      return gate.call(this, call);
    });

    await remove().expect(404);

    const replacement = await records();
    expect(replacement).toMatchObject([{ syncMode: 'off' }]);
    expect(replacement[0].id).not.toBe(record.id);
    expect(await db.auditEntry.count({ where: { key: 'vcs.connection.delete', resourceId: record.id } })).toBe(0);
  });

  it('AC-15: an approved PATCH whose record was replaced answers 404, and the replacement keeps its settings', async () => {
    const record = await boundRecord(repoId);
    await seedWaitPolicy(db, 'vcs.connection.update', project.id);
    const request_ = pending(await patch({ allowedAuthors: ['alice'] }, repoId, member.apiKey));
    expect(request_).toMatchObject({ permissionKey: 'vcs.connection.update' });

    await db.vcsConnection.deleteMany({ where: { id: record.id } });
    const replacement = await boundRecord(repoId, { syncMode: 'off', allowedAuthors: '["carol"]' });

    expect(await approve(request_.id)).toMatchObject({
      status: 'failed', result: { error: 'execution-failed', name: new NotFoundAppException({}, 'vcs').name },
    });

    expect(await db.vcsConnection.findUniqueOrThrow({ where: { id: replacement.id } }))
      .toMatchObject({ syncMode: 'off', allowedAuthors: '["carol"]' });
    for (const id of [record.id, replacement.id]) {
      expect(await db.auditEntry.count({ where: { key: 'vcs.connection.update', resourceId: id } })).toBe(0);
    }
  });

  it('AC-15: an approved DELETE whose record was replaced answers 404 and deletes nothing', async () => {
    const record = await boundRecord(repoId);
    await seedWaitPolicy(db, 'vcs.connection.delete', project.id);
    const request_ = pending(await remove(repoId, member.apiKey));

    await db.vcsConnection.deleteMany({ where: { id: record.id } });
    const replacement = await boundRecord(repoId, { syncMode: 'off' });

    expect(await approve(request_.id)).toMatchObject({
      status: 'failed', result: { error: 'execution-failed', name: new NotFoundAppException({}, 'vcs').name },
    });

    expect(await db.vcsConnection.findUnique({ where: { id: replacement.id } })).toMatchObject({ syncMode: 'off' });
    expect(await db.auditEntry.count({ where: { key: 'vcs.connection.delete', resourceId: replacement.id } })).toBe(0);
  });
});
