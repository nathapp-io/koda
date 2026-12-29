import type { OutboxEventInput, OutboxService } from '@nathapp/nestjs-outbox';
import { Prisma } from '../../generated/prisma/client';
import {
  FLEET_MISSION_NOTICE, parseMissionNoticePayload, type FleetMissionNoticePayload,
} from '../../notifications/fleet/fleet-notification-events';
import { DuplicatePhaseJobError, type FleetJobRecord } from '../jobs/domain/fleet-job.domain';
import type { PhaseJobResult } from '../common/phase-jobs';
import type { MissionItem, MissionRecord, PhaseRecord } from './domain/mission.domain';
import type { TrackedNotice } from '../../notifications/fleet/mission-notice-tracker.service';
import { MissionAdvanceService } from './mission-advance.service';
import { MissionNotices } from './mission-notices';
import { MissionTicker } from './mission.ticker';

const NOW = new Date('2026-12-28T00:00:00Z');
const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

const mission = (over: Partial<MissionRecord> = {}): MissionRecord => ({
  id: 'm1', projectId: 'p1', repoId: 'r1', name: 'demo', branch: 'mission/demo', planPath: 'docs/plan.md', planThreadId: null, planThreadVersion: null, planSha256: null, planBaseSha: null, branchReadyAt: null, model: 'x/y',
  reviewModel: null, mergeAllowed: false,
  costCapUsd: '5.0000', maxPhases: 50, phaseTimeoutSec: 3600, protectedPaths: ['.gitlab/**'], state: 'RUNNING',
  stopReason: null, stopDetail: null, spentUsd: '0.0000', createdByType: 'USER', createdById: 'u1',
  approvalRequestId: 'a1', ...over,
});
const report = (over: object = {}) => `\`\`\`json\n${JSON.stringify({ status: 'done', summary: 'built', questions: [], unverified: [], ...over })}\n\`\`\``;
const result = (over: Partial<PhaseJobResult> = {}): PhaseJobResult => ({
  outcome: 'green', gates: [{ name: 'test', status: 'passed' }], violations: [], progressed: true, output: report(), ...over,
});

