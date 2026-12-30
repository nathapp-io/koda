/**
 * US-005: switching a check through the API, and the run that follows the switch, against
 * PostgreSQL.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/operator/operator-switch.integration.spec.ts
 */
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import { Prisma, type PrismaClient } from '../../../../src/generated/prisma/client';
import { grantKeys } from '../../../../src/approvals/test-helpers/approval-fixtures';
import type { AttentionItem, AttentionKind, Severity } from '../../../../src/fleet/dashboard/dashboard.types';
import { OperatorTicker } from '../../../../src/fleet/operator/operator.ticker';
import { PermissionCache } from '../../../../src/permissions/permission-cache';
import { grantRole } from '../../../../src/permissions/test-helpers/permission-fixtures';
import { fixtureDb } from '../../../helpers/action-context';
import { insertRunner, seedFleetHttpAgent, seedFleetHttpWorld, type FleetHttpWorld } from '../../../helpers/fleet-fixtures';
import { bootHttpApp, data, loginToken, TEST_PASSWORD_HASH } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

vi.setConfig({ testTimeout: 60_000 });

const OVERVIEW = '/api/fleet/operator';
const CHECKS = '/api/fleet/operator/checks';
/** The audit key of the switch. */
const AUDIT_KEY = 'fleet.operator.check.update';

interface CheckView {
  id: string;
  enabled: boolean;
  lastRunAt: string | null;
  lastOutcome: string | null;
  openFindings: number;
}

interface OverviewView {
  checks: CheckView[];
  projects: Array<{ id: string; slug: string }>;
}

/** A time well before the run, so every fixture stamp is explicit. */
const BASE = new Date('2027-03-01T08:00:00.000Z').getTime();
const minute = (n: number): Date => new Date(BASE + n * 60_000);

