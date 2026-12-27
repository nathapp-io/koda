import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { SYSTEM_ACTOR } from '../jobs/job-transitions.service';
import { DuplicatePhaseJobError, type FleetJobRecord } from '../jobs/domain/fleet-job.domain';
import type { PhaseJobResult } from '../common/phase-jobs';
import type { MissionItem, MissionRecord, PhaseRecord } from './domain/mission.domain';
import { MissionAdvanceService } from './mission-advance.service';

const NOW = new Date('2026-12-28T00:00:00Z');
const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
const mission = (over: Partial<MissionRecord> = {}): MissionRecord => ({
  id: 'm1', projectId: 'p1', repoId: 'r1', name: 'demo', branch: 'mission/demo', planPath: 'docs/plan.md', model: 'x/y',
  costCapUsd: '5.0000', maxPhases: 50, phaseTimeoutSec: 3600, protectedPaths: ['.gitlab/**'], state: 'RUNNING',
  stopReason: null, stopDetail: null, spentUsd: '0.0000', createdByType: 'USER', createdById: 'u1',
  approvalRequestId: 'a1', ...over,
});
const report = (over: object = {}) => `\`\`\`json\n${JSON.stringify({ status: 'done', summary: 'built', questions: [], unverified: [], ...over })}\n\`\`\``;
const result = (over: Partial<PhaseJobResult> = {}): PhaseJobResult => ({
  outcome: 'green', gates: [{ name: 'test', status: 'passed' }], violations: [], progressed: true, output: report(), ...over,
});

function harness(start: Partial<MissionRecord> = {}) {
  let record = mission(start);
  const phases: PhaseRecord[] = [];
  const claimedAt = new Map<string, Date>();
  const jobs = new Map<string, FleetJobRecord>();
  const phaseJobs = new Map<string, string>();
  let items: MissionItem[] = [];
  const log: string[] = [];
  const dispatched: { task: string; maxCostUsd: number; protectedPaths: string[]; phaseId: string }[] = [];
  const access = { exists: true, disabled: false };
  const must = <T>(value: T | undefined): T => {
    if (value === undefined) throw new Error('the harness has no such row');
    return value;
  };
  const phaseOf = (id: string) => must(phases.find((p) => p.id === id));
  const keys = new Set(['fleet.mission.start']);
  let clock = NOW;
  let inTransaction = false;

  const repo = {
    findById: async () => record,
    lockById: async () => record,
    phases: async () => phases.map((phase) => ({ ...phase })),
    claimPhase: async (missionId: string, number: number, attempt: number) => {
      if (phases.some((p) => p.number === number && p.attempt === attempt)) return null;
      const phase: PhaseRecord = {
        id: `ph${number}-${attempt}`, missionId, number, attempt, jobId: null, outcome: null, status: null,
        summary: null, unverified: [], progressed: false, headSha: null,
      };
      phases.push(phase);
      claimedAt.set(phase.id, clock);
      log.push(`claim ${phase.id}`);
      return { ...phase };
    },
    phaseClaimedBefore: async (id: string, before: Date) => must(claimedAt.get(id)).getTime() < before.getTime(),
    phaseJobId: async (id: string) => phaseJobs.get(id) ?? null,
    setPhaseJob: async (id: string, jobId: string) => { phaseOf(id).jobId = jobId; log.push(`job ${id}`); },
    finishPhase: async (id: string, patch: object) => {
      const phase = phaseOf(id);
      if (phase.outcome !== null) return false;
      Object.assign(phase, patch);
      log.push(`finish ${id}`);
      return true;
    },
    setSpent: async (_id: string, spentUsd: string) => { record = { ...record, spentUsd }; },
    setState: async (_id: string, from: string[], to: MissionRecord['state'], stop?: { reason: string; detail?: string | null }) => {
      if (!from.includes(record.state)) return false;
      record = { ...record, state: to, stopReason: stop?.reason ?? null, stopDetail: stop?.detail ?? null };
      return true;
    },
    addItems: async (added: Omit<MissionItem, 'id' | 'answer' | 'answeredById' | 'deliveredPhase'>[]) => {
      items = [...items, ...added.map((item, i) => ({ ...item, id: `i${items.length + i}`, answer: null, answeredById: null, deliveredPhase: null }))];
    },
    items: async () => items,
    undeliveredAnswers: async () => items.filter((item) => item.answer !== null && item.deliveredPhase === null),
    markDelivered: async (ids: string[], number: number) => {
      items = items.map((item) => (ids.includes(item.id) ? { ...item, deliveredPhase: number } : item));
    },
    creatorAccess: async () => access,
    askClosedWithoutApproval: vi.fn(async () => true),
  };
  const fleetJobs = {
    dispatch: vi.fn(async (_actor: string, _project: string, dto: { maxCostUsd: number }, opts: { phase: { phaseId: string; input: { task: string; protectedPaths: string[] } } }) => {
      if (inTransaction) throw new Error('dispatch inside a transaction');
      const { phaseId, input } = opts.phase;
      if (phaseJobs.has(phaseId)) throw new DuplicatePhaseJobError();
      const id = `job-${phaseId}`;
      jobs.set(id, {
        id, projectId: 'p1', state: 'QUEUED', stateReason: null, cancelReason: null, cancelRequestedById: null,
        costSpentUsd: '0', costCarriedUsd: '0', resultSha: null, phaseInput: input, phaseResult: null,
      } as unknown as FleetJobRecord);
      phaseJobs.set(phaseId, id);
      dispatched.push({ task: input.task, maxCostUsd: dto.maxCostUsd, protectedPaths: input.protectedPaths, phaseId });
      log.push(`dispatch ${phaseId}`);
      return { job: { id } };
    }),
    cancelForMissionStop: vi.fn(async () => ({ cancelled: [], requested: [], live: [], wake: [] })),
    publishCancellation: vi.fn(),
  };
  const audit = { record: vi.fn(async () => undefined) };
  const activity = { record: vi.fn(async () => undefined) };
  const tx = {
    run: async <T>(fn: () => Promise<T>) => {
      inTransaction = true;
      try { return await fn(); } finally { inTransaction = false; }
    },
  };
  const engine = new MissionAdvanceService(
    repo as never, { findById: async (id: string) => jobs.get(id) ?? null } as never, fleetJobs as never,
    { effectiveKeys: async () => keys } as never, audit as never, activity as never, tx as never,
  );
  /** The job of the last phase ends. */
  const end = (over: Partial<FleetJobRecord> = {}) => {
    const job = must(jobs.get(`job-${must(phases.at(-1)).id}`));
    Object.assign(job, { state: 'COMPLETED', phaseResult: result(), ...over });
    return job;
  };
  const advance = (at = NOW) => { clock = at; return engine.advance('m1', at); };
  return {
    engine, repo, fleetJobs, audit, activity, jobs, phaseJobs, phases, log, dispatched, access, keys, end, advance,
    mission: () => record, set: (over: Partial<MissionRecord>) => { record = { ...record, ...over }; },
    items: () => items, setItems: (next: MissionItem[]) => { items = next; },
  };
}

