/**
 * Operator actions US-011 — reading the actions and switching them over HTTP, against PostgreSQL.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/operator/operator-actions-api.integration.spec.ts
 */
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { Prisma, type PrismaClient } from '../../../../src/generated/prisma/client';
import { grantKeys } from '../../../../src/approvals/test-helpers/approval-fixtures';
import {
  OPERATOR_ACTION_KINDS,
  type OperatorActionEvidence,
  type StopLeftoversEvidence,
} from '../../../../src/fleet/operator/domain/operator-action.domain';
import { OperatorTicker } from '../../../../src/fleet/operator/operator.ticker';
import { PermissionCache } from '../../../../src/permissions/permission-cache';
import { fixtureDb } from '../../../helpers/action-context';
import { insertRunner, seedFleetHttpAgent, seedFleetHttpWorld, type FleetHttpWorld } from '../../../helpers/fleet-fixtures';
import { bootHttpApp, data } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

vi.setConfig({ testTimeout: 60_000 });

const OVERVIEW = '/api/fleet/operator';
const ACTIONS = '/api/fleet/operator/actions';
/** The audit key of the action switch (US-011). */
const AUDIT_KEY = 'fleet.operator.action.update';

interface ActionSwitchView {
  id: string;
  enabled: boolean;
}

interface OverviewView {
  generatedAt: string;
  checks: Array<{ id: string; enabled: boolean }>;
  projects: Array<{ id: string; slug: string }>;
  actions: ActionSwitchView[];
}

interface ActionView {
  id: string;
  kind: string;
  outcome: string;
  subjectId: string;
  subjectName: string;
  projectSlug: string | null;
  startedAt: string;
  finishedAt: string | null;
  silentSec: number | null;
  ignoredCancels: number | null;
  url: string | null;
  ciJobs: string[] | null;
  processes: number | null;
  programs: string[] | null;
}

interface PageView<T> {
  total: number;
  current: number;
  size: number;
  hasNext: boolean;
  hasPrev: boolean;
  records: T[];
}

/** A time well before the run, so every fixture stamp is explicit. */
const BASE = new Date('2027-03-01T08:00:00.000Z').getTime();
const minute = (n: number): Date => new Date(BASE + n * 60_000);

