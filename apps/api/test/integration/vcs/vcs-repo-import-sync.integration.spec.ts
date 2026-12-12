import request from 'supertest';
import { NotFoundAppException } from '@nathapp/nestjs-common';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { grantKeys, seedWaitPolicy } from '../../../src/approvals/test-helpers/approval-fixtures';
import { PermissionCache } from '../../../src/permissions/permission-cache';
import type { SyncResultDto } from '../../../src/vcs/dto/sync-result.dto';
import type { VcsIssue } from '../../../src/vcs/types';
import { VcsCredentialResolver } from '../../../src/vcs/vcs-credential.resolver';
import type { IVcsProvider } from '../../../src/vcs/vcs-provider';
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
 * US-008: `POST /projects/:slug/vcs/repo-imports/:repoId/sync` — Sync now for one repository's import.
 *
 * The forge is stubbed at the resolver (`providerFor` answers a fake provider whose `fetchIssues` answers
 * the issues under test), so every case drives the real route, gate, command, sync pass and repository.
 * Each case makes its own project, repository and record: `VcsConnection.fleetRepoId` is unique, so a
 * record another case created would collide with this one.
 */
describeIntegration('per-repo issue import sync', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  /** The human member of each case's project: a direct human satisfies every approval mode. */
  let human: string;
  /** An agent holding the same keys — the caller an approval policy makes wait. */
  let member: { id: string; apiKey: string };
  /** An agent holding project access but no `vcs.sync.all`. */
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
  const sync = (id = repoId, token = human, slug = project.slug) =>
    request(server()).post(`${base(slug)}/${id}/sync`).set(auth(token));
  const approve = async (id: string) =>
    data<Settled>(await request(server()).post(`/api/approvals/${id}/decisions`).set(root())
      .send({ decision: 'approve' }).expect(200));
  const pendingRequest = (response: request.Response) => {
    expect(response.status).toBe(202);
    return data<Pending>(response);
  };
  const records = (projectId = project.id) =>
    db.vcsConnection.findMany({ where: { projectId, fleetRepoId: { not: null } }, orderBy: { createdAt: 'asc' } });
  const recordOf = (id = repoId) => db.vcsConnection.findUnique({ where: { fleetRepoId: id } });
  const tickets = (projectId = project.id) =>
    db.ticket.findMany({ where: { projectId, externalVcsId: { not: null } }, take: 10 });
  const logs = (connectionId: string) =>
    db.vcsSyncLog.findMany({ where: { vcsConnectionId: connectionId }, orderBy: { startedAt: 'asc' } });

  /** The update time every forged issue carries: the fetch's polling cursor, and so the record's last sync. */
  const ISSUE_UPDATED_AT = new Date('2026-01-02T00:00:00Z');

  const issue = (number: number, authorLogin = 'alice'): VcsIssue => ({
    number,
    title: `Issue ${number}`,
    body: null,
    authorLogin,
    url: `https://github.com/acme/app/issues/${number}`,
    labels: [],
    createdAt: ISSUE_UPDATED_AT,
  });

  /**
   * The forge the route reaches: only the issue fetch is exercised, so only that is answered.
   *
   * B2: the fetch also reports its polling cursor — the newest update among the issues it returned, which is
   * what a real provider answers and the only value the record's `lastSyncedAt` may advance to (never the
   * clock). A fetch with `cursor: null` happens only when it returned nothing, and then the record's last
   * sync is deliberately left where it was.
   */
  const forgeAnswering = (...issues: VcsIssue[]) => vi
    .spyOn(VcsCredentialResolver.prototype, 'providerFor')
    .mockResolvedValue({
      fetchIssues: vi.fn(async () => ({
        issues,
        cursor: issues.length === 0 ? null : new Date(Math.max(...issues.map((row) => row.createdAt.getTime()))),
        capped: false,
      })),
    } as unknown as IVcsProvider);

  const boundRecord = (fleetRepoId: string, over: Record<string, unknown> = {}, projectId = project.id) => seedVcsConnection(db, {
    projectId, provider: 'github', repoOwner: 'acme', repoName: 'app', encryptedToken: null,
    fleetRepoId, syncMode: 'polling', allowedAuthors: '[]', pollingIntervalMs: 60000, webhookSecret: null,
    isActive: true, ...over,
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
    project = await newProject('repo-import-sync');
    other = await newProject('repo-import-sync-other');
    repoId = await newRepo(project.id, 'app');
    await grantKeys(db, { type: 'USER', id: world.ids.dev }, [
      'project.read', 'vcs.connection.read', 'vcs.sync.all',
    ], project.id);
    await grantKeys(db, { type: 'AGENT', id: member.id }, [
      'project.read', 'vcs.connection.read', 'vcs.sync.all',
    ], project.id);
    await grantKeys(db, { type: 'AGENT', id: member.id }, [
      'project.read', 'vcs.connection.read', 'vcs.sync.all',
    ], other.id);
    await grantKeys(db, { type: 'AGENT', id: reader.id }, ['project.read', 'vcs.connection.read'], project.id);
    await app.get(PermissionCache).invalidate();
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => { await app?.close(); });

  it('AC-1: answers 404 for a repo of this project with no record', async () => {
    const bare = await newRepo(project.id, 'bare');
    await boundRecord(repoId);
    forgeAnswering(issue(5));

    await sync(bare).expect(404);

    // Nothing was imported, and the repo that does have a record still syncs.
    expect(await tickets()).toEqual([]);
    expect(data(await sync().expect(200))).toMatchObject({ syncType: 'manual', issuesSynced: 1 });
  });

  it('AC-2: answers 404, not 202, for a repo of another project while a policy asks for approval', async () => {
    await seedWaitPolicy(db, 'vcs.sync.all', other.id);
    const foreign = await newRepo(other.id, 'foreign');
    const foreignRecord = await boundRecord(foreign, {}, other.id);

    // The route is scoped to `other`, and the repo it is given belongs to this project: the target
    // resolves to nothing, before the gate can open a request.
    await sync(repoId, member.apiKey, other.slug).expect(404);

    expect(await db.approvalRequest.count({ where: { projectId: other.id } })).toBe(0);
    expect(await db.vcsSyncLog.count({ where: { vcsConnectionId: foreignRecord.id } })).toBe(0);

    // Control: the same caller on its own project's repo does wait, so the policy is in force here.
    await seedWaitPolicy(db, 'vcs.sync.all', project.id);
    forgeAnswering(issue(5));
    await boundRecord(repoId);
    expect(pendingRequest(await sync(repoId, member.apiKey))).toMatchObject({
      permissionKey: 'vcs.sync.all', projectId: project.id,
    });
    expect(await db.approvalRequest.count({ where: { projectId: project.id } })).toBe(1);
  });

  it('AC-2: never syncs a record of another project through this project\'s route', async () => {
    await seedWaitPolicy(db, 'vcs.sync.all', project.id);
    // A record that names a repo of this project is still the other project's record.
    const foreignRecord = await boundRecord(repoId, {}, other.id);

    await sync(repoId, member.apiKey).expect(404);

    expect(await db.approvalRequest.count({ where: { projectId: project.id } })).toBe(0);
    expect(await db.vcsSyncLog.count({ where: { vcsConnectionId: foreignRecord.id } })).toBe(0);
    expect(await tickets()).toEqual([]);

    // Control: this project's own record is the one the route acts on.
    await db.vcsConnection.deleteMany({ where: { id: foreignRecord.id } });
    await boundRecord(repoId);
    expect(pendingRequest(await sync(repoId, member.apiKey))).toMatchObject({ permissionKey: 'vcs.sync.all' });
  });

  it('AC-8: the sync imports issue five under the record\'s own owner and name', async () => {
    // The record's casing differs from the repository's, so the id proves which one the import used.
    const bound = await boundRecord(repoId, { repoOwner: 'Acme', repoName: 'App' });
    forgeAnswering(issue(5));

    const answer = data<SyncResultDto>(await sync().expect(200));

    expect(answer).toMatchObject({ syncType: 'manual', issuesSynced: 1, issuesSkipped: 0 });
    expect(answer.tickets).toMatchObject([{ title: 'Issue 5' }]);
    expect(await tickets()).toMatchObject([{
      externalVcsId: `${bound.repoOwner}/${bound.repoName}#5`,
    }]);
  });

  it('AC-9: that sync writes one manual log for the record and moves its last sync', async () => {
    const bound = await boundRecord(repoId);
    forgeAnswering(issue(5));

    await sync().expect(200);

    const written = await logs(bound.id);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ syncType: 'manual', issuesSynced: 1, issuesSkipped: 0, errorMessage: null });
    expect(written[0].completedAt).toBeInstanceOf(Date);
    // B2: the last sync moves to the polling cursor the fetch reported, which is what the page shows.
    expect((await db.vcsConnection.findUniqueOrThrow({ where: { id: bound.id } })).lastSyncedAt).toEqual(ISSUE_UPDATED_AT);
  });

  /**
   * Not one of the story's ACs: the record's log and stamp are the only rows a pass that imports nothing
   * writes, and they record no audit entry of their own. They are bookkeeping (as a poll's are), so the
   * route's action scope does not refuse them as an unaudited write.
   */
  it('records a second sync that imports nothing instead of refusing its own log as an unaudited write', async () => {
    const bound = await boundRecord(repoId);
    forgeAnswering(issue(5));
    await sync().expect(200);

    const repeated = data<SyncResultDto>(await sync().expect(200));

    expect(repeated).toMatchObject({ syncType: 'manual', issuesSynced: 0, issuesSkipped: 1 });
    expect(await logs(bound.id)).toHaveLength(2);
  });

  it('AC-11: an approved sync whose pinned record was deleted before execution answers 404 and imports nothing', async () => {
    const bound = await boundRecord(repoId);
    await seedWaitPolicy(db, 'vcs.sync.all', project.id);
    const request_ = pendingRequest(await sync(repoId, member.apiKey));
    expect(request_).toMatchObject({ permissionKey: 'vcs.sync.all', projectId: project.id });

    await db.vcsConnection.deleteMany({ where: { id: bound.id } });

    expect(await approve(request_.id)).toMatchObject({
      status: 'failed', result: { error: 'execution-failed', name: new NotFoundAppException({}, 'vcs').name },
    });
    expect(await tickets()).toEqual([]);
    expect(await db.vcsSyncLog.count({ where: { vcsConnectionId: bound.id } })).toBe(0);
  });

  it('AC-12: an approved sync whose pinned record was replaced answers 404 and imports nothing from the replacement', async () => {
    const bound = await boundRecord(repoId);
    await seedWaitPolicy(db, 'vcs.sync.all', project.id);
    const request_ = pendingRequest(await sync(repoId, member.apiKey));

    await db.vcsConnection.deleteMany({ where: { id: bound.id } });
    const replacement = await boundRecord(repoId, { repoOwner: 'replacement', repoName: 'replacement' });
    forgeAnswering(issue(5));

    expect(await approve(request_.id)).toMatchObject({
      status: 'failed', result: { error: 'execution-failed', name: new NotFoundAppException({}, 'vcs').name },
    });
    expect(await tickets()).toEqual([]);
    expect(await db.vcsSyncLog.count({ where: { vcsConnectionId: replacement.id } })).toBe(0);
    // The replacement keeps its own settings: nothing was synced through it.
    expect(await recordOf()).toMatchObject({ id: replacement.id, repoOwner: 'replacement' });
  });

  it('answers 202 and imports nothing when a policy requires approval, and the approval imports', async () => {
    const bound = await boundRecord(repoId);
    await seedWaitPolicy(db, 'vcs.sync.all', project.id);
    const forge = forgeAnswering(issue(5));

    const request_ = pendingRequest(await sync(repoId, member.apiKey));
    expect(forge).not.toHaveBeenCalled();
    expect(await tickets()).toEqual([]);

    expect(await approve(request_.id)).toMatchObject({ status: 'executed' });
    expect(await tickets()).toMatchObject([{ externalVcsId: `${bound.repoOwner}/${bound.repoName}#5` }]);
  });

  /**
   * F1 (review round 1): an approved Sync now imports after the approval committed, and the record it
   * imports for must show that pass as its last sync exactly as an immediate one does.
   */
  it('F1: an approved sync records its pass on the record as a manual log and moves its last sync', async () => {
    const bound = await boundRecord(repoId);
    await seedWaitPolicy(db, 'vcs.sync.all', project.id);
    forgeAnswering(issue(5));
    const request_ = pendingRequest(await sync(repoId, member.apiKey));

    expect(await approve(request_.id)).toMatchObject({ status: 'executed' });

    const written = await logs(bound.id);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ syncType: 'manual', issuesSynced: 1, issuesSkipped: 0, errorMessage: null });
    expect(written[0].completedAt).toBeInstanceOf(Date);
    // B2: the deferred pass reports the same polling cursor an immediate one does.
    expect((await db.vcsConnection.findUniqueOrThrow({ where: { id: bound.id } })).lastSyncedAt).toEqual(ISSUE_UPDATED_AT);
  });

  it('refuses a caller without vcs.sync.all with 403 and imports nothing', async () => {
    await boundRecord(repoId);

    await sync(repoId, reader.apiKey).expect(403);

    expect(await records()).toHaveLength(1);
    expect(await tickets()).toEqual([]);
  });
});