/** The engine behind `MissionTicker.tick`, over an in-memory repository, with the outbox it notifies through. */
function harness(start: Partial<MissionRecord> = {}) {
  let record = mission(start);
  const phases: PhaseRecord[] = [];
  const claimedAt = new Map<string, Date>();
  const jobs = new Map<string, FleetJobRecord>();
  const phaseJobs = new Map<string, string>();
  let items: MissionItem[] = [];
  const keys = new Set(['fleet.mission.create']);
  const access = { exists: true, disabled: false };
  const must = <T>(value: T | undefined): T => {
    if (value === undefined) throw new Error('the harness has no such row');
    return value;
  };
  const phaseOf = (id: string) => must(phases.find((phase) => phase.id === id));
  let inTransaction = false;

  const repo = {
    findById: async () => record,
    lockById: async () => record,
    phases: async () => phases.map((phase) => ({ ...phase })),
    checkpoints: async (): Promise<never[]> => [],
    claimPhase: async (missionId: string, number: number, attempt: number) => {
      if (phases.some((phase) => phase.number === number && phase.attempt === attempt)) return null;
      const phase: PhaseRecord = {
        id: `ph${number}-${attempt}`, missionId, number, attempt, jobId: null, outcome: null, status: null,
        summary: null, unverified: [], progressed: false, headSha: null, givenItemIds: [],
      };
      phases.push(phase);
      claimedAt.set(phase.id, NOW);
      return { ...phase };
    },
    phaseClaimedBefore: async (id: string, before: Date) => must(claimedAt.get(id)).getTime() < before.getTime(),
    phaseJobId: async (id: string) => phaseJobs.get(id) ?? null,
    renewClaim: async (id: string) => { claimedAt.set(id, NOW); },
    setGivenItems: async (id: string, ids: string[]) => { phaseOf(id).givenItemIds = [...ids]; },
    sumCost: async () => [...jobs.values()]
      .reduce((sum, job) => sum.add(job.costSpentUsd).add(job.costCarriedUsd), new Prisma.Decimal(0)).toFixed(4),
    setPhaseJob: async (id: string, jobId: string) => { phaseOf(id).jobId = jobId; },
    finishPhase: async (id: string, patch: object) => {
      const phase = phaseOf(id);
      if (phase.outcome !== null) return false;
      Object.assign(phase, patch);
      return true;
    },
    setSpent: async (_id: string, spentUsd: string) => { record = { ...record, spentUsd }; },
    markBranchReady: vi.fn(async (_id: string, at: Date): Promise<boolean> => {
      if (record.state !== 'RUNNING' || record.branchReadyAt !== null) return false;
      record = { ...record, branchReadyAt: at };
      return true;
    }),
    setState: async (_id: string, from: string[], to: MissionRecord['state'], stop?: { reason: string | null; detail?: string | null }) => {
      if (!from.includes(record.state)) return false;
      record = { ...record, state: to, stopReason: stop?.reason ?? null, stopDetail: stop?.detail ?? null };
      return true;
    },
    addItems: async (added: Omit<MissionItem, 'id' | 'answer' | 'answeredById' | 'deliveredPhase'>[]) => {
      const stored = added.map((item, index): MissionItem => ({
        ...item, id: `i${items.length + index}`, answer: null, answeredById: null, deliveredPhase: null,
      }));
      items = [...items, ...stored];
      return stored.map((item) => ({ ...item }));
    },
    items: async () => items,
    undeliveredAnswers: async () => items.filter((item) => item.answer !== null && item.deliveredPhase === null),
    markDelivered: async (ids: string[], number: number) => {
      items = items.map((item) => (ids.includes(item.id) ? { ...item, deliveredPhase: number } : item));
    },
    creatorAccess: async () => access,
  };
  const fleetJobs = {
    dispatch: vi.fn(async (
      _actor: string, _project: string, _dto: unknown,
      opts: { phase: { phaseId: string; input: unknown }; fence: (jobId: string) => Promise<void> },
    ) => {
      if (inTransaction) throw new Error('dispatch inside a transaction');
      const { phaseId, input } = opts.phase;
      if (phaseJobs.has(phaseId)) throw new DuplicatePhaseJobError();
      const id = `job-${phaseId}`;
      jobs.set(id, {
        id, projectId: 'p1', state: 'QUEUED', phaseInput: input, phaseResult: null,
        costSpentUsd: '0', costCarriedUsd: '0',
      } as unknown as FleetJobRecord);
      await opts.fence(id);
      phaseJobs.set(phaseId, id);
      return { job: { id } };
    }),
    cancelForMissionStop: vi.fn(async () => ({ cancelled: [], requested: [], live: [], wake: [] })),
    publishCancellation: vi.fn(),
  };
  const audit = { record: vi.fn(async (_entry: unknown) => undefined) };
  const activity = { record: vi.fn(async (_entry: unknown) => undefined) };
  const tx = {
    run: async <T>(fn: () => Promise<T>) => {
      inTransaction = true;
      try { return await fn(); } finally { inTransaction = false; }
    },
  };
  const outbox = { record: vi.fn(async (_event: OutboxEventInput): Promise<void> => undefined) };
  const tracker = {
    open: vi.fn(async (_notice: TrackedNotice): Promise<void> => undefined),
    closeOver: vi.fn(async (): Promise<number> => 0),
  };
  const notices = new MissionNotices(outbox as unknown as OutboxService, tracker as never, repo as never);
  const engine = new MissionAdvanceService(
    repo as never, { findById: async (id: string) => jobs.get(id) ?? null } as never, fleetJobs as never,
    { effectiveKeys: async () => keys } as never, audit as never, activity as never, tx as never,
    { advance: async () => 'done' } as never, notices,
    { prepare: vi.fn(async () => ({ kind: 'ready' as const })) } as never,
  );
  const tickerRepo = {
    listAdvanceable: async () => [record],
    listUnapproved: async (): Promise<{ id: string }[]> => [],
    listOrphanedJobs: async (): Promise<object[]> => [],
  };
  const ticker = new MissionTicker(tickerRepo as never, engine, { sweepEnabled: false, missionTickMs: 5000 });

  /** The job of the last phase ends. */
  const end = (over: Partial<FleetJobRecord> = {}) => {
    const job = must(jobs.get(`job-${must(phases.at(-1)).id}`));
    Object.assign(job, { state: 'COMPLETED', phaseResult: result(), ...over });
    return job;
  };
  const tick = (when = NOW) => ticker.tick(when);
  /** Every notice the outbox holds, parsed: a malformed one shows up as null. */
  const sent = (): FleetMissionNoticePayload[] => outbox.record.mock.calls
    .map(([event]) => event)
    .filter((event) => event.type === FLEET_MISSION_NOTICE)
    .map((event) => parseMissionNoticePayload(event.payload) as FleetMissionNoticePayload);
  const kinds = () => sent().map((payload) => payload.notice.kind);

  return {
    ticker, engine, audit, activity, jobs, phases, outbox, tracker, notices, end, tick, sent, kinds,
    opened: (): TrackedNotice[] => tracker.open.mock.calls.map(([notice]) => notice),
    mission: () => record,
    set: (over: Partial<MissionRecord>) => { record = { ...record, ...over }; },
    items: () => items,
    setItems: (next: MissionItem[]) => { items = next; },
  };
}