describeIntegration('fleet operator switch (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let ticker: OperatorTicker;
  /** The start of the process: the run's boot grace is measured from it. */
  let started: Date;
  /** An agent that holds `fleet.operator.check.update` globally. */
  let agent: { id: string; slug: string; apiKey: string };
  /** A project admin of `web`: the role is bound in the project only. */
  let projectAdminToken: string;
  let seq = 0;

  /** Ten minutes after the start, well past the boot grace of `runnerOfflineSec` (90 s). */
  const now = (): Date => new Date(started.getTime() + 10 * 60_000);
  const bearer = (token: string): { Authorization: string } => ({ Authorization: `Bearer ${token}` });
  const asRoot = (): { Authorization: string } => bearer(world.tokens.root);
  const overview = async (): Promise<OverviewView> =>
    data<OverviewView>(await request(server).get(OVERVIEW).set(asRoot()).expect(200));
  const patchCheck = (id: string, body: object, token = world.tokens.root) =>
    request(server).patch(`${CHECKS}/${id}`).set(bearer(token)).send(body);

  const evidenceOf = (
    key: string, checkId: AttentionKind, severity: Severity, projectSlug: string | null,
  ): AttentionItem => ({
    key,
    kind: checkId,
    severity,
    subjectType: 'job',
    subjectId: key.slice(key.indexOf(':') + 1),
    subjectName: 'subject',
    projectSlug,
    since: '2027-03-01T07:00:00.000Z',
  });

  interface SeedFinding {
    checkId?: AttentionKind;
    severity?: Severity;
    openedAt: Date;
  }

  /** One open finding of a check, as the store would hold it after a run. */
  const createFinding = async (over: SeedFinding): Promise<{ id: string; key: string }> => {
    const checkId = over.checkId ?? 'job_silent';
    const severity = over.severity ?? 'warning';
    const key = `${checkId}:subject-${++seq}`;
    return db.operatorFinding.create({
      data: {
        checkId, key, severity,
        evidence: evidenceOf(key, checkId, severity, null) as unknown as Prisma.InputJsonValue,
        openedAt: over.openedAt,
        lastSeenAt: over.openedAt,
      },
      select: { id: true, key: true },
    });
  };

  /**
   * A RUNNING job with no heartbeat for ten minutes, on a runner seen ten seconds before the run's
   * `now`: evidence enough for a `job_silent` item when the check is on.
   */
  const silentJob = async (): Promise<{ jobId: string }> => {
    const at = now();
    const runner = await insertRunner(db, {
      name: `op-switch-${++seq}`,
      lastSeenAt: new Date(at.getTime() - 10_000),
    });
    const job = await db.fleetJob.create({
      data: {
        projectId: world.projectId, repoId: world.repoId, ref: 'trunk', command: 'RUN',
        profiles: ['fast'], maxCostUsd: new Prisma.Decimal(2), selectorLabels: [],
        requestedById: world.ids.root, feature: `quiet-${++seq}`,
        state: 'RUNNING', runnerId: runner.id, runnerBootId: 'boot-1', leaseEpoch: 1,
        queuedAt: new Date(at.getTime() - 12 * 60_000),
        assignedAt: new Date(at.getTime() - 11 * 60_000),
        startedAt: new Date(at.getTime() - 10 * 60_000),
        lastHeartbeatAt: new Date(at.getTime() - 10 * 60_000),
      },
      select: { id: true },
    });
    return { jobId: job.id };
  };

  /** The policy that makes an agent's switch wait for a person. */
  const humanAgentPolicy = (): Promise<unknown> => db.approvalPolicy.create({
    data: {
      selector: `*|${AUDIT_KEY}|type:AGENT`, projectId: null, permissionPattern: AUDIT_KEY,
      principalType: 'AGENT', mode: 'human', updatedByType: 'SYSTEM', updatedById: 'test',
    },
  });

  beforeAll(async () => {
    started = new Date();
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server, db);
    ticker = app.get(OperatorTicker);

    const projectAdmin = await db.user.create({
      data: { email: 'operator-project-admin@koda.test', name: 'Project Admin', passwordHash: TEST_PASSWORD_HASH },
    });
    await grantRole(db, { type: 'USER', id: projectAdmin.id }, 'project-admin', world.projectId);
    projectAdminToken = await loginToken(server, 'operator-project-admin@koda.test');

    agent = await seedFleetHttpAgent(server, world.tokens.root);
    await grantKeys(db, { type: 'AGENT', id: agent.id }, [AUDIT_KEY], null);
    await app.get(PermissionCache).invalidate();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await db.operatorFinding.deleteMany();
    await db.operatorCheck.deleteMany();
    await db.auditEntry.deleteMany();
    await db.approvalDecision.deleteMany();
    await db.approvalRequest.deleteMany();
    await db.approvalPolicy.deleteMany();
    await db.fleetJob.deleteMany();
  });

  it('AC-1: PATCH job_silent with enabled false answers the check off with no open finding', async () => {
    await createFinding({ checkId: 'job_silent', openedAt: minute(0) });

    const response = await patchCheck('job_silent', { enabled: false }).expect(200);
    const body = data<CheckView>(response);

    expect(body).toMatchObject({ id: 'job_silent', enabled: false, openFindings: 0 });
    expect(body.lastRunAt).toBeNull();
    expect(body.lastOutcome).toBeNull();
  });

  it('AC-2: that request closes the open findings of the check with the reason check_off', async () => {
    const finding = await createFinding({ checkId: 'job_silent', openedAt: minute(0) });

    await patchCheck('job_silent', { enabled: false }).expect(200);

    const closed = await db.operatorFinding.findUniqueOrThrow({ where: { id: finding.id } });
    expect(closed.closeReason).toBe('check_off');
    expect(closed.closedAt).not.toBeNull();
  });

  it('AC-3: that request leaves the open findings of another check open', async () => {
    const silent = await createFinding({ checkId: 'job_silent', openedAt: minute(0) });
    const unhealthy = await createFinding({ checkId: 'runner_unhealthy', openedAt: minute(0) });

    await patchCheck('job_silent', { enabled: false }).expect(200);

    const other = await db.operatorFinding.findUniqueOrThrow({ where: { id: unhealthy.id } });
    const own = await db.operatorFinding.findUniqueOrThrow({ where: { id: silent.id } });
    expect(other.closedAt).toBeNull();
    expect(other.closeReason).toBeNull();
    expect(own.closedAt).not.toBeNull();
  });

  it('AC-4: that request leaves one audit entry naming the check and the count it closed', async () => {
    await createFinding({ checkId: 'job_silent', openedAt: minute(0) });

    await patchCheck('job_silent', { enabled: false }).expect(200);

    const entries = await db.auditEntry.findMany({ where: { key: AUDIT_KEY } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      key: AUDIT_KEY,
      resourceType: 'operator-check',
      resourceId: 'job_silent',
      summary: 'off, closed 1',
      actorType: 'USER',
      actorId: world.ids.root,
    });
  });

  it('AC-5: repeating that request leaves no second audit entry', async () => {
    await createFinding({ checkId: 'job_silent', openedAt: minute(0) });
    await patchCheck('job_silent', { enabled: false }).expect(200);

    const again = await patchCheck('job_silent', { enabled: false }).expect(200);

    expect(data<CheckView>(again)).toMatchObject({ id: 'job_silent', enabled: false, openFindings: 0 });
    expect(await db.auditEntry.count({ where: { key: AUDIT_KEY } })).toBe(1);
  });

  it('AC-6: a run after the switch opens no finding of the check it switched off', async () => {
    const { jobId } = await silentJob();
    await patchCheck('job_silent', { enabled: false }).expect(200);

    await ticker.run(now());

    expect(await db.operatorFinding.count({ where: { checkId: 'job_silent' } })).toBe(0);
    expect(await db.operatorFinding.count({ where: { key: `job_silent:${jobId}` } })).toBe(0);
  });

  it('AC-7: a run after switching the check back on opens its finding', async () => {
    const { jobId } = await silentJob();
    await patchCheck('job_silent', { enabled: false }).expect(200);
    await patchCheck('job_silent', { enabled: true }).expect(200);

    await ticker.run(now());

    const finding = await db.operatorFinding.findFirst({ where: { key: `job_silent:${jobId}` } });
    expect(finding).toMatchObject({ checkId: 'job_silent', closedAt: null, closeReason: null });
  });

  it('AC-8: an id that is no check is refused with 404 while a real check still answers', async () => {
    await patchCheck('no_such_check', { enabled: false }).expect(404);
    // The route exists and answers a check: the 404 belongs to the unknown id, not to the path.
    await patchCheck('job_silent', { enabled: false }).expect(200);
    expect(await db.operatorCheck.count({ where: { id: 'no_such_check' } })).toBe(0);
  });

  it('AC-9: a body without enabled is refused with 400', async () => {
    await patchCheck('job_silent', {}).expect(400);
    expect(await db.operatorCheck.count()).toBe(0);
  });

  it('AC-10: a project admin without a global role is refused with 403', async () => {
    await patchCheck('job_silent', { enabled: false }, projectAdminToken).expect(403);
    expect(await db.operatorCheck.count()).toBe(0);
  });

  it('AC-11: an agent whose write waits for a person answers 202 and the check stays on', async () => {
    await humanAgentPolicy();

    const held = await patchCheck('job_silent', { enabled: false }, agent.apiKey).expect(202);

    expect(data(held)).toMatchObject({ permissionKey: AUDIT_KEY, projectId: null });
    const body = await overview();
    expect(body.checks.find((check) => check.id === 'job_silent')).toMatchObject({ enabled: true });
    expect(await db.operatorCheck.count()).toBe(0);
  });

  it('the switch of a request a person approved runs when the request is decided', async () => {
    const finding = await createFinding({ checkId: 'job_silent', openedAt: minute(0) });
    await humanAgentPolicy();
    const held = data<{ id: string }>(await patchCheck('job_silent', { enabled: false }, agent.apiKey).expect(202));

    await request(server).post(`/api/approvals/${held.id}/decisions`).set(asRoot())
      .send({ decision: 'approve' }).expect(200);

    expect(await db.operatorCheck.findUnique({ where: { id: 'job_silent' } })).toMatchObject({ enabled: false });
    const closed = await db.operatorFinding.findUniqueOrThrow({ where: { id: finding.id } });
    expect(closed).toMatchObject({ closeReason: 'check_off' });
  });

  it('AC-12: switching on a check without a row answers it on and records nothing', async () => {
    expect(await db.operatorCheck.count()).toBe(0);

    const response = await patchCheck('job_silent', { enabled: true }).expect(200);

    expect(data<CheckView>(response)).toMatchObject({ id: 'job_silent', enabled: true, openFindings: 0 });
    expect(await db.auditEntry.count({ where: { key: AUDIT_KEY } })).toBe(0);
  });
});
