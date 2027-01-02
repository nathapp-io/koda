import { FleetTicketsService } from '../../../src/fleet/tickets/fleet-tickets.service';
import type { MockInstance } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { grantKeys } from '../../../src/approvals/test-helpers/approval-fixtures';
import { ApprovalRequestQueries } from '../../../src/approvals/approval-request.queries';
import { startFlowTool } from '../../../src/fleet/assistant/tools/start-flow-tool';
import type { ToolContext } from '../../../src/fleet/assistant/assistant-tool.types';
import { FleetFlowBundleService } from '../../../src/fleet/flows/fleet-flow-bundle.service';
import { FlowRepoReadiness } from '../../../src/fleet/flows/flow-repo-readiness.service';
import { GitHubAppClient } from '../../../src/fleet/git-broker/github-app-client';
import { mockSetOf } from '../../../src/fleet/mocks/mock-set';
import { FleetReposService } from '../../../src/fleet/repos/fleet-repos.service';
import { ThreadsService } from '../../../src/fleet/threads/threads.service';
import { FLEET_CFG, type IFleetConfig } from '../../../src/config/fleet.config';
import type { FleetFlowDto } from '../../../src/fleet/flows/dto/fleet-flow.dto';
import { PermissionCache } from '../../../src/permissions/permission-cache';
import { grantBaseline } from '../../../src/permissions/test-helpers/permission-fixtures';
import { fixtureDb } from '../../helpers/action-context';
import { insertRunner, rosterFleetAgent, seedFleetHttpAgent, seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { bootHttpApp, data, loginToken, resetThrottle, TEST_PASSWORD_HASH } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';

const describeDb = canRunDbTests() ? describe : describe.skip;

const SLUG = 'web';
const SHA_R1 = '1'.repeat(40);
const SHA_R2 = '2'.repeat(40);
const FEATURE_R1 = 'bundle-alpha';
const FEATURE_R2 = 'bundle-beta';
const ROLES = { reviewer: 'acp:claude', supervisor: 'native:fast' };

/**
 * The HTTP envelope exposes the translated message, not the key. Resolve the exact key (including
 * exception code) rather than accepting a substring or any response with the same status.
 */
function refusal(response: request.Response, key: string, args: Record<string, string> = {}): void {
  const [namespace, ...segments] = key.split('.');
  const catalog: unknown = JSON.parse(readFileSync(join(__dirname, '../../../src/i18n/en', `${namespace}.json`), 'utf8'));
  const sentence = segments.reduce<unknown>((node, segment) =>
    typeof node === 'object' && node !== null ? (node as Record<string, unknown>)[segment] : undefined, catalog);
  expect(typeof sentence).toBe('string');
  expect(response.body).toEqual({
    ret: Number(segments.at(-1)),
    message: String(sentence).replace(/\{(\w+)\}/g, (placeholder, name: string) => args[name] ?? placeholder),
  });
}

describeDb('POST /projects/:slug/threads/:id/flow-bundles', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let runnerId: string;
  let r1: string;
  let r2: string;
  let sequence = 0;
  let agent: Awaited<ReturnType<typeof seedFleetHttpAgent>>;
  /** A project member that holds `fleet.flow.create` and nothing of `fleet.flow.start`. */
  let createOnlyToken: string;
  const config = () => app.get<IFleetConfig>(FLEET_CFG, { strict: false });

  /** A PROJECT thread with published worktrees r1 (bundle-alpha) and r2 (bundle-beta). */
  const projectThread = async (): Promise<string> => {
    const thread = await db.chatThread.create({ data: {
      projectId: world.projectId, kind: 'PROJECT', title: `bundle-${++sequence}`,
      createdById: world.ids.root, createdByType: 'USER', backend: { kind: 'native', model: 'm1' }, skills: [],
      runnerId,
      worktrees: { create: [
        { repoId: r1, feature: FEATURE_R1, baseRef: 'main', specPath: `.nax/features/${FEATURE_R1}/spec.md`, specPublished: true, publishedSha: SHA_R1 },
        { repoId: r2, feature: FEATURE_R2, baseRef: 'main', specPath: `.nax/features/${FEATURE_R2}/spec.md`, specPublished: true, publishedSha: SHA_R2 },
      ] },
    } });
    return thread.id;
  };

  const pin = (repoId: string, specSha: string, costCapUsd: number | string) => ({ repoId, specSha, costCapUsd });
  const body = (over: Record<string, unknown> = {}) => ({
    repos: [pin(r1, SHA_R1, 10), pin(r2, SHA_R2, 5)],
    roles: ROLES,
    ...over,
  });
  const post = (threadId: string, token: string, payload: unknown = body()) => request(app.getHttpServer())
    .post(`/api/projects/${SLUG}/threads/${threadId}/flow-bundles`)
    .set({ Authorization: `Bearer ${token}` })
    .send(payload as object);

  const startTool = () => startFlowTool(
    app.get(ThreadsService, { strict: false }),
    app.get(FleetFlowBundleService, { strict: false }),
    app.get(ApprovalRequestQueries, { strict: false }),
    app.get(FleetReposService, { strict: false }),
    app.get(FlowRepoReadiness, { strict: false }),
    app.get(FleetTicketsService, { strict: false }),
  );
  const toolContext = (threadId: string) => ({
    projectId: world.projectId, projectSlug: SLUG,
    actor: { id: world.ids.root, actorType: 'user', email: 'root@koda.test', role: 'ADMIN' },
    threadId, jobId: null, now: new Date(), data: (text: string) => text, can: async () => true,
  } as unknown as ToolContext);

  const flowRows = (threadId: string) => db.fleetFlow.findMany({ where: { threadId } });

  beforeAll(async () => {
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    config().threadsEnabled = true;
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(app.getHttpServer(), db);
    runnerId = (await insertRunner(db)).id;
    const seedRepo = await db.fleetRepo.findUniqueOrThrow({ where: { id: world.repoId } });
    const extra = (id: string, name: string) => db.fleetRepo.create({ data: {
      id, projectId: world.projectId, provider: seedRepo.provider, host: seedRepo.host, owner: seedRepo.owner,
      name, defaultBranch: 'main', createdById: world.ids.root,
    } });
    // Explicit ids make the bundle's repoId ordering deterministic: r1 is always processed first.
    r1 = (await extra('bundle-r1', 'bundle-one')).id;
    r2 = (await extra('bundle-r2', 'bundle-two')).id;
    agent = await seedFleetHttpAgent(app.getHttpServer(), world.tokens.root);
    await rosterFleetAgent(db, agent.id, world.projectId);
    const creator = await db.user.create({ data: { email: 'bundle-creator@koda.test', name: 'Creator', passwordHash: TEST_PASSWORD_HASH } });
    await grantBaseline(db, { type: 'USER', id: creator.id });
    await grantKeys(db, { type: 'USER', id: creator.id }, ['project.read', 'fleet.flow.create'], world.projectId);
    await app.get(PermissionCache).invalidate();
    resetThrottle(app);
    createOnlyToken = await loginToken(app.getHttpServer(), 'bundle-creator@koda.test');
  }, 60_000);

  afterAll(async () => { await app?.close(); });

  beforeEach(async () => {
    resetThrottle(app);
    await db.approvalDecision.deleteMany();
    await db.approvalRequest.deleteMany();
    await db.fleetFlowFeature.deleteMany();
    await db.fleetFlow.deleteMany();
    await db.fleetActivity.deleteMany({ where: { entityType: 'flow' } });
    await db.auditEntry.deleteMany({ where: { key: { in: ['fleet.flow.create', 'fleet.flow.start'] } } });
  });

  it('AC-1: a project owner starts one APPROVED BUNDLE flow per pin with no approval request', async () => {
    const threadId = await projectThread();

    const response = await post(threadId, world.tokens.root).expect(201);

    const flows = data<FleetFlowDto[]>(response);
    expect(flows).toHaveLength(2);
    expect(flows.map((flow) => ({ repoId: flow.repoId, state: flow.state, mode: flow.approval?.mode, approverId: flow.approval?.approverId, requestId: flow.approval?.approvalRequestId })))
      .toEqual([
        { repoId: r1, state: 'APPROVED', mode: 'BUNDLE', approverId: world.ids.root, requestId: null },
        { repoId: r2, state: 'APPROVED', mode: 'BUNDLE', approverId: world.ids.root, requestId: null },
      ]);
    const rows = await flowRows(threadId);
    expect(rows).toHaveLength(2);
    expect(rows).toMatchObject([
      { repoId: r1, state: 'APPROVED', approvalMode: 'BUNDLE', approverId: world.ids.root, approvalRequestId: null, createdByType: 'USER', createdById: world.ids.root },
      { repoId: r2, state: 'APPROVED', approvalMode: 'BUNDLE', approverId: world.ids.root, approvalRequestId: null, createdByType: 'USER', createdById: world.ids.root },
    ]);
    // The one human approval is the bundle's: no `fleet.flow.start` ask is opened for a flow.
    expect(await db.approvalRequest.count()).toBe(0);
  });

  /**
   * worktree-cleanup US-004 AC-12: `koda_start_flow` covers a thread's live worktrees only, so a removed row that
   * still carries a published sha (history) is never pinned into a bundle.
   */
  it('US-004 AC-12: koda_start_flow covers only the live worktree, leaving a removed published row out', async () => {
    const threadId = await projectThread();
    await db.threadWorktree.update({
      where: { threadId_repoId: { threadId, repoId: r2 } },
      data: { removedAt: new Date('2026-10-17T00:00:00.000Z'), removedReason: 'pr_done' },
    });

    const preview = await startTool().preview?.(toolContext(threadId), {}) as { text: string; proposal: { repos: Array<{ repoId: string }> } } | undefined;

    expect(preview?.proposal.repos.map((pin) => pin.repoId)).toEqual([r1]);
    expect(preview?.text).toContain('acme/bundle-one');
    expect(preview?.text).not.toContain('acme/bundle-two');
    expect(await flowRows(threadId)).toEqual([]);
  });

  describe('a default branch that is not protected', () => {
    let isProtected: MockInstance<GitHubAppClient['isBranchProtected']>;

    beforeEach(async () => {
      const github = app.get(GitHubAppClient, { strict: false });
      vi.spyOn(github, 'mintReadOnlyToken').mockResolvedValue({ token: 'read-secret', expiresAt: new Date() });
      isProtected = vi.spyOn(github, 'isBranchProtected').mockImplementation(async (_token, _owner, name) => name !== 'bundle-two');
      await db.fleetRepo.updateMany({ where: { id: { in: [r1, r2] } }, data: { githubInstallationId: 77n } });
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      await db.fleetRepo.updateMany({ where: { id: { in: [r1, r2] } }, data: { githubInstallationId: null } });
    });

    it('refuses the whole bundle for a person and for an agent, naming the failing repository only', async () => {
      const threadId = await projectThread();
      for (const token of [world.tokens.root, agent.apiKey]) {
        refusal(await post(threadId, token).expect(409), 'fleet.flows.branchUnprotected.409', { repos: 'acme/bundle-two (main)' });
      }
      expect(await flowRows(threadId)).toEqual([]);
      expect(await db.approvalRequest.count()).toBe(0);
    });

    it('koda_start_flow refuses in its preview', async () => {
      const threadId = await projectThread();
      await expect(startTool().preview?.(toolContext(threadId), {})).rejects.toMatchObject({
        reason: 'branch_unprotected', detail: expect.stringContaining('acme/bundle-two (main)'),
      });
      expect(await flowRows(threadId)).toEqual([]);
      expect(await db.approvalRequest.count()).toBe(0);
    });

    it('starts both flows once every default branch is protected', async () => {
      isProtected.mockResolvedValue(true);
      const threadId = await projectThread();
      await post(threadId, world.tokens.root).expect(201);
      expect(await flowRows(threadId)).toHaveLength(2);
    });
  });

  it('AC-2: the same call by an agent answers 202 with a fleet.flow.start request and creates no flow', async () => {
    const threadId = await projectThread();

    const response = await post(threadId, agent.apiKey).expect(202);

    const pending = data<{ id: string; status: string; permissionKey: string }>(response);
    expect(pending).toMatchObject({ status: 'pending', permissionKey: 'fleet.flow.start' });
    expect(await db.approvalRequest.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({
      permissionKey: 'fleet.flow.start', variant: 'rest:fleet-thread-flow.bundle', projectId: world.projectId,
      status: 'pending', requiredMode: 'human', actorType: 'AGENT', actorId: agent.id,
    });
    expect(await flowRows(threadId)).toEqual([]);
    expect(await db.fleetFlowFeature.count()).toBe(0);
  });

  it('AC-3: approving that request as a project owner creates both flows with the request id', async () => {
    const threadId = await projectThread();
    const pending = data<{ id: string }>(await post(threadId, agent.apiKey).expect(202));

    const decision = await request(app.getHttpServer()).post(`/api/approvals/${pending.id}/decisions`)
      .set({ Authorization: `Bearer ${world.tokens.root}` }).send({ decision: 'approve' }).expect(200);

    expect(data<{ status: string }>(decision).status).toBe('executed');
    const rows = await flowRows(threadId);
    expect(rows).toHaveLength(2);
    expect(rows).toMatchObject([
      { repoId: r1, state: 'APPROVED', approvalMode: 'BUNDLE', approvalRequestId: pending.id, approverId: world.ids.root, createdByType: 'AGENT', createdById: agent.id },
      { repoId: r2, state: 'APPROVED', approvalMode: 'BUNDLE', approvalRequestId: pending.id, approverId: world.ids.root, createdByType: 'AGENT', createdById: agent.id },
    ]);
    expect(await db.approvalRequest.count()).toBe(1);
  });

  it('AC-5: the same repository twice answers 400 naming repos and writes nothing', async () => {
    const threadId = await projectThread();

    const response = await post(threadId, world.tokens.root, body({ repos: [pin(r1, SHA_R1, 10), pin(r1, SHA_R2, 5)] })).expect(400);

    refusal(response, 'fleet.flowBundleInput.-2', { reason: 'repos.1.repoId' });
    expect(await flowRows(threadId)).toEqual([]);
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('AC-6: eleven repositories answers 400 naming repos and writes nothing', async () => {
    const threadId = await projectThread();
    const repos = Array.from({ length: 11 }, (_, index) => pin(`bundle-r${index}`, SHA_R1, 1));

    const response = await post(threadId, world.tokens.root, body({ repos })).expect(400);

    refusal(response, 'fleet.flowBundleInput.-2', { reason: 'repos' });
    expect(await flowRows(threadId)).toEqual([]);
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('AC-7: a spec sha that is not 40 hex characters answers 400 naming repos', async () => {
    const threadId = await projectThread();

    const response = await post(threadId, world.tokens.root, body({ repos: [pin(r1, 'not-a-sha', 10)] })).expect(400);

    refusal(response, 'fleet.flowBundleInput.-2', { reason: 'repos.0.specSha' });
    expect(await flowRows(threadId)).toEqual([]);
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('AC-8: a caller without fleet.flow.create in the project answers 403', async () => {
    const threadId = await projectThread();

    const response = await post(threadId, world.tokens.viewer).expect(403);

    refusal(response, 'permissions.40003');
    expect(await flowRows(threadId)).toEqual([]);
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('AC-9: a caller with fleet.flow.create but without fleet.flow.start answers 403', async () => {
    const threadId = await projectThread();

    const response = await post(threadId, createOnlyToken).expect(403);

    refusal(response, 'permissions.40003');
    expect(await flowRows(threadId)).toEqual([]);
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('AC-10: a stale pin answers 409 fleet.flows.bundleStale through the route and creates no flow', async () => {
    const threadId = await projectThread();

    const response = await post(threadId, world.tokens.root, body({ repos: [pin(r1, SHA_R1, 10), pin(r2, 'f'.repeat(40), 5)] })).expect(409);

    refusal(response, 'fleet.flows.bundleStale.409', { repoId: r2 });
    expect(await flowRows(threadId)).toEqual([]);
    expect(await db.fleetFlowFeature.count()).toBe(0);
  });

  describe('mock-flow-checks: the notice recorded at start', () => {
    const SPEC_SHA256 = 'a'.repeat(64);
    /** r1 changes UI with no mock; r2 declares no UI change. */
    const uiThread = async (): Promise<string> => {
      const threadId = await projectThread();
      const mark = (repoId: string, latestSpecUiImpact: string) => db.threadWorktree.update({
        where: { threadId_repoId: { threadId, repoId } },
        data: { publishedSpecSha256: SPEC_SHA256, latestSpecSha256: SPEC_SHA256, latestSpecUiImpact },
      });
      await mark(r1, 'changes');
      await mark(r2, 'none');
      return threadId;
    };
    const records = async (threadId: string) => (await db.fleetFlow.findMany({
      where: { threadId }, include: { features: true }, orderBy: { repoId: 'asc' },
    })).map((flow) => ({
      repoId: flow.repoId, uiMockGap: flow.uiMockGap, uiMockGapAcked: flow.uiMockGapAcked,
      mockPaths: flow.features.flatMap((feature) => feature.mockPaths),
    }));
    const expected = (acked: boolean) => [
      { repoId: r1, uiMockGap: 'changes', uiMockGapAcked: acked, mockPaths: [] },
      { repoId: r2, uiMockGap: null, uiMockGapAcked: false, mockPaths: [] },
    ];

    it('starts both flows and records the gap on the one that has it', async () => {
      const threadId = await uiThread();

      const response = await post(threadId, world.tokens.root).expect(201);

      expect(data<FleetFlowDto[]>(response).map((flow) => flow.uiMockGap)).toEqual(['changes', null]);
      expect(await records(threadId)).toEqual(expected(false));
    });

    it('records the same values for a start held by approval and decided later', async () => {
      const threadId = await uiThread();
      const pending = data<{ id: string }>(await post(threadId, agent.apiKey, body({ ackNoMock: true })).expect(202));

      await request(app.getHttpServer()).post(`/api/approvals/${pending.id}/decisions`)
        .set({ Authorization: `Bearer ${world.tokens.root}` }).send({ decision: 'approve' }).expect(200);

      expect(await records(threadId)).toEqual(expected(true));
    });

    it('reads the published draft\'s impact when a newer draft exists', async () => {
      const threadId = await uiThread();
      const worktree = await db.threadWorktree.update({
        where: { threadId_repoId: { threadId, repoId: r1 } },
        data: { latestSpecSha256: 'b'.repeat(64), latestSpecUiImpact: 'changes' },
      });
      await db.threadSpecVersion.create({ data: {
        worktreeId: worktree.id, version: 1, content: 'spec', sha256: SPEC_SHA256, bytes: 4, uiImpact: 'none',
      } });

      await post(threadId, world.tokens.root).expect(201);

      expect((await records(threadId)).map((flow) => flow.uiMockGap)).toEqual([null, null]);
    });

    it('names the committed mocks of a worktree, and records no gap for it', async () => {
      const threadId = await uiThread();
      const mock = { slug: 'inbox', version: 1, sha256: 'c'.repeat(64), bytes: 10 };
      const created = await db.mock.create({ data: {
        projectId: world.projectId, threadId, slug: mock.slug, title: 'Inbox', latestVersion: 1, approvedVersion: 1,
        targetRepoIds: [r1], createdByType: 'USER', createdById: world.ids.root,
        versions: { create: { version: 1, sha256: mock.sha256, bytes: mock.bytes, storageKey: `mocks/${threadId}/inbox/1`, createdByType: 'USER', createdById: world.ids.root } },
      } });
      await db.threadWorktree.update({
        where: { threadId_repoId: { threadId, repoId: r1 } },
        data: { publishedMockSetSha256: mockSetOf([{ id: created.id, ...mock }]).sha256 },
      });

      await post(threadId, world.tokens.root, body({ ackNoMock: true })).expect(201);

      expect(await records(threadId)).toEqual([
        { repoId: r1, uiMockGap: null, uiMockGapAcked: false, mockPaths: [`.nax/features/${FEATURE_R1}/mocks/inbox.html`] },
        { repoId: r2, uiMockGap: null, uiMockGapAcked: false, mockPaths: [] },
      ]);
    });

    it('refuses a non-boolean acknowledgement', async () => {
      const threadId = await uiThread();

      const response = await post(threadId, world.tokens.root, body({ ackNoMock: 'yes' })).expect(400);

      refusal(response, 'fleet.flowBundleInput.-2', { reason: 'ackNoMock' });
      expect(await flowRows(threadId)).toEqual([]);
    });
  });
});