const open: MissionItem = {
  id: 'q1', missionId: 'm1', phaseId: 'old', kind: 'question', text: 'Which port?', answer: null,
  answeredById: null, deliveredPhase: null,
};

describe('MissionTicker — the notices of the engine', () => {
  it('AC-4: records a stopped notice with red_phases when the third red phase stops the mission', async () => {
    const h = harness();
    for (let phase = 1; phase <= 3; phase += 1) {
      await h.tick(at(phase * 10));
      h.end({ phaseResult: result({ outcome: 'red' }) });
    }
    await h.tick(at(100));
    expect(h.mission()).toMatchObject({ state: 'STOPPED', stopReason: 'red_phases' });
    expect(h.sent().map((payload) => payload.notice)).toEqual([
      { kind: 'stopped', reason: 'red_phases', detail: null },
    ]);
  });

  it('AC-5: records no further notice for a mission that is already stopped', async () => {
    const h = harness();
    for (let phase = 1; phase <= 3; phase += 1) {
      await h.tick(at(phase * 10));
      h.end({ phaseResult: result({ outcome: 'red' }) });
    }
    await h.tick(at(100));
    expect(h.kinds()).toEqual(['stopped']);
    await h.tick(at(200));
    await h.tick(at(300));
    expect(h.kinds()).toEqual(['stopped']);
  });

  it('AC-6: records a completed notice when the mission completes', async () => {
    const h = harness();
    await h.tick(at(10));
    h.end({ phaseResult: result({ output: report({ status: 'plan_complete' }) }) });
    await h.tick(at(20));
    expect(h.mission()).toMatchObject({ state: 'COMPLETED', stopReason: 'plan_complete' });
    expect(h.sent().map((payload) => payload.notice)).toEqual([{ kind: 'completed' }]);
  });

  it('AC-7: records a paused notice with waiting_for_answers when it pauses for an answer', async () => {
    const h = harness();
    await h.tick(at(10));
    h.end({ phaseResult: result({ output: report({ status: 'blocked', questions: ['Which port?'] }) }) });
    await h.tick(at(20));
    expect(h.mission()).toMatchObject({ state: 'PAUSED', stopReason: 'waiting_for_answers' });
    const paused = h.sent().filter((payload) => payload.notice.kind === 'paused');
    expect(paused).toHaveLength(1);
    expect(paused[0].notice).toEqual({ kind: 'paused', reason: 'waiting_for_answers', detail: null });
    // The same pass stored the question, so the items notice came first.
    expect(h.kinds()).toEqual(['items', 'paused']);
  });

  it('AC-8: records an items notice with the count and the text of the two questions a phase asked', async () => {
    const h = harness();
    await h.tick(at(10));
    h.end({ phaseResult: result({ output: report({ questions: ['Which port?', 'Which host?'] }) }) });
    await h.tick(at(20));
    expect(h.items().map((item) => item.text)).toEqual(['Which port?', 'Which host?']);
    expect(h.sent().map((payload) => payload.notice))
      .toEqual([{ kind: 'items', count: 2, text: 'Which port? Which host?' }]);
  });

  it('AC-9: records no items notice for a question that is already open', async () => {
    const h = harness();
    h.setItems([open]);
    await h.tick(at(10));
    h.end({ phaseResult: result({ output: report({ questions: ['Which port?'] }) }) });
    await h.tick(at(20));
    expect(h.items()).toHaveLength(1);
    expect(h.kinds()).not.toContain('items');
  });

  it('AC-10: records no items notice for a phase that finished after its mission was stopped', async () => {
    const h = harness();
    await h.tick(at(10));
    h.set({ state: 'STOPPED', stopReason: 'stopped_by_person' });
    h.end({ phaseResult: result({ output: report({ questions: ['Which port?'] }) }) });
    await h.tick(at(20));
    expect(h.items().map((item) => item.text)).toEqual(['Which port?']);
    expect(h.kinds()).not.toContain('items');
    expect(h.sent()).toEqual([]);
  });

  it('AC-10: records no items notice for a phase that ends the mission with gates_unavailable', async () => {
    const h = harness();
    await h.tick(at(10));
    h.end({
      state: 'FAILED', stateReason: 'gates unavailable: nax exit 1',
      phaseResult: result({ outcome: 'red', gatesUnavailable: true, output: report({ questions: ['Which port?'] }) }),
    });
    await h.tick(at(20));
    expect(h.items().map((item) => item.text)).toEqual(['Which port?']);
    expect(h.mission()).toMatchObject({ state: 'STOPPED', stopReason: 'gates_unavailable' });
    expect(h.kinds()).toEqual(['stopped']);
  });

  it('AC-11: records a budget notice when the stored spend goes from 2.3000 to 2.4000 of a cap of 3.0000', async () => {
    const h = harness({ spentUsd: '2.3000', costCapUsd: '3.0000' });
    h.jobs.set('job-earlier', { costSpentUsd: '2.4', costCarriedUsd: '0' } as FleetJobRecord);
    await h.tick(at(10));
    expect(h.mission().spentUsd).toBe('2.4000');
    expect(h.sent().map((payload) => payload.notice))
      .toEqual([{ kind: 'budget', spentUsd: '2.4000', costCapUsd: '3.0000' }]);
    expect(h.sent()[0].noticeId).toBe('m1:budget:3.0000');
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({
      key: 'system.mission.advance', resourceType: 'mission', resourceId: 'm1',
      summary: 'mission reached 80% of its budget',
    }));
  });

  it('AC-12: records no budget notice when the spend is already above 80% of the cap', async () => {
    const h = harness({ spentUsd: '2.4000', costCapUsd: '3.0000', state: 'PAUSED' });
    h.jobs.set('job-earlier', { costSpentUsd: '2.7', costCarriedUsd: '0' } as FleetJobRecord);
    await h.tick(at(10));
    expect(h.mission().spentUsd).toBe('2.7000');
    expect(h.kinds()).not.toContain('budget');
  });

  it('AC-12: records no budget notice when the new spend is not below the cap', async () => {
    const h = harness({ spentUsd: '2.0000', costCapUsd: '3.0000', state: 'PAUSED' });
    h.jobs.set('job-earlier', { costSpentUsd: '3', costCarriedUsd: '0' } as FleetJobRecord);
    await h.tick(at(10));
    expect(h.mission().spentUsd).toBe('3.0000');
    expect(h.kinds()).not.toContain('budget');
  });

  it('AC-7: the items notice of a phase with one question already open names only the id of the question it stored', async () => {
    const h = harness();
    h.setItems([open]);
    await h.tick(at(10));
    h.end({ phaseResult: result({ output: report({ questions: ['Which port?', 'Which host?'] }) }) });
    await h.tick(at(20));
    const stored = h.items().find((item) => item.text === 'Which host?');
    expect(stored?.id).toEqual(expect.any(String));
    expect(h.items().map((item) => item.text)).toEqual(['Which port?', 'Which host?']);
    const itemsNotice = h.opened().filter((notice) => notice.kind === 'items');
    expect(itemsNotice).toHaveLength(1);
    expect(itemsNotice[0]).toMatchObject({ kind: 'items', missionId: 'm1', itemIds: [stored?.id] });
    expect(h.sent().map((payload) => payload.notice)).toEqual([{ kind: 'items', count: 1, text: 'Which host?' }]);
  });

  it('AC-13: records no notice when a person cancelled the phase job and the mission pauses on it', async () => {
    const h = harness();
    await h.tick(at(10));
    h.end({ state: 'CANCELLED', cancelRequestedById: 'u2', phaseResult: null, costSpentUsd: '0.2' });
    await h.tick(at(20));
    expect(h.mission()).toMatchObject({ state: 'PAUSED' });
    expect(h.sent()).toEqual([]);
  });

  it('AC-8 (US-004): stopFailedMission of a paused mission closes the notices before it records the stopped one', async () => {
    const h = harness({ state: 'PAUSED' });
    const order: string[] = [];
    vi.spyOn(h.notices, 'closeOver').mockImplementation(async (missionId: string) => {
      order.push(`closeOver:${missionId}`);
    });
    h.outbox.record.mockImplementation(async (event: OutboxEventInput) => {
      order.push(`record:${parseMissionNoticePayload(event.payload)?.notice.kind}`);
    });

    const stopped = await h.engine.stopFailedMission('m1', 'the checkpoint blew up', at(10));

    expect(stopped).toBe(true);
    expect(h.mission()).toMatchObject({ state: 'STOPPED', stopReason: 'engine_failed' });
    expect(order).toEqual(['closeOver:m1', 'record:stopped']);
  });
});
