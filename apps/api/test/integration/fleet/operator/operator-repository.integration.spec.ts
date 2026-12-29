/**
 * US-002: OperatorCheck and OperatorFinding rows against PostgreSQL.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/operator/operator-repository.integration.spec.ts
 */
import type { AttentionItem } from '../../../../src/fleet/dashboard/dashboard.types';
import { PrismaOperatorRepository } from '../../../../src/fleet/operator/prisma-operator.repository';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';
import { createTestPrismaClient } from '../../../helpers/test-prisma';
import { backendPid, waitForBlockedWrite } from '../../../helpers/wait-for-blocked-write';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const item = (key: string, over: Partial<AttentionItem> = {}): AttentionItem => ({
  key,
  kind: 'runner_unhealthy',
  severity: 'warning',
  subjectType: 'runner',
  subjectId: key.slice(key.indexOf(':') + 1),
  subjectName: 'runner-1',
  projectSlug: null,
  since: '2027-03-01T08:00:00.000Z',
  ...over,
});

describeIntegration('PrismaOperatorRepository (PG)', () => {
  const prisma = createTestPrismaClient();
  const repo = new PrismaOperatorRepository({ client: prisma } as never);
  const now = new Date('2027-03-01T09:00:00.000Z');

  beforeAll(async () => {
    await resetDb();
  });
  beforeEach(async () => {
    await prisma.operatorFinding.deleteMany();
    await prisma.operatorCheck.deleteMany();
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('AC-5: opens a finding for a new key, stamped now and carrying the item as evidence', async () => {
    const seen = item('runner_unhealthy:r1');

    await repo.saveSeen('runner_unhealthy', [seen], now);

    const row = await prisma.operatorFinding.findFirstOrThrow({ where: { key: seen.key } });
    expect(row).toMatchObject({
      checkId: 'runner_unhealthy',
      key: 'runner_unhealthy:r1',
      severity: 'warning',
      projectId: null,
      closedAt: null,
      closeReason: null,
    });
    expect(row.openedAt).toEqual(now);
    expect(row.lastSeenAt).toEqual(now);
    expect(row.evidence).toEqual(seen);
  });

  it('AC-6: a second saveSeen for the same key keeps the id and openedAt and replaces severity, evidence and lastSeenAt', async () => {
    const first = item('runner_unhealthy:r1');
    await repo.saveSeen('runner_unhealthy', [first], now);
    const opened = await prisma.operatorFinding.findFirstOrThrow({ where: { key: first.key } });

    const later = new Date('2027-03-01T09:01:00.000Z');
    const worse = item('runner_unhealthy:r1', { severity: 'error', subjectName: 'renamed-runner', conditions: [{ type: 'offline', jobsHeld: 2 }] });
    await repo.saveSeen('runner_unhealthy', [worse], later);

    const rows = await prisma.operatorFinding.findMany({ where: { key: first.key } });
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(opened.id);
    expect(rows[0].openedAt).toEqual(now);
    expect(rows[0].lastSeenAt).toEqual(later);
    expect(rows[0].severity).toBe('error');
    expect(rows[0].evidence).toEqual(worse);
  });

  it('AC-7: a key whose finding is closed opens a second finding with a new id', async () => {
    const seen = item('runner_unhealthy:r1');
    await repo.saveSeen('runner_unhealthy', [seen], now);
    const first = await prisma.operatorFinding.findFirstOrThrow({ where: { key: seen.key } });
    expect(await repo.close([first.id], now, 'cleared')).toBe(1);

    const again = new Date('2027-03-01T09:05:00.000Z');
    await repo.saveSeen('runner_unhealthy', [seen], again);

    const rows = await prisma.operatorFinding.findMany({ where: { key: seen.key }, orderBy: { openedAt: 'asc' } });
    expect(rows).toHaveLength(2);
    const second = rows.find((r) => r.id !== first.id);
    expect(second).toBeDefined();
    expect(second?.closedAt).toBeNull();
    expect(second?.openedAt).toEqual(again);
    expect(rows.find((r) => r.id === first.id)?.closedAt).toEqual(now);
  });

  it('AC-8: stores the project of the item slug as projectId, and null for an item without a slug', async () => {
    const project = await prisma.project.create({ data: { name: 'operator-proj', slug: 'operator-proj', key: 'OPJ' } });
    const withSlug = item('job_silent:j1', { kind: 'job_silent', subjectType: 'job', subjectId: 'j1', subjectName: 'job-1', projectSlug: project.slug });
    const withoutSlug = item('runner_unhealthy:r1');

    await repo.saveSeen('job_silent', [withSlug], now);
    await repo.saveSeen('runner_unhealthy', [withoutSlug], now);

    const stored = await prisma.operatorFinding.findFirstOrThrow({ where: { key: withSlug.key } });
    const plain = await prisma.operatorFinding.findFirstOrThrow({ where: { key: withoutSlug.key } });
    expect(stored.projectId).toBe(project.id);
    expect(plain.projectId).toBeNull();
  });

  it('AC-9: close stamps the open finding, leaves an already closed one as it was, and answers 1', async () => {
    const closedAt = new Date('2027-03-01T08:30:00.000Z');
    const open = await prisma.operatorFinding.create({
      data: { checkId: 'runner_unhealthy', key: 'runner_unhealthy:open', severity: 'warning', evidence: {}, openedAt: closedAt, lastSeenAt: closedAt },
    });
    const alreadyClosed = await prisma.operatorFinding.create({
      data: {
        checkId: 'runner_unhealthy', key: 'runner_unhealthy:closed', severity: 'warning', evidence: {},
        openedAt: closedAt, lastSeenAt: closedAt, closedAt, closeReason: 'check_off',
      },
    });

    const later = new Date('2027-03-01T09:10:00.000Z');
    const closed = await repo.close([open.id, alreadyClosed.id], later, 'cleared');

    expect(closed).toBe(1);
    const stamped = await prisma.operatorFinding.findUniqueOrThrow({ where: { id: open.id } });
    expect(stamped.closedAt).toEqual(later);
    expect(stamped.closeReason).toBe('cleared');
    const untouched = await prisma.operatorFinding.findUniqueOrThrow({ where: { id: alreadyClosed.id } });
    expect(untouched.closedAt).toEqual(closedAt);
    expect(untouched.closeReason).toBe('check_off');
  });

  it('AC-10: the database refuses a second open finding with the same key', async () => {
    const row = { checkId: 'runner_unhealthy', key: 'runner_unhealthy:r1', severity: 'warning', evidence: {}, openedAt: now, lastSeenAt: now };
    await prisma.operatorFinding.create({ data: row });

    await expect(prisma.operatorFinding.create({ data: row })).rejects.toMatchObject({ code: 'P2002' });
  });

  it('AC-11: lockCheck answers a check without a row as enabled and never run, and writes the row', async () => {
    const locked = await repo.lockCheck('job_silent');

    expect(locked).toEqual({ id: 'job_silent', enabled: true, lastRunAt: null, lastOutcome: null });
    const row = await prisma.operatorCheck.findUniqueOrThrow({ where: { id: 'job_silent' } });
    expect(row).toMatchObject({ id: 'job_silent', enabled: true, lastRunAt: null, lastOutcome: null });
  });

  it('AC-12: lockCheck in a second transaction waits until the transaction holding the check ends', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let holdingPid: number | undefined;
    let locked: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { locked = resolve; });

    const holding = prisma.$transaction(async (tx) => {
      const txRepo = new PrismaOperatorRepository({ client: tx } as never);
      const record = await txRepo.lockCheck('runner_unhealthy');
      holdingPid = await backendPid(tx);
      locked();
      await gate;
      return record;
    });
    await held;

    try {
      const waiting = prisma.$transaction(async (tx) => {
        const txRepo = new PrismaOperatorRepository({ client: tx } as never);
        return txRepo.lockCheck('runner_unhealthy');
      });
      await waitForBlockedWrite(prisma, holdingPid as number, waiting, 'the second lockCheck');
      release();
      await expect(waiting).resolves.toEqual({ id: 'runner_unhealthy', enabled: true, lastRunAt: null, lastOutcome: null });
      await expect(holding).resolves.toEqual({ id: 'runner_unhealthy', enabled: true, lastRunAt: null, lastOutcome: null });
    } finally {
      release();
    }
  });

  it('switches a check and lists the checks that have a row', async () => {
    await repo.setEnabled('job_silent', false);
    await repo.saveRun('ci_sync_failed', now, 'ok');

    expect(await repo.listChecks()).toEqual([
      { id: 'ci_sync_failed', enabled: true, lastRunAt: now, lastOutcome: 'ok' },
      { id: 'job_silent', enabled: false, lastRunAt: null, lastOutcome: null },
    ]);

    await repo.setEnabled('job_silent', true);
    const rows = await prisma.operatorCheck.findMany({ orderBy: { id: 'asc' } });
    expect(rows.find((r) => r.id === 'job_silent')).toMatchObject({ enabled: true });
  });

  it('AC-13: saveRun keeps the last run of a check with no row, enabled', async () => {
    const ranAt = new Date('2027-03-01T09:02:00.000Z');

    await repo.saveRun('ci_sync_failed', ranAt, 'partial');

    const row = await prisma.operatorCheck.findUniqueOrThrow({ where: { id: 'ci_sync_failed' } });
    expect(row).toMatchObject({ id: 'ci_sync_failed', enabled: true, lastRunAt: ranAt, lastOutcome: 'partial' });
  });
});
