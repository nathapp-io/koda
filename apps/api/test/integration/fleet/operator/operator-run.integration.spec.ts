/**
 * US-003: one run of the operator's checks in the started application — a finding opened for a
 * runner that has been silent since the start, closed once it syncs, one audit entry per change and
 * none for a run that only refreshed what was already open.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/operator/operator-run.integration.spec.ts
 */
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../../src/generated/prisma/client';
import { OperatorTicker } from '../../../../src/fleet/operator/operator.ticker';
import { expectGuardActive, fixtureDb } from '../../../helpers/action-context';
import { bootHttpApp } from '../../../helpers/http-app';
import { insertRunner } from '../../../helpers/fleet-fixtures';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

vi.setConfig({ testTimeout: 60_000 });

describeIntegration('operator run (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let ticker: OperatorTicker;
  /** The start of the process: the boot grace is measured from it. */
  let started: Date;
  /** Ten minutes after the start, well past the boot grace of `runnerOfflineSec` (90 s under test). */
  const now = (): Date => new Date(started.getTime() + 10 * 60_000);

  beforeAll(async () => {
    started = new Date();
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    ticker = app.get(OperatorTicker);
  });
  afterAll(async () => {
    await app.close();
  });
  afterEach(() => vi.restoreAllMocks());
  beforeEach(async () => {
    await db.operatorFinding.deleteMany();
    await db.operatorCheck.deleteMany();
    await db.runner.deleteMany();
    await db.auditEntry.deleteMany();
  });

  it('writes need an action context', async () => {
    await expect(expectGuardActive(app)).resolves.toBeUndefined();
  });

  it('AC-1: a run ten minutes after the start opens a finding for a runner silent since the start', async () => {
    const runner = await insertRunner(db, { name: 'op-silent', lastSeenAt: started });

    await expect(ticker.run(now())).resolves.toMatchObject({ opened: 1, closed: 0 });

    const finding = await db.operatorFinding.findFirstOrThrow({
      where: { key: `runner_unhealthy:${runner.id}` },
    });
    expect(finding).toMatchObject({
      checkId: 'runner_unhealthy',
      key: `runner_unhealthy:${runner.id}`,
      closedAt: null,
      closeReason: null,
    });
    expect(finding.lastSeenAt).toEqual(now());
  });

  it('AC-2: a run a minute later, with the runner seen ten seconds before it, closes the finding as cleared', async () => {
    const runner = await insertRunner(db, { name: 'op-recovers', lastSeenAt: started });
    await expect(ticker.run(now())).resolves.toMatchObject({ opened: 1, closed: 0 });
    const finding = await db.operatorFinding.findFirstOrThrow({
      where: { key: `runner_unhealthy:${runner.id}` },
    });

    const next = new Date(now().getTime() + 60_000);
    await db.runner.update({ where: { id: runner.id }, data: { lastSeenAt: new Date(next.getTime() - 10_000) } });
    await expect(ticker.run(next)).resolves.toMatchObject({ opened: 0, closed: 1 });

    const closed = await db.operatorFinding.findUniqueOrThrow({ where: { id: finding.id } });
    expect(closed.closedAt).toEqual(next);
    expect(closed.closeReason).toBe('cleared');
  });

  it('AC-3: a run that opened one finding leaves one audit entry naming the check and the counts', async () => {
    await insertRunner(db, { name: 'op-audited', lastSeenAt: started });

    await expect(ticker.run(now())).resolves.toMatchObject({ opened: 1 });

    const entries = await db.auditEntry.findMany({ where: { key: 'system.operator.check' } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      key: 'system.operator.check',
      resourceType: 'operator-check',
      resourceId: 'runner_unhealthy',
      summary: 'opened 1, closed 0',
      actorType: 'SYSTEM',
      actorId: 'operator',
    });
  });

  it('AC-4: a run that only refreshes open findings records no audit entry and passes the coverage check', async () => {
    const runner = await insertRunner(db, { name: 'op-refresh', lastSeenAt: started });
    await expect(ticker.run(now())).resolves.toMatchObject({ opened: 1, closed: 0 });
    const before = await db.auditEntry.count({ where: { key: 'system.operator.check' } });
    const finding = await db.operatorFinding.findFirstOrThrow({
      where: { key: `runner_unhealthy:${runner.id}` },
    });

    const next = new Date(now().getTime() + 60_000);
    await expect(ticker.run(next)).resolves.toEqual({ opened: 0, closed: 0 });

    expect(await db.auditEntry.count({ where: { key: 'system.operator.check' } })).toBe(before);
    const refreshed = await db.operatorFinding.findUniqueOrThrow({ where: { id: finding.id } });
    expect(refreshed.lastSeenAt).toEqual(next);
    expect(refreshed.closedAt).toBeNull();
    // The run of the check is bookkeeping, not a change to a finding.
    const check = await db.operatorCheck.findUniqueOrThrow({ where: { id: 'runner_unhealthy' } });
    expect(check).toMatchObject({ lastRunAt: next, lastOutcome: 'ok' });
  });
});
