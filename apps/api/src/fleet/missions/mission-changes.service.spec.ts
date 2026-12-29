import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import type { MissionChange, MissionRecord, NewMissionChange } from './domain/mission.domain';
import type { MissionLimits } from './mission-limits';
import { MissionChangesService } from './mission-changes.service';

const LIMITS: MissionLimits = { costCapUsd: '10.0000', maxPhases: 50, model: 'provider/model', reviewModel: 'provider/reviewer' };
const RAISED: MissionLimits = { ...LIMITS, costCapUsd: '20.0000' };
const AT = new Date('2026-10-01T10:00:00.000Z');
const ACTOR = { type: 'USER' as const, id: 'u1' };

const MISSION: MissionRecord = {
  id: 'm1', projectId: 'p1', repoId: 'r1', name: 'demo', branch: 'mission/demo', planPath: 'docs/plan.md',
  planThreadId: null, planThreadVersion: null, planSha256: null, planBaseSha: null, branchReadyAt: null,
  model: LIMITS.model, reviewModel: LIMITS.reviewModel, mergeAllowed: false, costCapUsd: LIMITS.costCapUsd,
  maxPhases: LIMITS.maxPhases, phaseTimeoutSec: 3600, protectedPaths: [], state: 'RUNNING', stopReason: null,
  stopDetail: null, spentUsd: '1.0000', createdByType: 'USER', createdById: 'u1', approvalRequestId: null,
};

/** The change that waited before this test began: the mission's limits at the time it was asked for. */
function waitingChange(): MissionChange {
  return {
    id: 'c1', missionId: 'm1', before: LIMITS, after: RAISED, askedByType: 'USER', askedById: 'u1',
    approvalRequestId: 'ask-1', approvedById: null, outcome: null, createdAt: new Date(AT.getTime() - 60_000), settledAt: null,
  };
}

/** An in-memory repository, so the service's own order of reads and writes is what the test judges. */
function fakeMissions(waiting: MissionChange | null) {
  let mission = { ...MISSION };
  const stored: MissionChange[] = waiting ? [waiting] : [];
  let created = 1;
  const patch = (id: string, fields: Partial<MissionChange>) => {
    const row = stored.find((candidate) => candidate.id === id);
    if (row) Object.assign(row, fields);
  };
  return {
    stored,
    mission: () => mission,
    lockById: vi.fn(async () => mission),
    findById: vi.fn(async () => mission),
    sumCost: vi.fn(async () => '1.0000'),
    phases: vi.fn(async () => []),
    overviews: vi.fn(async () => new Map([['m1', { createdAt: new Date(0), repository: 'acme/app', openItems: 0 }]])),
    openChange: vi.fn(async () => stored.find((row) => row.outcome === null) ?? null),
    createChange: vi.fn(async (data: NewMissionChange): Promise<MissionChange> => {
      const row: MissionChange = {
        ...data, id: `new-${created++}`, approvalRequestId: null, approvedById: null, outcome: null,
        createdAt: AT, settledAt: null,
      };
      stored.push(row);
      return row;
    }),
    setChangeRequest: vi.fn(async (id: string, approvalRequestId: string) => patch(id, { approvalRequestId })),
    settleChange: vi.fn(async (id: string, outcome: MissionChange['outcome'], settledAt: Date, approvedById?: string | null) => {
      const row = stored.find((candidate) => candidate.id === id);
      if (!row || row.outcome !== null) return false;
      Object.assign(row, { outcome, settledAt, approvedById: approvedById ?? null });
      return true;
    }),
    setLimits: vi.fn(async (_id: string, limits: MissionLimits) => { mission = { ...mission, ...limits }; }),
  };
}

function harness(waiting: MissionChange | null, close: 'cancelled' | null, outcomeOfAsk = 'pending') {
  const missions = fakeMissions(waiting);
  const asks = {
    open: vi.fn(async () => outcomeOfAsk === 'pending'
      ? { status: 'pending' as const, request: { id: 'ask-2' } }
      : { status: 'not-needed' as const, input: {} }),
    close: vi.fn(async (requestId: string) => close === 'cancelled'
      ? { id: requestId, status: 'cancelled' }
      : null),
  };
  const audit = { record: vi.fn(async (_entry: unknown) => undefined) };
  const activity = { record: vi.fn(async (_entry: unknown) => undefined) };
  const txManager = { run: vi.fn(async (fn: () => Promise<unknown>) => fn()), getClient: vi.fn(), isInTransaction: vi.fn(() => true) };
  const service = new MissionChangesService(
    missions as never, asks as never, audit as never, activity as never, txManager as never,
  );
  return { service, missions, asks, audit, activity };
}

