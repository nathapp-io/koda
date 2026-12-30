/**
 * US-004: a heartbeat the operator checks — a late one becomes a finding of the check `heartbeat_late`
 * that the operator's findings page answers, a good ping clears it, and a failed heartbeat that goes
 * late keeps its one finding.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/heartbeats/heartbeat-check.integration.spec.ts
 */
import request from 'supertest';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../../src/generated/prisma/client';
import { OperatorTicker } from '../../../../src/fleet/operator/operator.ticker';
import { fixtureDb } from '../../../helpers/action-context';
import { bootHttpApp, data } from '../../../helpers/http-app';
import { seedFleetHttpWorld, type FleetHttpWorld } from '../../../helpers/fleet-fixtures';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

// The nax sandbox withholds host Postgres/Docker.
const describeIntegration = canRunDbTests() ? describe : describe.skip;

const FINDINGS = '/api/fleet/operator/findings';

interface FindingView {
  id: string;
  checkId: string;
  closedAt: string | null;
  closeReason: string | null;
  item: { key: string; kind: string; subjectId: string; subjectName: string; heartbeat?: string; lastPingAt?: string | null; since: string | null };
}

interface PageView<T> {
  total: number;
  records: T[];
}

vi.setConfig({ testTimeout: 60_000 });

describeIntegration('heartbeat check (PG)', () => {
  let app: NathApplication;
  let server: ReturnType<NathApplication['getHttpServer']>;
  let db: PrismaClient;
  let world: FleetHttpWorld;
  let ticker: OperatorTicker;
  /** The start of the process: the operator's boot grace is measured from it. */
  let started: Date;

  /** `minutes` after the start of the process. */
  const at = (minutes: number): Date => new Date(started.getTime() + minutes * 60_000);

  /** A heartbeat row, never pinged, expected a day before the process started. */
  const storeHeartbeat = async (over: Partial<{ expectedFrom: Date; lastPingAt: Date | null; lastPingOk: boolean | null }> = {}) =>
    db.heartbeat.create({
      data: {
        name: 'nightly-backup',
        tokenHash: `hash-${Math.random().toString(36).slice(2)}`,
        intervalSec: 3600,
        graceSec: 300,
        expectedFrom: over.expectedFrom ?? new Date(started.getTime() - 24 * 60 * 60_000),
        lastPingAt: over.lastPingAt ?? null,
        lastPingOk: over.lastPingOk ?? null,
      },
      select: { id: true },
    });

  const openFindings = async (): Promise<PageView<FindingView>> =>
    data<PageView<FindingView>>(await request(server).get(FINDINGS).set({ Authorization: `Bearer ${world.tokens.root}` }).expect(200));

  beforeAll(async () => {
    started = new Date();
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    server = app.getHttpServer();
    db = fixtureDb(app);
    world = await seedFleetHttpWorld(server, db);
    ticker = app.get(OperatorTicker);
  });
  afterAll(async () => {
    await app?.close();
  });
  beforeEach(async () => {
    await db.operatorFinding.deleteMany();
    await db.operatorCheck.deleteMany();
    await db.heartbeat.deleteMany();
    await db.runner.deleteMany();
    await db.auditEntry.deleteMany();
  });

  it('AC-7: a run with a stored late heartbeat opens a finding the findings page answers', async () => {
    const heartbeat = await storeHeartbeat();
    const key = `heartbeat_late:${heartbeat.id}`;

    await expect(ticker.run(at(10))).resolves.toMatchObject({ opened: 1, closed: 0 });

    const stored = await db.operatorFinding.findFirstOrThrow({ where: { key } });
    expect(stored).toMatchObject({ checkId: 'heartbeat_late', key, closedAt: null, closeReason: null });
    const page = await openFindings();
    const finding = page.records.find((row) => row.item.key === key);
    expect(finding).toMatchObject({ checkId: 'heartbeat_late', closedAt: null, closeReason: null });
    expect(finding?.item).toMatchObject({
      key,
      kind: 'heartbeat_late',
      subjectId: heartbeat.id,
      subjectName: 'nightly-backup',
      heartbeat: 'late',
      lastPingAt: null,
    });
  });

  it('AC-8: after a good ping the next run closes that finding as cleared', async () => {
    const heartbeat = await storeHeartbeat();
    const key = `heartbeat_late:${heartbeat.id}`;
    await expect(ticker.run(at(10))).resolves.toMatchObject({ opened: 1, closed: 0 });
    const opened = await db.operatorFinding.findFirstOrThrow({ where: { key } });

    const next = at(11);
    await db.heartbeat.update({
      where: { id: heartbeat.id },
      data: { lastPingAt: new Date(next.getTime() - 10_000), lastPingOk: true },
    });
    await expect(ticker.run(next)).resolves.toMatchObject({ opened: 0, closed: 1 });

    expect((await openFindings()).records.map((row) => row.item.key)).not.toContain(key);
    const closed = await db.operatorFinding.findUniqueOrThrow({ where: { id: opened.id } });
    expect(closed.closedAt).toEqual(next);
    expect(closed.closeReason).toBe('cleared');
  });

  it('AC-9: a failed heartbeat that becomes late keeps its one open finding', async () => {
    // Two minutes after the start it is not due yet (expectedFrom plus 65 minutes), so it is failed.
    const heartbeat = await storeHeartbeat({ expectedFrom: started, lastPingAt: started, lastPingOk: false });
    const key = `heartbeat_late:${heartbeat.id}`;
    await expect(ticker.run(at(2))).resolves.toMatchObject({ opened: 1, closed: 0 });
    const opened = await db.operatorFinding.findFirstOrThrow({ where: { key } });
    expect((opened.evidence as { heartbeat?: string }).heartbeat).toBe('failed');

    // Well past the due time the same heartbeat is late.
    await expect(ticker.run(at(120))).resolves.toEqual({ opened: 0, closed: 0 });

    const rows = await db.operatorFinding.findMany({ where: { key } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: opened.id, closedAt: null, closeReason: null });
    expect((rows[0].evidence as { heartbeat?: string }).heartbeat).toBe('late');
  });
});