describeIntegration('fleet operator actions API (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let ticker: OperatorTicker;
  /** The start of the process: the run's boot grace is measured from it. */
  let started: Date;
  /** An agent that holds `fleet.operator.action.update` globally. */
  let agent: { id: string; slug: string; apiKey: string };
  let seq = 0;

  const bearer = (token: string): { Authorization: string } => ({ Authorization: `Bearer ${token}` });
  const asRoot = (): { Authorization: string } => bearer(world.tokens.root);
  const overview = async (): Promise<OverviewView> =>
    data<OverviewView>(await request(server).get(OVERVIEW).set(asRoot()).expect(200));
  const actionsPage = async (query = '', token = world.tokens.root): Promise<PageView<ActionView>> =>
    data<PageView<ActionView>>(await request(server).get(`${ACTIONS}${query}`).set(bearer(token)).expect(200));
  const patchAction = (id: string, body: object, token = world.tokens.root) =>
    request(server).patch(`${ACTIONS}/${id}`).set(bearer(token)).send(body);

  interface SeedStop {
    projectId: string | null;
    startedAt: Date;
    outcome?: string;
    finishedAt?: Date | null;
  }

  /** A stored stop of a silent job, as `startJob` would have written it. */
  const createStop = (over: SeedStop): Promise<{ id: string }> => {
    const subjectId = `job-${++seq}`;
    const evidence: OperatorActionEvidence = {
      silentSec: 1801, leaseEpoch: 1, repo: 'acme/app',
      requestedById: world.ids.root, requestedByType: 'USER',
    };
    return db.operatorAction.create({
      data: {
        kind: 'stop_job',
        key: `stop_job:${subjectId}:1`,
        subjectId,
        subjectName: `quiet-${seq}`,
        projectId: over.projectId,
        evidence: evidence as unknown as Prisma.InputJsonValue,
        outcome: over.outcome ?? 'pending',
        startedAt: over.startedAt,
        finishedAt: over.finishedAt ?? null,
      },
      select: { id: true },
    });
  };

  /** A stored restart of a runner, whose evidence holds the boot id the answer must not carry. */
  const createRestart = (over: { startedAt: Date; outcome?: string; finishedAt?: Date | null }): Promise<{ id: string }> => {
    const subjectId = `runner-${++seq}`;
    const evidence: OperatorActionEvidence = { ignoredCancels: 2, bootId: 'boot-secret-9' };
    return db.operatorAction.create({
      data: {
        kind: 'restart_runner',
        key: `restart_runner:${subjectId}:2027-03-01T07:00:00.000Z`,
        subjectId,
        subjectName: `runner-name-${seq}`,
        projectId: null,
        evidence: evidence as unknown as Prisma.InputJsonValue,
        outcome: over.outcome ?? 'restarted',
        startedAt: over.startedAt,
        finishedAt: over.finishedAt ?? null,
      },
      select: { id: true },
    });
  };

  /** operator-leftovers US-013: a stored stop of a finished job's leftovers, as the operator writes it. */
  const createStopLeftovers = (
    over: { projectId: string | null; startedAt: Date; outcome?: string; finishedAt?: Date | null },
  ): Promise<{ id: string }> => {
    const jobId = `job-left-${++seq}`;
    const runnerId = `runner-left-${seq}`;
    const evidence: StopLeftoversEvidence = {
      runnerId, runnerName: `box-${seq}`, leaseEpoch: 2, repo: 'acme/app', processes: 3, programs: ['bun', 'node'],
    };
    return db.operatorAction.create({
      data: {
        kind: 'stop_leftovers',
        key: `stop_leftovers:${runnerId}:${jobId}:2`,
        subjectId: jobId,
        subjectName: `left-${seq}`,
        projectId: over.projectId,
        evidence: evidence as unknown as Prisma.InputJsonValue,
        outcome: over.outcome ?? 'pending',
        startedAt: over.startedAt,
        finishedAt: over.finishedAt ?? null,
      },
      select: { id: true },
    });
  };

  /** The policy that makes an agent's switch wait for a person. */
  const humanAgentPolicy = (): Promise<unknown> => db.approvalPolicy.create({
    data: {
      selector: `*|${AUDIT_KEY}|type:AGENT`, projectId: null, permissionPattern: AUDIT_KEY,
      principalType: 'AGENT', mode: 'human', updatedByType: 'SYSTEM', updatedById: 'test',
    },
  });

  /** Ten minutes after the start, well past the boot grace of `runnerOfflineSec` (90 s). */
  const now = (): Date => new Date(started.getTime() + 10 * 60_000);

  /** A RUNNING job of the command `RUN` on an online runner, its last heartbeat `silentSec` before `at`. */
  const silentJob = async (at: Date, silentSec: number): Promise<{ jobId: string; runnerId: string }> => {
    const runner = await insertRunner(db, {
      name: `op-actions-api-${++seq}`,
      lastSeenAt: new Date(at.getTime() - 10_000),
      capacity: 10,
    });
    const beat = new Date(at.getTime() - silentSec * 1000);
    const job = await db.fleetJob.create({
      data: {
        projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'RUN',
        profiles: ['fast'], maxCostUsd: new Prisma.Decimal(2), selectorLabels: [],
        requestedById: world.ids.root, feature: `quiet-${++seq}`,
        state: 'RUNNING', runnerId: runner.id, runnerBootId: 'boot-1', leaseEpoch: 1,
        queuedAt: new Date(at.getTime() - 12 * 60_000),
        assignedAt: new Date(at.getTime() - 11 * 60_000),
        startedAt: beat, lastHeartbeatAt: beat,
      },
      select: { id: true },
    });
    return { jobId: job.id, runnerId: runner.id };
  };

  beforeAll(async () => {
    started = new Date();
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server, db);
    ticker = app.get(OperatorTicker);

    agent = await seedFleetHttpAgent(server, world.tokens.root);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await db.operatorAction.deleteMany();
    await db.operatorActionSwitch.deleteMany();
    await db.operatorFinding.deleteMany();
    await db.operatorCheck.deleteMany();
    await db.auditEntry.deleteMany();
    await db.approvalDecision.deleteMany();
    await db.approvalRequest.deleteMany();
    await db.approvalPolicy.deleteMany();
    await db.fleetJob.deleteMany();
    await db.runner.deleteMany();
  });

  it('AC-1: GET /fleet/operator answers every action in order, all enabled, on an empty database', async () => {
    const body = await overview();

    expect(body.actions).toEqual([
      { id: 'stop_job', enabled: true },
      { id: 'restart_runner', enabled: true },
      // operator-ci-rerun US-008: the CI rerun's switch, on without a row.
      { id: 'rerun_ci', enabled: true },
      // operator-leftovers US-013: the leftover stop's switch, on without a row.
      { id: 'stop_leftovers', enabled: true },
    ]);
    expect(body.actions.map((action) => action.id)).toEqual([...OPERATOR_ACTION_KINDS]);
  });

  it('AC-2: GET /fleet/operator/actions answers a stored stop with its kind, outcome, subject name, project slug and silentSec, and ignoredCancels null', async () => {
    const stop = await createStop({ projectId: world.projectId, startedAt: minute(0) });

    const page = await actionsPage();

    expect(page.total).toBe(1);
    expect(page.records[0]).toMatchObject({
      id: stop.id,
      kind: 'stop_job',
      outcome: 'pending',
      subjectName: 'quiet-1',
      projectSlug: 'web',
      silentSec: 1801,
      ignoredCancels: null,
      startedAt: minute(0).toISOString(),
      finishedAt: null,
    });
  });

  it('US-011 AC-1: a rerun action answers its URL and CI job names', async () => {
    await db.operatorAction.create({
      data: {
        kind: 'rerun_ci', key: `rerun-${++seq}`, subjectId: 'run-1', subjectName: 'CI on #12',
        projectId: world.projectId,
        evidence: { repo: 'acme/app', prNumber: 12, url: 'https://github.com/acme/app/actions/runs/12', jobs: ['test', 'lint'] },
        outcome: 'passed', startedAt: minute(0), finishedAt: minute(3),
      },
    });

    const page = await actionsPage();

    expect(page.records[0]).toMatchObject({
      kind: 'rerun_ci', url: 'https://github.com/acme/app/actions/runs/12', ciJobs: ['test', 'lint'],
    });
  });

  it('US-013 AC-9: GET /fleet/operator/actions answers processes and programs for a stop_leftovers', async () => {
    const stop = await createStopLeftovers({ projectId: world.projectId, startedAt: minute(0) });

    const page = await actionsPage();

    expect(page.total).toBe(1);
    expect(page.records[0]).toMatchObject({
      id: stop.id, kind: 'stop_leftovers', outcome: 'pending', subjectName: expect.stringMatching(/^left-\d+$/),
      projectSlug: 'web',
      processes: 3, programs: ['bun', 'node'],
      // The log fields of the other kinds stay empty on a stop of leftovers.
      silentSec: null, ignoredCancels: null, url: null, ciJobs: null,
    });
  });

  it('US-013 AC-14: answers processes null and programs null for stop_job, restart_runner and rerun_ci, keeping their other log fields', async () => {
    await createStop({ projectId: world.projectId, startedAt: minute(0) });
    await createRestart({ startedAt: minute(1), finishedAt: minute(2) });
    await db.operatorAction.create({
      data: {
        kind: 'rerun_ci', key: `rerun-${++seq}`, subjectId: 'run-1', subjectName: 'CI on #12',
        projectId: world.projectId,
        evidence: { repo: 'acme/app', prNumber: 12, url: 'https://github.com/acme/app/actions/runs/12', jobs: ['test'] },
        outcome: 'passed', startedAt: minute(3), finishedAt: minute(4),
      },
    });

    const page = await actionsPage();

    expect(page.records.map((record) => record.kind)).toEqual(['rerun_ci', 'restart_runner', 'stop_job']);
    for (const record of page.records) expect(record).toMatchObject({ processes: null, programs: null });
    expect(page.records[0]).toMatchObject({
      url: 'https://github.com/acme/app/actions/runs/12', ciJobs: ['test'], silentSec: null, ignoredCancels: null,
    });
    expect(page.records[1]).toMatchObject({ ignoredCancels: 2, silentSec: null, url: null, ciJobs: null, projectSlug: null });
    expect(page.records[2]).toMatchObject({
      silentSec: 1801, ignoredCancels: null, url: null, ciJobs: null, projectSlug: 'web',
    });
  });

  it('US-011 AC-2: stop action answers null URL and CI jobs', async () => {
    await createStop({ projectId: world.projectId, startedAt: minute(0) });

    const page = await actionsPage();

    expect(page.records[0]).toMatchObject({ kind: 'stop_job', url: null, ciJobs: null });
  });

  it('AC-3: the answer of GET /fleet/operator/actions holds neither the requester id nor the runner boot id', async () => {
    await createStop({ projectId: world.projectId, startedAt: minute(0) });
    await createRestart({ startedAt: minute(1), finishedAt: minute(2) });

    const page = await actionsPage();

    const serialised = JSON.stringify(page);
    expect(serialised).not.toContain(world.ids.root);
    expect(serialised).not.toContain('boot-secret-9');
    expect(Object.keys(page.records[0] ?? {}).sort()).toEqual([
      'ciJobs', 'finishedAt', 'id', 'ignoredCancels', 'kind', 'outcome', 'processes', 'programs',
      'projectSlug', 'silentSec', 'startedAt', 'subjectId', 'subjectName', 'url',
    ]);
    // The restart carries its ignored cancels and no silent time.
    const restart = page.records.find((record) => record.kind === 'restart_runner');
    expect(restart).toMatchObject({ silentSec: null, ignoredCancels: 2, projectSlug: null, url: null, ciJobs: null });
  });

  it('AC-4: GET /fleet/operator/actions with a projectId answers only the actions of that project', async () => {
    const mine = await createStop({ projectId: world.projectId, startedAt: minute(0) });
    const other = await createStop({ projectId: world.opsProjectId, startedAt: minute(1) });
    const noProject = await createRestart({ startedAt: minute(2), finishedAt: minute(3) });

    const page = await actionsPage(`?projectId=${world.projectId}`);

    expect(page.records.map((record) => record.id)).toEqual([mine.id]);
    expect(page.total).toBe(1);
    expect(page.records.find((record) => record.id === other.id)).toBeUndefined();
    expect(page.records.find((record) => record.id === noProject.id)).toBeUndefined();
  });

  it('AC-5: GET /fleet/operator/actions answers 403 to a user without fleet.operator.read', async () => {
    await request(server).get(ACTIONS).set(bearer(world.tokens.outsider)).expect(403);
  });

  it('AC-6: PATCH /fleet/operator/actions/stop_job with enabled false answers the action switched off, and the next GET /fleet/operator shows it off', async () => {
    const response = await patchAction('stop_job', { enabled: false }).expect(200);

    expect(data<ActionSwitchView>(response)).toEqual({ id: 'stop_job', enabled: false });
    expect((await overview()).actions).toEqual([
      { id: 'stop_job', enabled: false },
      { id: 'restart_runner', enabled: true },
      { id: 'rerun_ci', enabled: true },
      { id: 'stop_leftovers', enabled: true },
    ]);
  });

  it('AC-7: the write records one audit entry fleet.operator.action.update with the summary off; the same write again records none', async () => {
    await patchAction('stop_job', { enabled: false }).expect(200);

    const entries = await db.auditEntry.findMany({ where: { key: AUDIT_KEY } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      key: AUDIT_KEY,
      resourceType: 'operator-action',
      resourceId: 'stop_job',
      summary: 'off',
      actorType: 'USER',
      actorId: world.ids.root,
    });

    await patchAction('stop_job', { enabled: false }).expect(200);

    expect(await db.auditEntry.count({ where: { key: AUDIT_KEY } })).toBe(1);
  });

  it('AC-8: PATCH /fleet/operator/actions/unknown answers 404 while a real action still answers', async () => {
    await patchAction('unknown', { enabled: false }).expect(404);
    expect(await db.operatorActionSwitch.count()).toBe(0);
    expect(await db.auditEntry.count({ where: { key: AUDIT_KEY } })).toBe(0);

    // The route exists and answers an action: the 404 belongs to the unknown id, not to the path.
    await patchAction('stop_job', { enabled: false }).expect(200);
  });

  it('AC-9: PATCH /fleet/operator/actions/stop_job answers 403 to a user without fleet.operator.action.update', async () => {
    await patchAction('stop_job', { enabled: false }, world.tokens.outsider).expect(403);
    expect(await db.operatorActionSwitch.count()).toBe(0);
  });

  it('AC-10: with an approval policy on fleet.operator.action.update, the PATCH answers 202 and the switch keeps its value', async () => {
    await grantKeys(db, { type: 'AGENT', id: agent.id }, [AUDIT_KEY], null);
    await app.get(PermissionCache).invalidate();
    await humanAgentPolicy();

    const held = await patchAction('stop_job', { enabled: false }, agent.apiKey).expect(202);

    expect(data(held)).toMatchObject({ permissionKey: AUDIT_KEY, projectId: null });
    expect((await overview()).actions).toEqual([
      { id: 'stop_job', enabled: true },
      { id: 'restart_runner', enabled: true },
      { id: 'rerun_ci', enabled: true },
      { id: 'stop_leftovers', enabled: true },
    ]);
    expect(await db.operatorActionSwitch.count()).toBe(0);
  });

  it('AC-11: with stop_job switched off, a pending stop of a job that is CANCELLED is still settled as stopped by the next OperatorTicker.run', async () => {
    const at = now();
    const { jobId, runnerId } = await silentJob(at, 1811);
    await ticker.run(at);
    const pending = await db.operatorAction.findFirstOrThrow({ where: { subjectId: jobId } });

    await patchAction('stop_job', { enabled: false }).expect(200);

    const later = new Date(at.getTime() + 60_000);
    await db.runner.update({ where: { id: runnerId }, data: { lastSeenAt: later } });
    await db.fleetJob.update({ where: { id: jobId }, data: { state: 'CANCELLED', finishedAt: later } });
    await ticker.run(later);

    expect(await db.operatorAction.findUniqueOrThrow({ where: { id: pending.id } }))
      .toMatchObject({ outcome: 'stopped', finishedAt: later });
  });
});