/** The refusal a call answers, as its status and i18n prefix. */
async function refusal(call: () => Promise<unknown>): Promise<{ status: number; prefix: string | undefined }> {
  try {
    await call();
  } catch (error) {
    expect(error).toBeInstanceOf(ConflictAppException);
    const refused = error as ConflictAppException;
    return { status: refused.getStatus(), prefix: refused.prefix };
  }
  throw new Error('expected the change to be refused');
}

describe('MissionChangesService.propose', () => {
  it('AC-15: applies a lower limit and leaves the waiting change without an outcome when close answers null', async () => {
    const h = harness(waitingChange(), null);

    const result = await h.service.propose('p1', 'm1', { costCapUsd: 5 }, ACTOR, AT);

    expect(result.mission.costCapUsd).toBe('5.0000');
    expect(result.change).toMatchObject({ outcome: 'applied', before: LIMITS, after: { ...LIMITS, costCapUsd: '5.0000' } });
    expect(h.asks.close).toHaveBeenCalledWith('ask-1', { status: 'cancelled', reason: 'mission_limits_changed' }, AT);
    // Somebody is deciding that request at this moment: its change is left alone, and no approval is opened.
    expect(h.missions.stored.find((row) => row.id === 'c1')).toMatchObject({ outcome: null, settledAt: null });
    expect(h.asks.open).not.toHaveBeenCalled();
  });

  it('AC-15: accepts a raise asked for after that and settles the waiting change as terms_changed', async () => {
    const h = harness(waitingChange(), null);
    await h.service.propose('p1', 'm1', { costCapUsd: 5 }, ACTOR, AT);

    const result = await h.service.propose('p1', 'm1', { costCapUsd: 20 }, ACTOR, AT);

    expect(result.change).toMatchObject({ outcome: null, approvalRequestId: 'ask-2', after: { ...LIMITS, costCapUsd: '20.0000' } });
    expect(result.mission.costCapUsd).toBe('5.0000');
    expect(h.missions.stored.find((row) => row.id === 'c1')).toMatchObject({ outcome: 'terms_changed', settledAt: AT });
    expect(h.asks.open).toHaveBeenCalledTimes(1);
    expect(h.asks.open).toHaveBeenCalledWith(expect.objectContaining({
      key: 'fleet.mission.extend', component: 'mission-change', projectId: 'p1',
      onBehalfOf: { type: 'USER', id: 'u1' },
    }), AT);
  });

  it('settles the waiting change as superseded when close cancelled its request', async () => {
    const h = harness(waitingChange(), 'cancelled');

    const result = await h.service.propose('p1', 'm1', { costCapUsd: 5 }, ACTOR, AT);

    expect(result.change.outcome).toBe('applied');
    expect(h.missions.stored.find((row) => row.id === 'c1'))
      .toMatchObject({ outcome: 'superseded', settledAt: AT, approvedById: null });
  });

  it('refuses a second raise while the first still waits for the same limits', async () => {
    const h = harness(waitingChange(), null);

    expect(await refusal(() => h.service.propose('p1', 'm1', { costCapUsd: 20 }, ACTOR, AT)))
      .toEqual({ status: 409, prefix: 'fleet.missions.changeOpen' });
    expect(h.missions.createChange).not.toHaveBeenCalled();
    expect(h.asks.open).not.toHaveBeenCalled();
    expect(h.missions.mission().costCapUsd).toBe('10.0000');
  });

  it('fails the whole transaction when the request cannot be opened', async () => {
    const h = harness(null, null, 'not-needed');

    await expect(h.service.propose('p1', 'm1', { costCapUsd: 20 }, ACTOR, AT)).rejects.toThrow();
    expect(h.missions.mission().costCapUsd).toBe('10.0000');
  });

  it('writes an audit entry under fleet.mission.steer and one activity for each accepted change', async () => {
    const h = harness(null, null);
    await h.service.propose('p1', 'm1', { costCapUsd: 5 }, ACTOR, AT);
    await h.service.propose('p1', 'm1', { costCapUsd: 20 }, ACTOR, AT);

    expect(h.audit.record.mock.calls.map(([entry]) => (entry as { key: string }).key))
      .toEqual(['fleet.mission.steer', 'fleet.mission.steer']);
    expect(h.activity.record.mock.calls.map(([entry]) => (entry as { action: string }).action))
      .toEqual(['mission.limits_changed', 'mission.limits_asked']);
  });
});
