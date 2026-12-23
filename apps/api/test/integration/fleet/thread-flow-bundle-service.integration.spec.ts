import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { ConflictAppException } from '../../../src/common/exceptions/conflict-app.exception';
import {
  FleetFlowBundleService,
  type FlowBundleInput,
  type FlowBundlePin,
} from '../../../src/fleet/flows/fleet-flow-bundle.service';
import { FleetFlowsService } from '../../../src/fleet/flows/fleet-flows.service';
import { fixtureDb, withTestActor } from '../../helpers/action-context';
import { bootHttpApp } from '../../helpers/http-app';
import { seedFleetHttpWorld, type FleetHttpWorld } from '../../helpers/fleet-fixtures';
import { seedThreadJobFor } from '../../helpers/thread-fixtures';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';

const integration = canRunDbTests() ? describe : describe.skip;

const SHA_R1 = '1'.repeat(40);
const SHA_R2 = '2'.repeat(40);
const FEATURE_R1 = 'bundle-alpha';
const FEATURE_R2 = 'bundle-beta';
const ROLES = { reviewer: 'acp:claude', supervisor: 'native:fast' };
const CREATOR = 'bundle-owner';
const APPROVER = 'bundle-approver';

integration('FleetFlowBundleService.start', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let bundle: FleetFlowBundleService;
  let flows: FleetFlowsService;
  let r1: string;
  let r2: string;
  let runnerId: string;
  let sequence = 0;

  /** A PROJECT thread with published worktrees r1 (flow-alpha) and r2 (flow-beta). */
  const projectThread = async () => {
    const seed = await seedThreadJobFor(db, world, { runnerId, apiKey: 'unused' }, {
      kind: 'PROJECT', feature: `bundle-${++sequence}`,
    });
    await db.threadWorktree.create({ data: {
      threadId: seed.threadId, repoId: r1, feature: FEATURE_R1, baseRef: 'main',
      specPath: `.nax/features/${FEATURE_R1}/spec.md`, specPublished: true, publishedSha: SHA_R1,
    } });
    await db.threadWorktree.create({ data: {
      threadId: seed.threadId, repoId: r2, feature: FEATURE_R2, baseRef: 'main',
      specPath: `.nax/features/${FEATURE_R2}/spec.md`, specPublished: true, publishedSha: SHA_R2,
    } });
    return seed.threadId;
  };

  const bothPins = (): FlowBundlePin[] => [
    { repoId: r1, specSha: SHA_R1, costCapUsd: '10' },
    { repoId: r2, specSha: SHA_R2, costCapUsd: '5' },
  ];
  const input = (threadId: string, repos: FlowBundlePin[]): FlowBundleInput => ({
    projectId: world.projectId, threadId, repos, roles: ROLES, ackNoMock: false,
  });
  const start = (
    threadId: string,
    repos: FlowBundlePin[],
    approval: { approverId: string; requestId: string | null } = { approverId: APPROVER, requestId: null },
  ) => withTestActor({ type: 'USER', id: CREATOR }, () => bundle.start(
    input(threadId, repos), { type: 'USER', id: CREATOR }, approval,
  ));
  const flowRows = (threadId: string) => db.fleetFlow.findMany({
    where: { threadId }, include: { features: { orderBy: { position: 'asc' } } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const startedRequests = () => db.approvalRequest.findMany({ where: { permissionKey: 'fleet.flow.start' } });

  beforeAll(async () => {
    vi.stubEnv('FLEET_THREADS_ENABLED', 'true');
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(app.getHttpServer(), db);
    bundle = app.get(FleetFlowBundleService, { strict: false });
    flows = app.get(FleetFlowsService, { strict: false });
    const runner = await db.runner.create({ data: {
      name: 'bundle-runner', apiKeyHash: 'bundle-runner', os: 'linux', arch: 'x64', labels: [], capacity: 5,
      enabled: true, protocolVersion: 4, daemonVersion: '1', bootId: 'boot', lastSeenAt: new Date(), capabilities: {}, createdById: world.ids.root,
    } });
    runnerId = runner.id;
    // Explicit ids make the repoId ordering of a bundle deterministic: r1 is always processed first.
    const seedRepo = await db.fleetRepo.findUniqueOrThrow({ where: { id: world.repoId } });
    const extra = (id: string, name: string) => db.fleetRepo.create({ data: {
      id, projectId: world.projectId, provider: seedRepo.provider, host: seedRepo.host, owner: seedRepo.owner,
      name, defaultBranch: 'main', createdById: world.ids.root,
    } });
    r1 = (await extra('bundle-r1', 'bundle-one')).id;
    r2 = (await extra('bundle-r2', 'bundle-two')).id;
  }, 60_000);

  afterAll(async () => {
    try { await app?.close(); } finally { vi.unstubAllEnvs(); }
  });

  beforeEach(async () => {
    await db.approvalDecision.deleteMany();
    await db.approvalRequest.deleteMany();
    await db.fleetFlowFeature.deleteMany();
    await db.fleetFlow.deleteMany();
    await db.auditEntry.deleteMany({ where: { key: 'fleet.flow.create' } });
    await db.fleetActivity.deleteMany({ where: { entityType: 'flow' } });
  });

  it('AC-1: a PROJECT thread with two published worktrees starts one flow per pin', async () => {
    const threadId = await projectThread();

    const { flows: created } = await start(threadId, bothPins());

    expect(created).toHaveLength(2);
    expect(created.map((flow) => flow.repoId)).toEqual([r1, r2]);
    expect(await flowRows(threadId)).toHaveLength(2);
    // The bundle service's reader for other modules answers the live flow of that thread on that repo.
    await expect(bundle.findLive(threadId, r1)).resolves.toMatchObject({ repoId: r1, threadId, state: 'APPROVED' });
    await expect(bundle.findLive(threadId, world.repoId)).resolves.toBeNull();
  });

  it('AC-2: each flow is APPROVED by BUNDLE with the bundle approver', async () => {
    const threadId = await projectThread();

    const { flows: created } = await start(threadId, bothPins());

    expect(created).toMatchObject([
      { repoId: r1, state: 'APPROVED', approvalMode: 'BUNDLE', approverId: APPROVER },
      { repoId: r2, state: 'APPROVED', approvalMode: 'BUNDLE', approverId: APPROVER },
    ]);
    expect(created.map(({ approvedAt }) => approvedAt)).toSatisfy(
      (dates: Array<Date | null>) => dates.every((date) => date instanceof Date),
    );
    expect(await flowRows(threadId)).toMatchObject([
      { repoId: r1, state: 'APPROVED', approvalMode: 'BUNDLE', approverId: APPROVER },
      { repoId: r2, state: 'APPROVED', approvalMode: 'BUNDLE', approverId: APPROVER },
    ]);
  });

  it('AC-3: each flow pins its worktree branch, spec sha and four-place cost cap', async () => {
    const threadId = await projectThread();

    const { flows: created } = await start(threadId, bothPins());

    // The domain record is the API's decimal-string representation: four places, never a float.
    expect(created).toMatchObject([
      { repoId: r1, branch: `feat/${FEATURE_R1}`, specSha: SHA_R1, setSha: SHA_R1, costCapUsd: '10.0000', spentUsd: '0.0000' },
      { repoId: r2, branch: `feat/${FEATURE_R2}`, specSha: SHA_R2, setSha: SHA_R2, costCapUsd: '5.0000', spentUsd: '0.0000' },
    ]);
    const rows = await flowRows(threadId);
    expect(rows.map((row) => ({ repoId: row.repoId, branch: row.branch, specSha: row.specSha, setSha: row.setSha, pinnedRunnerId: row.pinnedRunnerId })))
      .toEqual([
        { repoId: r1, branch: `feat/${FEATURE_R1}`, specSha: SHA_R1, setSha: SHA_R1, pinnedRunnerId: runnerId },
        { repoId: r2, branch: `feat/${FEATURE_R2}`, specSha: SHA_R2, setSha: SHA_R2, pinnedRunnerId: runnerId },
      ]);
    expect(rows.map((row) => row.costCapUsd.toFixed(4))).toEqual(['10.0000', '5.0000']);
  });

  it('AC-4: each flow carries exactly one normalized feature of its own worktree', async () => {
    const threadId = await projectThread();

    const { flows: created } = await start(threadId, bothPins());

    const expected = [
      { feature: FEATURE_R1, specPath: `.nax/features/${FEATURE_R1}/spec.md` },
      { feature: FEATURE_R2, specPath: `.nax/features/${FEATURE_R2}/spec.md` },
    ];
    expect(created.map(({ features }) => features.map(({ feature, specPath }) => ({ feature, specPath })))).toEqual(
      expected.map((projection) => [projection]),
    );
    // The record keeps its normal fields: an id, position 0, no dependencies, and no start yet.
    for (const flow of created) {
      expect(flow.features).toHaveLength(1);
      expect(flow.features[0]).toMatchObject({
        flowId: flow.id, position: 0, dependsOn: [], state: 'PENDING', currentStep: null, prNumber: null,
      });
      expect(flow.features[0].id).toBeTruthy();
    }
  });

  it('AC-5: starting a bundle opens no fleet.flow.start approval request', async () => {
    const threadId = await projectThread();

    await start(threadId, bothPins());

    expect(await startedRequests()).toEqual([]);
    expect(await db.approvalRequest.count()).toBe(0);
  });

  it('AC-6: the approval request id is stored on every flow of the bundle', async () => {
    const threadId = await projectThread();

    const { flows: created } = await start(threadId, bothPins(), { approverId: APPROVER, requestId: 'req1' });

    expect(created.map(({ approvalRequestId }) => approvalRequestId)).toEqual(['req1', 'req1']);
    expect((await flowRows(threadId)).map(({ approvalRequestId }) => approvalRequestId)).toEqual(['req1', 'req1']);
  });

  it('AC-7: a stale pin refuses the whole bundle with bundleStale and creates no flow', async () => {
    const threadId = await projectThread();
    const pins = bothPins();
    pins[0] = { repoId: r1, specSha: SHA_R1, costCapUsd: '10' };
    pins[1] = { repoId: r2, specSha: 'f'.repeat(40), costCapUsd: '5' };

    const error = await start(threadId, pins).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(ConflictAppException);
    expect((error as ConflictAppException).prefix).toBe('fleet.flows.bundleStale');
    expect((error as ConflictAppException).args).toEqual({ repoId: r2 });
    // r1 was already created inside the transaction, so this also proves the rollback.
    expect(await db.fleetFlow.count()).toBe(0);
    expect(await db.fleetFlowFeature.count()).toBe(0);
  });

  it('AC-8: a pin while the thread has a live flow on that repository refuses threadBusy', async () => {
    const threadId = await projectThread();
    const live = await db.fleetFlow.create({ data: {
      projectId: world.projectId, repoId: r1, threadId, entry: 'THREAD', createdByType: 'USER', createdById: CREATOR,
      branch: `feat/${FEATURE_R1}`, specSha: SHA_R1, setSha: SHA_R1, reviewerRole: ROLES.reviewer,
      supervisorRole: ROLES.supervisor, costCapUsd: '10', state: 'APPROVED', approvalMode: 'BUNDLE', approverId: APPROVER,
      features: { create: { position: 0, feature: FEATURE_R1, specPath: `.nax/features/${FEATURE_R1}/spec.md`, dependsOn: [], state: 'PENDING' } },
    } });

    const error = await start(threadId, bothPins()).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(ConflictAppException);
    expect((error as ConflictAppException).prefix).toBe('fleet.flows.threadBusy');
    expect((error as ConflictAppException).args).toEqual({ flowId: live.id });
    expect((await flowRows(threadId)).map(({ id }) => id)).toEqual([live.id]);
  });

  it('AC-9: a pin that is no worktree of the thread refuses threads.noWorktree', async () => {
    const threadId = await projectThread();
    const pins = [...bothPins(), { repoId: 'bundle-r9', specSha: '9'.repeat(40), costCapUsd: '1' }];

    const error = await start(threadId, pins).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(ConflictAppException);
    expect((error as ConflictAppException).prefix).toBe('threads.noWorktree');
    expect((error as ConflictAppException).args).toEqual({ repoId: 'bundle-r9' });
    expect(await db.fleetFlow.count()).toBe(0);
  });

  it('AC-10: two concurrent starts create the flows once and the other answers threadBusy', async () => {
    const threadId = await projectThread();

    const results = await Promise.allSettled([start(threadId, bothPins()), start(threadId, bothPins())]);

    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(ConflictAppException);
    expect((rejected[0].reason as ConflictAppException).prefix).toBe('fleet.flows.threadBusy');
    expect((await flowRows(threadId)).map(({ repoId }) => repoId)).toEqual([r1, r2]);
    expect(await db.fleetFlow.count()).toBe(2);
  });

  it("AC-11: starting a bundle leaves the thread's pre-approval tick unchanged", async () => {
    const threadId = await projectThread();
    const tick = { userId: CREATOR, at: '2026-11-01T00:00:00.000Z', costCapUsd: '80' };
    await db.chatThread.update({ where: { id: threadId }, data: { preApproval: tick } });

    await start(threadId, bothPins());

    expect((await db.chatThread.findUniqueOrThrow({ where: { id: threadId } })).preApproval).toEqual(tick);
    expect(await flowRows(threadId)).toMatchObject([
      { state: 'APPROVED', approvalMode: 'BUNDLE' },
      { state: 'APPROVED', approvalMode: 'BUNDLE' },
    ]);
  });

  it('AC-12: create for a REPO thread without a covering tick still asks for its own start approval', async () => {
    const seed = await seedThreadJobFor(db, world, { runnerId, apiKey: 'unused' }, {
      kind: 'REPO', feature: `bundle-repo-${++sequence}`,
    });
    await db.threadWorktree.updateMany({ where: { threadId: seed.threadId }, data: { specPublished: true, publishedSha: SHA_R1 } });

    const { flow } = await withTestActor({ type: 'USER', id: CREATOR }, () => flows.create({
      entry: 'THREAD', threadId: seed.threadId,
      features: [{ feature: seed.feature, specPath: `.nax/features/${seed.feature}/spec.md`, dependsOn: [] }],
      roles: ROLES, costCapUsd: '10',
    }, { type: 'USER', id: CREATOR }, { projectId: world.projectId }));

    const requests = await startedRequests();
    expect(requests).toHaveLength(1);
    expect(flow).toMatchObject({ state: 'PENDING', approvalMode: null, approvalRequestId: requests[0].id });
    expect(requests[0]).toMatchObject({
      permissionKey: 'fleet.flow.start', projectId: world.projectId, origin: 'system', status: 'pending',
      input: { flowId: flow.id, specSha: SHA_R1 },
    });
  });
});