const answered = (answer: string): MissionItem => ({
  id: 'q1', missionId: 'm1', phaseId: 'old', kind: 'question', text: 'Which port?', answer, answeredById: 'u1', deliveredPhase: null,
});

describe('MissionAdvanceService', () => {
  it('claims the phase row, then dispatches, then stores the job id', async () => {
    const h = harness({ spentUsd: '1.2500' });
    await h.advance();
    expect(h.log).toEqual(['claim ph1-1', 'dispatch ph1-1', 'job ph1-1']);
    expect(h.phases[0].jobId).toBe('job-ph1-1');
    expect(h.dispatched[0]).toMatchObject({ maxCostUsd: 3.75, protectedPaths: ['.gitlab/**'] });
    expect(h.fleetJobs.dispatch).toHaveBeenCalledWith(
      'u1', 'p1', { repoId: 'r1', command: 'PHASE', feature: 'mission-demo', maxCostUsd: 3.75 },
      expect.objectContaining({
        auditKey: 'system.mission.advance',
        phase: { missionId: 'm1', phaseId: 'ph1-1', input: expect.objectContaining({ branch: 'mission/demo', missionName: 'demo', number: 1, model: 'x/y', timeoutSec: 3600 }) },
      }),
    );
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({ key: 'system.mission.advance', resourceType: 'mission' }));
  });

  it('waits while the phase job is live', async () => {
    const h = harness();
    await h.advance();
    h.end({ state: 'RUNNING' });
    await h.advance(later(300));
    expect(h.dispatched).toHaveLength(1);
    expect(h.phases[0].outcome).toBeNull();
  });

  it('a restart between claim and dispatch dispatches that phase once', async () => {
    const h = harness();
    await h.repo.claimPhase('m1', 1, 1);
    expect(await h.advance(later(30))).toBe('waiting');
    expect(h.dispatched).toEqual([]);
    expect(await h.advance(later(61))).toBe('done');
    await h.advance(later(200));
    expect(h.dispatched.map((d) => d.phaseId)).toEqual(['ph1-1']);
    expect(h.phases).toHaveLength(1);
  });

  it('adopts the job a phase already has', async () => {
    const h = harness();
    await h.advance();
    h.phases[0].jobId = null;
    await h.advance(later(61));
    expect(h.phases[0].jobId).toBe('job-ph1-1');
    expect(h.dispatched).toHaveLength(1);
  });

  it('adopts the job when another process dispatched first', async () => {
    const h = harness();
    h.fleetJobs.dispatch.mockImplementationOnce(async () => {
      h.phaseJobs.set('ph1-1', 'job-other');
      throw new DuplicatePhaseJobError();
    });
    await h.advance();
    expect(h.phases[0].jobId).toBe('job-other');
  });

  it('lets another dispatch refusal fail the pass', async () => {
    const h = harness();
    h.fleetJobs.dispatch.mockRejectedValueOnce(new ConflictAppException({}, 'fleet.jobs'));
    await expect(h.advance()).rejects.toThrow(ConflictAppException);
    expect(h.phases[0].jobId).toBeNull();
  });

  it('turns a finished job into a finished phase before the next step is chosen', async () => {
    const h = harness();
    await h.advance();
    h.end({
      costSpentUsd: '1.5', resultSha: 'abc123',
      phaseResult: result({ output: report({ questions: ['Which port?'], unverified: ['the live call'] }) }),
    });
    await h.advance(later(10));
    expect(h.phases[0]).toMatchObject({
      outcome: 'green', status: 'done', summary: 'built', unverified: ['the live call'], progressed: true, headSha: 'abc123',
    });
    expect(h.mission().spentUsd).toBe('1.5000');
    expect(h.items()).toEqual([expect.objectContaining({ kind: 'question', text: 'Which port?', phaseId: 'ph1-1' })]);
    expect(h.log.slice(-4)).toEqual(['finish ph1-1', 'claim ph2-1', 'dispatch ph2-1', 'job ph2-1']);
    expect(h.dispatched[1].maxCostUsd).toBe(3.5);
  });

  it('counts a job once', async () => {
    const h = harness();
    await h.advance();
    h.set({ state: 'PAUSED' });
    h.end({ costSpentUsd: '1' });
    await h.advance(later(10));
    await h.advance(later(20));
    expect(h.mission().spentUsd).toBe('1.0000');
  });

  it('a report that is null gives progressed false', async () => {
    const h = harness();
    await h.advance();
    h.end({ phaseResult: result({ output: 'no report' }) });
    await h.advance(later(10));
    expect(h.phases[0]).toMatchObject({ outcome: 'green', status: null, summary: null, progressed: false });
  });

  it('gates unavailable stops the mission without a retry', async () => {
    const h = harness();
    await h.advance();
    h.end({ state: 'FAILED', stateReason: 'gates unavailable: nax exit 1', costSpentUsd: '1', phaseResult: result({ outcome: 'red', gatesUnavailable: true }) });
    await h.advance(later(10));
    expect(h.mission()).toMatchObject({ state: 'STOPPED', stopReason: 'gates_unavailable', stopDetail: 'gates unavailable: nax exit 1', spentUsd: '1.0000' });
    expect(h.phases[0].outcome).toBe('failed');
    expect(h.dispatched).toHaveLength(1);
  });

  it.each([
    ['failed', { state: 'FAILED', stateReason: 'boom' }],
    ['crashed', { state: 'CRASHED' }],
    ['escalated', { state: 'ESCALATED' }],
    ['completed without a result', { state: 'COMPLETED', phaseResult: null }],
    ['cancelled by the budget', { state: 'CANCELLED', cancelReason: 'budget:b1' }],
  ] as const)('a job that %s is retried once, then stops the mission', async (_name, over) => {
    const h = harness();
    await h.advance();
    h.end({ phaseResult: null, ...over, costSpentUsd: '0.5' } as Partial<FleetJobRecord>);
    await h.advance(later(10));
    expect(h.phases.map((p) => [p.number, p.attempt, p.outcome])).toEqual([[1, 1, 'failed'], [1, 2, null]]);
    h.end({ phaseResult: null, ...over, costSpentUsd: '0.5' } as Partial<FleetJobRecord>);
    await h.advance(later(20));
    expect(h.mission()).toMatchObject({ state: 'STOPPED', stopReason: 'phase_failed', spentUsd: '1.0000' });
  });

  it('a job a person cancelled pauses the mission, and resuming starts the retry', async () => {
    const h = harness();
    await h.advance();
    h.end({ state: 'CANCELLED', cancelRequestedById: 'u2', phaseResult: null, costSpentUsd: '0.2' });
    await h.advance(later(10));
    expect(h.mission()).toMatchObject({ state: 'PAUSED', stopReason: null, spentUsd: '0.2000' });
    expect(h.phases[0].outcome).toBe('failed');
    expect(h.dispatched).toHaveLength(1);
    h.set({ state: 'RUNNING' });
    await h.advance(later(20));
    expect(h.dispatched.map((d) => d.phaseId)).toEqual(['ph1-1', 'ph1-2']);
  });

  it('settles the phase of a stopped mission without reading its cancel as a person\'s', async () => {
    const h = harness();
    await h.advance();
    h.set({ state: 'STOPPED', stopReason: 'stopped_by_person' });
    h.end({ state: 'CANCELLED', cancelReason: 'mission stopped', cancelRequestedById: 'u1', phaseResult: null, costSpentUsd: '0.2' });
    await h.advance(later(10));
    expect(h.mission()).toMatchObject({ state: 'STOPPED', stopReason: 'stopped_by_person', spentUsd: '0.2000' });
    expect(h.phases[0].outcome).toBe('failed');
  });

  it('protected_paths adds a needs_person item with the paths and the diff', async () => {
    const h = harness();
    await h.advance();
    h.end({ phaseResult: result({ outcome: 'protected_paths', violations: ['.gitlab/a', 'b\u0000c'], diff: '+one\n-two', progressed: true }) });
    await h.advance(later(10));
    expect(h.phases[0]).toMatchObject({ outcome: 'protected_paths', progressed: false });
    expect(h.items()).toEqual([expect.objectContaining({ kind: 'needs_person' })]);
    expect(h.items()[0].text).toContain('- .gitlab/a\n- b c');
    expect(h.items()[0].text).toContain('+one\n-two');
    expect(h.dispatched[1].task).toContain('changed protected files: .gitlab/a, b c.');
  });

  it('puts the red gates of the last judged phase into the next task, also after a failed attempt', async () => {
    const h = harness();
    await h.advance();
    h.end({ phaseResult: result({ outcome: 'red', gates: [{ name: 'test', status: 'failed' }] }) });
    await h.advance(later(10));
    h.end({ state: 'FAILED', phaseResult: null });
    await h.advance(later(20));
    expect(h.dispatched[2].task).toContain('The gates are red: test.');
  });

  it('an answer goes into exactly one phase that ran, and again after a failed attempt', async () => {
    const h = harness();
    h.setItems([answered('8080')]);
    await h.advance();
    h.end({ state: 'FAILED', phaseResult: null });
    await h.advance(later(10));
    expect(h.items()[0].deliveredPhase).toBeNull();
    h.end();
    await h.advance(later(20));
    expect(h.items()[0].deliveredPhase).toBe(1);
    expect(h.dispatched.map((d) => d.task.includes('> 8080'))).toEqual([true, true, false]);
  });

  it('keeps an answer given while the phase ran for the next one', async () => {
    const h = harness();
    await h.advance();
    h.setItems([answered('8080')]);
    h.end();
    await h.advance(later(10));
    expect(h.items()[0].deliveredPhase).toBeNull();
    expect(h.dispatched[1].task).toContain('> 8080');
  });

  it('a pause during a phase lets it finish and starts no other', async () => {
    const h = harness();
    await h.advance();
    h.set({ state: 'PAUSED' });
    h.end();
    await h.advance(later(10));
    expect(h.phases[0].outcome).toBe('green');
    expect(h.dispatched).toHaveLength(1);
    expect(h.mission().state).toBe('PAUSED');
    expect(h.fleetJobs.cancelForMissionStop).not.toHaveBeenCalled();
  });

  it('a pause during a dispatch lets that job run', async () => {
    const h = harness();
    const dispatch = h.fleetJobs.dispatch.getMockImplementation();
    if (!dispatch) throw new Error('no dispatch');
    h.fleetJobs.dispatch.mockImplementationOnce(async (...args) => {
      h.set({ state: 'PAUSED' });
      return dispatch(...args);
    });
    await h.advance();
    expect(h.phases[0].jobId).toBe('job-ph1-1');
    expect(h.fleetJobs.cancelForMissionStop).not.toHaveBeenCalled();
  });

  it('a claimed phase of a paused mission is not dispatched', async () => {
    const h = harness();
    await h.repo.claimPhase('m1', 1, 1);
    h.set({ state: 'PAUSED' });
    await h.advance(later(61));
    expect(h.dispatched).toEqual([]);
  });

  it('a stop between claim and dispatch leaves no live job', async () => {
    const h = harness();
    const dispatch = h.fleetJobs.dispatch.getMockImplementation();
    if (!dispatch) throw new Error('no dispatch');
    h.fleetJobs.dispatch.mockImplementationOnce(async (...args) => {
      h.set({ state: 'STOPPED', stopReason: 'stopped_by_person' });
      return dispatch(...args);
    });
    await h.advance();
    expect(h.fleetJobs.cancelForMissionStop).toHaveBeenCalledWith('m1', SYSTEM_ACTOR, NOW);
    expect(h.fleetJobs.publishCancellation).toHaveBeenCalled();
  });

  it.each([
    ['lost fleet.mission.start', (h: ReturnType<typeof harness>) => h.keys.clear()],
    ['is disabled', (h: ReturnType<typeof harness>) => { h.access.disabled = true; }],
    ['is gone', (h: ReturnType<typeof harness>) => { h.access.exists = false; }],
  ])('stops a mission whose creator %s', async (_name, lose) => {
    const h = harness();
    lose(h);
    await h.advance();
    expect(h.mission()).toMatchObject({ state: 'STOPPED', stopReason: 'engine_failed', stopDetail: 'mission creator lost access' });
    expect(h.dispatched).toEqual([]);
    expect(h.phases).toEqual([]);
  });

  it('checks the creator again before it dispatches a claimed phase', async () => {
    const h = harness();
    await h.repo.claimPhase('m1', 1, 1);
    h.keys.clear();
    await h.advance(later(61));
    expect(h.mission().state).toBe('STOPPED');
    expect(h.dispatched).toEqual([]);
  });

  it('completes a mission whose green phase reports plan_complete', async () => {
    const h = harness();
    await h.advance();
    h.end({ phaseResult: result({ output: report({ status: 'plan_complete' }) }) });
    await h.advance(later(10));
    expect(h.mission()).toMatchObject({ state: 'COMPLETED', stopReason: 'plan_complete' });
  });

  it('stops at the cost cap', async () => {
    const h = harness();
    await h.advance();
    h.end({ costSpentUsd: '5.0000' });
    await h.advance(later(10));
    expect(h.mission()).toMatchObject({ state: 'STOPPED', stopReason: 'budget' });
  });

  it('stops a failing mission and cancels its live job', async () => {
    const h = harness();
    await h.advance();
    expect(await h.engine.stopFailedMission('m1', 'database gone', NOW)).toBe(true);
    expect(h.mission()).toMatchObject({ state: 'STOPPED', stopReason: 'engine_failed', stopDetail: 'database gone' });
    expect(h.fleetJobs.cancelForMissionStop).toHaveBeenCalledWith('m1', SYSTEM_ACTOR, NOW);
    expect(await h.engine.stopFailedMission('m1', 'again', NOW)).toBe(false);
  });

  it('stops a pending mission whose approval closed without approval', async () => {
    const h = harness({ state: 'PENDING' });
    h.repo.askClosedWithoutApproval.mockResolvedValueOnce(false);
    await h.engine.stopUnapproved('m1');
    expect(h.mission().state).toBe('PENDING');
    await h.engine.stopUnapproved('m1');
    expect(h.mission()).toMatchObject({ state: 'STOPPED', stopReason: 'approval_rejected' });
  });

  it('cancels a job a stopped mission left, and links it to its phase', async () => {
    const h = harness();
    await h.repo.claimPhase('m1', 1, 1);
    h.set({ state: 'STOPPED' });
    await h.engine.cancelOrphanedJob({ id: 'job-x', missionId: 'm1', missionPhaseId: 'ph1-1', projectId: 'p1' }, NOW);
    expect(h.phases[0].jobId).toBe('job-x');
    expect(h.fleetJobs.cancelForMissionStop).toHaveBeenCalledWith('m1', SYSTEM_ACTOR, NOW);
  });
});
