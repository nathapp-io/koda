import type { NathApplication } from '@nathapp/nestjs-app';
import { TRANSACTION_MANAGER, type ITransactionManager } from '@nathapp/nestjs-data';
import type { PrismaClient } from '../../../src/generated/prisma/client';
import { FleetFlowsService } from '../../../src/fleet/flows/fleet-flows.service';
import { FleetFlowTicker } from '../../../src/fleet/flows/fleet-flow.ticker';
import { GitHubAppClient } from '../../../src/fleet/git-broker/github-app-client';
import { fixtureDb, withTestActor } from '../../helpers/action-context';
import { FLOW_REVIEW_CAPS, insertRunner, seedFleetBase } from '../../helpers/fleet-fixtures';
import { bootHttpApp } from '../../helpers/http-app';
import { resetDb } from '../../helpers/reset-db';
import { canRunDbTests } from '../../helpers/test-environment';

const integration = canRunDbTests() ? describe : describe.skip;
const SHA = 'a'.repeat(40);
const FEATURE = 'inbox';
const SPEC = `.nax/features/${FEATURE}/spec.md`;
const NAMED = `.nax/features/${FEATURE}/mocks/inbox.html`;
const UNNAMED = `.nax/features/${FEATURE}/mocks/inbox-empty.html`;
const now = new Date('2026-11-07T12:00:00.000Z');
const approvedAt = new Date(now.getTime() - 120_000);

integration('mock facts of a thread flow PRD review (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;

  beforeAll(async () => {
    vi.stubEnv('FLEET_THREADS_ENABLED', 'true');
    vi.stubEnv('FLEET_SWEEP_ENABLED', 'false');
    vi.stubEnv('OUTBOX_RELAY_ENABLED', 'false');
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
  }, 60_000);

  afterAll(async () => {
    try { await app?.close(); } finally { vi.unstubAllEnvs(); }
  });

  it('names each committed mock and whether the published spec names it', async () => {
    const { projectId, repoId, adminId: creatorId } = await seedFleetBase(db);
    const runnerId = (await insertRunner(db, { capabilities: FLOW_REVIEW_CAPS, createdById: creatorId })).id;
    const thread = await db.chatThread.create({ data: { projectId, repoId, title: 'inbox', createdById: creatorId, backend: { kind: 'native', model: 'm1' }, skills: [], feature: FEATURE, specPath: SPEC, baseRef: 'main', runnerId, worktrees: { create: { repoId, feature: FEATURE, specPath: SPEC, baseRef: 'main', publishedSha: SHA, specPublished: true, publishedSpecSha256: 'e'.repeat(64) } } }, include: { worktrees: true } });
    const worktreeId = thread.worktrees[0].id;
    const version = (number: number, sha256: string, content: string) => db.threadSpecVersion.create({ data: { worktreeId, version: number, sha256, content, bytes: content.length } });
    await version(1, 'e'.repeat(64), `SPEC-TEXT: the story follows ${NAMED}`);
    // A newer draft that was never published says nothing about the published spec.
    await version(2, 'f'.repeat(64), `draft ${UNNAMED}`);
    const { flow } = await withTestActor({ type: 'USER', id: creatorId }, () => app.get(FleetFlowsService).create({
      entry: 'THREAD', threadId: thread.id, features: [{ feature: FEATURE, specPath: SPEC, dependsOn: [] }],
      roles: { reviewer: 'acp:claude', supervisor: 'native:fast' }, costCapUsd: '25',
    }, { type: 'USER', id: creatorId }, { projectId, now: approvedAt }));
    await db.fleetFlow.update({ where: { id: flow.id }, data: { state: 'RUNNING', approvalMode: 'REQUEST', approverId: creatorId, approvedAt } });
    const flowFeature = await db.fleetFlowFeature.update({
      where: { id: flow.features[0].id }, data: { state: 'RUNNING', currentStep: 'PLAN', mockPaths: [UNNAMED, NAMED] },
    });
    await db.fleetJob.create({ data: {
      projectId, repoId, flowId: flow.id, flowFeatureId: flowFeature.id, flowStep: 'PLAN', command: 'PLAN', ref: SHA,
      feature: FEATURE, profiles: [], selectorLabels: [], maxCostUsd: '10', requestedById: creatorId, state: 'COMPLETED',
      finishedAt: new Date(now.getTime() - 10_000), resultBranch: `feat/${FEATURE}`, resultSha: SHA,
    } });

    await app.get(FleetFlowTicker).tick(now);

    const review = await db.fleetJob.findFirstOrThrow({ where: { flowId: flow.id, flowStep: 'PRD_REVIEW' } });
    const { task } = review.agentInput as { task: string };
    expect(task).toContain(`Mocks committed on this branch:\n- ${UNNAMED} (not named in the spec)`);
    expect(task).toContain(`- ${NAMED} (named in the spec)`);
    expect(task).not.toContain('SPEC-TEXT');

    // koda's own check after the review: the spec names one mock, and the PRD on the PLAN head dropped it.
    const github = app.get(GitHubAppClient);
    const inTransaction: boolean[] = [];
    vi.spyOn(github, 'mintReadOnlyToken').mockResolvedValue({ token: 'test-read-token', expiresAt: now });
    const getFile = vi.spyOn(github, 'getFile').mockImplementation(async () => {
      inTransaction.push(app.get<ITransactionManager>(TRANSACTION_MANAGER).isInTransaction());
      return { sha: 'blob', size: 2, content: Buffer.from('{}') };
    });
    await db.fleetJob.update({ where: { id: review.id }, data: {
      state: 'COMPLETED', finishedAt: new Date(now.getTime() + 1_000),
      agentResult: { status: 'completed', output: JSON.stringify({ findings: [], prdEdits: [] }), truncated: false, deniedAsks: [], deniedAsksTruncated: false },
    } });

    await app.get(FleetFlowTicker).tick(new Date(now.getTime() + 2_000));

    expect(await db.fleetJob.count({ where: { flowId: flow.id, flowStep: 'RUN' } })).toBe(1);
    expect(getFile).toHaveBeenCalledExactlyOnceWith('test-read-token', 'acme', expect.any(String), `.nax/features/${FEATURE}/prd.json`, SHA);
    expect(inTransaction).toEqual([false]);
    expect(await db.fleetFlowFeature.findUniqueOrThrow({ where: { id: flowFeature.id } })).toMatchObject({ mockRefsMissing: [NAMED] });
    expect(await db.fleetFlow.findUniqueOrThrow({ where: { id: flow.id } })).toMatchObject({ state: 'RUNNING', stopReason: null });
    getFile.mockRestore();
    vi.mocked(github.mintReadOnlyToken).mockRestore();
  });
});
