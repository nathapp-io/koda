import { BudgetPausedException } from '../budgets/budget.exceptions';
import { DuplicateMissionReviewError, type FleetJobRecord } from '../jobs/domain/fleet-job.domain';
import type {
  CheckpointFinding, CheckpointPatch, CheckpointRecord, CheckpointUpdateOptions, MissionRecord,
} from './domain/mission.domain';
import { MissionAdvanceService } from './mission-advance.service';
import { MissionCheckpointService } from './mission-checkpoint.service';
import { MissionTicker } from './mission.ticker';
import { buildReviewTask } from './review-task';

const NOW = new Date('2026-12-28T00:00:00Z');
const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

const missionRecord = (over: Partial<MissionRecord> = {}): MissionRecord => ({
  id: 'm1', projectId: 'p1', repoId: 'r1', name: 'demo', branch: 'mission/demo', planPath: 'docs/plan.md', planThreadId: null, planThreadVersion: null, planSha256: null, planBaseSha: null, branchReadyAt: null,
  model: 'x/y', reviewModel: 'x/reviewer', mergeAllowed: false, costCapUsd: '5.0000', maxPhases: 50, phaseTimeoutSec: 3600,
  protectedPaths: ['.gitlab/**'], state: 'RUNNING', stopReason: null, stopDetail: null, spentUsd: '0.0000',
  createdByType: 'USER', createdById: 'u1', approvalRequestId: 'a1', ...over,
});

const CHANGES = [{ id: 'C1', kind: 'deleted_test' as const, path: 'src/a.spec.ts' }];

const prepared = (over: Partial<CheckpointRecord> = {}): CheckpointRecord => ({
  id: 'cp1', missionId: 'm1', number: 1, phaseNumber: 5,
  headSha: 'head1', baseSha: 'mb1', prNumber: 7, prUrl: 'https://github.com/o/r/pull/7',
  changes: CHANGES, violations: [], reviewAttempt: 1, reviewJobId: null, reviewed: false, findings: [],
  ciState: null, preparedAt: NOW, ciReadAt: null, waitSince: null, outcome: null, detail: null,
  createdAt: NOW, finishedAt: null, mergeOutcome: null, mergeSha: null, ...over,
});

const completed = (output: string) => ({
  status: 'completed' as const, output, truncated: false, deniedAsks: [], deniedAsksTruncated: false,
});

/** A readable verdict: every change ruled on, one minor finding of the reviewer's own. */
const verdict = (over: object = {}) =>
  `Reviewed the diff.\n\`\`\`json\n${JSON.stringify({
    rulings: [{ id: 'C1', verdict: 'justified' }], findings: [], ...over,
  })}\n\`\`\``;

const MINOR = { severity: 'minor' as const, path: 'src/b.ts', summary: 'a nit' };
const MINOR_FINDING: CheckpointFinding = { severity: 'minor', source: 'review', text: 'src/b.ts: a nit' };

const reviewJob = (over: Partial<FleetJobRecord> = {}): FleetJobRecord => ({
  id: 'j1', missionId: 'm1', missionReviewKey: 'cp1:1', state: 'COMPLETED',
  cancelRequestedById: null, cancelReason: null, ref: 'head1',
  agentResult: completed(verdict()), ...over,
} as FleetJobRecord);

interface AgentDispatch {
  repoId: string; command: string; ref: string; feature: string; maxCostUsd: number; bashMode: string;
  agent: { name: string; task: string; model?: string; timeoutSec?: number };
}
interface DispatchOpts { auditKey?: string; missionReview?: { missionId: string; key: string } }

function harness(start: Partial<MissionRecord> = {}, checkpoint: Partial<CheckpointRecord> = {}, seeded: FleetJobRecord[] = []) {
  let record = missionRecord(start);
  const checkpoints: CheckpointRecord[] = [prepared(checkpoint)];
  const jobs = new Map<string, FleetJobRecord>(seeded.map((job) => [job.id, job]));
  const keys = new Set(['fleet.mission.create']);
  let serial = 0;

  const repo = {
    findById: async () => record,
    lockById: vi.fn(async () => record),
    listAdvanceable: vi.fn(async (): Promise<MissionRecord[]> => [record]),
    listUnapproved: vi.fn(async (): Promise<{ id: string }[]> => []),
    listOrphanedJobs: vi.fn(async (): Promise<object[]> => []),
    phases: async () => [],
    checkpoints: async () => checkpoints.map((candidate) => ({ ...candidate })),
    claimCheckpoint: vi.fn(async () => null),
    updateCheckpoint: vi.fn(async (id: string, patch: CheckpointPatch, options?: CheckpointUpdateOptions) => {
      const checkpoint = checkpoints.find((candidate) => candidate.id === id);
      if (!checkpoint || checkpoint.outcome !== null) return false;
      if (options?.unprepared && checkpoint.headSha !== null) return false;
      if (options?.waitSinceNull && checkpoint.waitSince !== null) return false;
      if (options?.reviewAttempt !== undefined && checkpoint.reviewAttempt !== options.reviewAttempt) return false;
      if (options?.reviewJobId !== undefined && checkpoint.reviewJobId !== options.reviewJobId) return false;
      if (options?.reviewed !== undefined && checkpoint.reviewed !== options.reviewed) return false;
      if (options?.ciStateNull && checkpoint.ciState !== null) return false;
      if (options?.ciReadAtBefore && checkpoint.ciReadAt !== null
        && checkpoint.ciReadAt.getTime() > options.ciReadAtBefore.getTime()) return false;
      Object.assign(checkpoint, patch);
      return true;
    }),
    claimPhase: async () => null,
    phaseClaimedBefore: async () => false,
    phaseJobId: async () => null,
    renewClaim: async () => undefined,
    setGivenItems: async () => undefined,
    setPhaseJob: async () => undefined,
    finishPhase: async () => false,
    sumCost: async () => record.spentUsd,
    setSpent: async (_id: string, spentUsd: string) => { record = { ...record, spentUsd }; },
    markBranchReady: vi.fn(async (_id: string, at: Date): Promise<boolean> => {
      if (record.state !== 'RUNNING' || record.branchReadyAt !== null) return false;
      record = { ...record, branchReadyAt: at };
      return true;
    }),
    setState: vi.fn(async (
      _id: string, from: string[], to: MissionRecord['state'], stop?: { reason: string | null; detail?: string | null },
    ) => {
      if (!from.includes(record.state)) return false;
      record = { ...record, state: to, stopReason: stop?.reason ?? null, stopDetail: stop?.detail ?? null };
      return true;
    }),
    addItems: async () => [],
    items: async () => [],
    undeliveredAnswers: async () => [],
    markDelivered: async () => undefined,
    creatorAccess: async () => ({ exists: true, disabled: false }),
    askClosedWithoutApproval: vi.fn(async () => true),
    reviewJobId: vi.fn(async (key: string) => {
      for (const job of jobs.values()) if (job.missionReviewKey === key) return job.id;
      return null;
    }),
  };

  const jobRows = { findById: vi.fn(async (id: string): Promise<FleetJobRecord | null> => jobs.get(id) ?? null) };

  const fleetJobs = {
    dispatch: vi.fn(async (
      _actor: string, _project: string, dto: AgentDispatch, opts: DispatchOpts,
    ): Promise<{ job: { id: string } }> => {
      const id = `d${(serial += 1)}`;
      jobs.set(id, reviewJob({
        id, missionReviewKey: opts.missionReview?.key ?? null, state: 'QUEUED', agentResult: null, ref: dto.ref,
      } as Partial<FleetJobRecord>));
      return { job: { id } };
    }),
    cancelForMissionStop: vi.fn(async () => ({ cancelled: [], requested: [], live: [], wake: [] })),
    publishCancellation: vi.fn(),
  };

  // The forge of the end of a checkpoint: these cases stop at the review, where CI is still pending.
  const forge = {
    mintReviewToken: vi.fn(async () => ({ token: 'review-token', expiresAt: at(3600) })),
    readCommitCi: vi.fn(async (): Promise<{ state: 'pending'; failed: string[] }> => ({ state: 'pending', failed: [] })),
  };
  const repos = {
    findReviewRepo: vi.fn(async () => ({
      id: 'r1', projectId: 'p1', owner: 'o', name: 'r', defaultBranch: 'main', githubInstallationId: 42n,
      provider: 'github',
    })),
  };

  const audit = { record: vi.fn(async () => undefined) };
  const activity = { record: vi.fn(async () => undefined) };
  const tx = { run: vi.fn(async <T>(fn: () => Promise<T>) => await fn()) };

  // The merge step is the merge spec's: no attempt is expected of these cases.
  const merger = {
    attempt: vi.fn(async (): Promise<never> => { throw new Error('no merge is attempted here'); }),
  };

  const checkpointer = new MissionCheckpointService(
    repo as never, repos as never, forge as never, audit as never, activity as never, tx as never,
    jobRows as never, fleetJobs as never, merger as never,
    { record: vi.fn(async () => undefined), checkpointEnded: vi.fn(async () => undefined) } as never,
  );
  const engine = new MissionAdvanceService(
    repo as never, jobRows as never, fleetJobs as never,
    { effectiveKeys: async () => keys } as never, audit as never, activity as never, tx as never, checkpointer,
    { record: vi.fn(async () => undefined), closeOver: vi.fn(async () => 0) } as never,
    { prepare: vi.fn(async () => ({ kind: 'ready' as const })) } as never,
  );
  const ticker = new MissionTicker(repo as never, engine as never, { sweepEnabled: true, missionTickMs: 5000 });

  return {
    repo, jobRows, fleetJobs, audit, activity, tx, checkpoints, jobs, checkpointer,
    tick: (when = NOW) => ticker.tick(when),
    mission: () => record,
    set: (over: Partial<MissionRecord>) => { record = { ...record, ...over }; },
    current: () => record,
  };
}

describe('MissionCheckpointService — reviewing a checkpoint', () => {
  it('AC-3: dispatches the task buildReviewTask builds for the plan and the checkpoint range', async () => {
    const h = harness();
    await h.tick();
    const [actor, project, dto, opts] = h.fleetJobs.dispatch.mock.calls[0];
    expect(dto.agent.task).toBe(buildReviewTask({
      missionName: 'demo', planPath: 'docs/plan.md', baseSha: 'mb1', headSha: 'head1', changes: CHANGES,
    }));
    expect(actor).toBe('u1');
    expect(project).toBe('p1');
    expect(dto).toMatchObject({
      repoId: 'r1', command: 'AGENT', ref: 'head1', feature: 'mission-demo', bashMode: 'raw', maxCostUsd: 5,
    });
    expect(dto.agent).toMatchObject({ name: 'koda-job-review', model: 'x/reviewer', timeoutSec: 1800 });
    expect(opts).toMatchObject({
      auditKey: 'system.mission.advance', missionReview: { missionId: 'm1', key: 'cp1:1' },
    });
    expect(h.checkpoints[0].reviewJobId).toBe('d1');
  });

  it('AC-4: stores the findings of a readable verdict and reviewed true', async () => {
    const h = harness({}, { reviewJobId: 'j1' }, [
      reviewJob({ agentResult: completed(verdict({ findings: [MINOR] })) }),
    ]);
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({ reviewed: true, findings: [MINOR_FINDING], outcome: null });
    expect(h.repo.updateCheckpoint).toHaveBeenCalledWith('cp1', { findings: [MINOR_FINDING], reviewed: true },
      { reviewed: false, reviewAttempt: 1, reviewJobId: 'j1' });
  });

  it('US-004 AC-13: a dispatched review uses the mission review model after the approved change', async () => {
    const h = harness({ reviewModel: 'provider/approved-reviewer' });

    await h.tick();

    expect(h.fleetJobs.dispatch.mock.calls[0][2].agent.model).toBe('provider/approved-reviewer');
  });

  it('AC-14: dispatches using the cap re-read after it is raised between the engine read and stopAtCap', async () => {
    const h = harness({ costCapUsd: '5.0000', spentUsd: '1.2500' });
    h.repo.lockById.mockImplementationOnce(async () => missionRecord({ costCapUsd: '5.0000', spentUsd: '1.2500' }));
    h.repo.lockById.mockImplementationOnce(async () => {
      h.set({ costCapUsd: '20.0000', spentUsd: '1.2500' });
      return h.current();
    });

    await h.tick();

    expect(h.fleetJobs.dispatch).toHaveBeenCalledTimes(1);
    expect(h.fleetJobs.dispatch.mock.calls[0][2]).toMatchObject({ maxCostUsd: 18.75 });
  });

  it('AC-5: pauses the mission with budget instead of dispatching the review at the cap', async () => {
    const h = harness({ spentUsd: '5.0000' });
    await h.tick();
    expect(h.fleetJobs.dispatch).not.toHaveBeenCalled();
    expect(h.checkpoints[0]).toMatchObject({ reviewJobId: null, outcome: null });
    expect(h.mission()).toMatchObject({ state: 'PAUSED', stopReason: 'budget' });
  });

  it('AC-6: pauses the mission when the review dispatch rejects with BudgetPausedException', async () => {
    const h = harness();
    h.fleetJobs.dispatch.mockRejectedValueOnce(
      new BudgetPausedException({ id: 'b1', scopeType: 'project', scopeId: 'p1', scopeKey: 'project:p1' }),
    );
    await h.tick();
    expect(h.mission()).toMatchObject({
      state: 'PAUSED', stopReason: null, stopDetail: 'refused by budget rule b1 (project:p1)',
    });
    expect(h.checkpoints[0].reviewJobId).toBeNull();
  });

  it('AC-7: stores the existing job as reviewJobId when the dispatch rejects with DuplicateMissionReviewError', async () => {
    const h = harness({}, {}, [reviewJob({ id: 'j9', missionReviewKey: 'cp1:1', state: 'QUEUED', agentResult: null })]);
    // Another pass creates j9 between the initial lookup and dispatch.
    h.repo.reviewJobId.mockResolvedValueOnce(null);
    h.fleetJobs.dispatch.mockRejectedValueOnce(new DuplicateMissionReviewError());
    await h.tick();
    expect(h.fleetJobs.dispatch).toHaveBeenCalledTimes(1);
    expect(h.checkpoints[0].reviewJobId).toBe('j9');
    expect(h.checkpoints[0].reviewAttempt).toBe(1);
  });

  it('AC-8: dispatches the key cp1:2 after a completed review job whose verdict is unreadable', async () => {
    const h = harness({}, { reviewJobId: 'j1' }, [reviewJob({ agentResult: completed('no block here') })]);
    await h.tick();
    expect(h.fleetJobs.dispatch).toHaveBeenCalledTimes(1);
    expect(h.fleetJobs.dispatch.mock.calls[0][3].missionReview).toEqual({ missionId: 'm1', key: 'cp1:2' });
    expect(h.checkpoints[0]).toMatchObject({ reviewAttempt: 2, reviewJobId: 'd1', reviewed: false, outcome: null });
  });

  it('AC-9: dispatches the key cp1:2 after a failed review job', async () => {
    const h = harness({}, { reviewJobId: 'j1' }, [reviewJob({ state: 'FAILED', agentResult: null })]);
    await h.tick();
    expect(h.fleetJobs.dispatch).toHaveBeenCalledTimes(1);
    expect(h.fleetJobs.dispatch.mock.calls[0][3].missionReview).toEqual({ missionId: 'm1', key: 'cp1:2' });
    expect(h.checkpoints[0]).toMatchObject({ reviewAttempt: 2, outcome: null });
  });

  it('AC-10: ends the checkpoint failed with review unreadable when the second review job is unreadable', async () => {
    const h = harness({}, { reviewAttempt: 2, reviewJobId: 'j2' }, [
      reviewJob({ id: 'j2', missionReviewKey: 'cp1:2', agentResult: completed('no block here') }),
    ]);
    await h.tick();
    expect(h.fleetJobs.dispatch).not.toHaveBeenCalled();
    expect(h.checkpoints[0]).toMatchObject({
      outcome: 'failed', detail: 'review unreadable', finishedAt: NOW, reviewed: false,
    });
    expect(h.mission()).toMatchObject({
      state: 'PAUSED', stopReason: 'checkpoint_failed', stopDetail: 'review unreadable',
    });
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({
      key: 'system.mission.advance', resourceType: 'mission', resourceId: 'm1',
    }));
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'mission.checkpoint_finished', entityType: 'mission', entityId: 'm1',
      payload: expect.objectContaining({ missionId: 'm1', checkpoint: 1, outcome: 'failed' }),
    }));
  });

  it('AC-11: ends the checkpoint failed with review job failed when the second review job failed', async () => {
    const h = harness({}, { reviewAttempt: 2, reviewJobId: 'j2' }, [
      reviewJob({ id: 'j2', missionReviewKey: 'cp1:2', state: 'FAILED', agentResult: null }),
    ]);
    await h.tick();
    expect(h.fleetJobs.dispatch).not.toHaveBeenCalled();
    expect(h.checkpoints[0]).toMatchObject({
      outcome: 'failed', detail: 'review job failed', finishedAt: NOW,
    });
    expect(h.mission()).toMatchObject({
      state: 'PAUSED', stopReason: 'checkpoint_failed', stopDetail: 'review job failed',
    });
  });

  it('AC-12: ends the checkpoint failed with review cancelled when a person cancelled the review job', async () => {
    const h = harness({}, { reviewJobId: 'j1' }, [
      reviewJob({ state: 'CANCELLED', cancelRequestedById: 'u2', cancelReason: null, agentResult: null }),
    ]);
    await h.tick();
    expect(h.fleetJobs.dispatch).not.toHaveBeenCalled();
    expect(h.checkpoints[0]).toMatchObject({
      outcome: 'failed', detail: 'review cancelled', finishedAt: NOW,
    });
    expect(h.mission()).toMatchObject({
      state: 'PAUSED', stopReason: 'checkpoint_failed', stopDetail: 'review cancelled',
    });
  });

  it('AC-13: stores no verdict for a mission that is paused when the review job ends', async () => {
    const h = harness({ state: 'PAUSED' }, { reviewJobId: 'j1' }, [
      reviewJob({ agentResult: completed(verdict({ findings: [MINOR] })) }),
    ]);
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({ reviewed: false, findings: [] });
    expect(h.repo.updateCheckpoint).not.toHaveBeenCalled();
    expect(h.fleetJobs.dispatch).not.toHaveBeenCalled();
    // The same state with the mission running stores it next (AC-14): this test covers the review path.
    h.set({ state: 'RUNNING' });
    await h.tick(at(60));
    expect(h.checkpoints[0]).toMatchObject({ reviewed: true, findings: [MINOR_FINDING] });
  });

  it('AC-14: stores the verdict of that job after the mission is resumed', async () => {
    const h = harness({ state: 'PAUSED' }, { reviewJobId: 'j1' }, [
      reviewJob({ agentResult: completed(verdict({ findings: [MINOR] })) }),
    ]);
    await h.tick();
    h.set({ state: 'RUNNING' });
    await h.tick(at(60));
    expect(h.checkpoints[0]).toMatchObject({ reviewed: true, findings: [MINOR_FINDING], outcome: null });
    expect(h.repo.updateCheckpoint).toHaveBeenCalledWith('cp1', { findings: [MINOR_FINDING], reviewed: true },
      { reviewed: false, reviewAttempt: 1, reviewJobId: 'j1' });
  });

  it('leaves the verdict unstored when the mission pauses while its review job is read', async () => {
    const job = reviewJob({ agentResult: completed(verdict({ findings: [MINOR] })) });
    const h = harness({}, { reviewJobId: 'j1' }, [job]);
    h.jobRows.findById.mockImplementationOnce(async () => {
      h.set({ state: 'PAUSED' });
      return job;
    });
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({ reviewed: false, findings: [] });
    // A resume stores it.
    h.set({ state: 'RUNNING' });
    await h.tick(at(60));
    expect(h.checkpoints[0]).toMatchObject({ reviewed: true, findings: [MINOR_FINDING] });
  });

  it('dispatches no other job while the review job is live', async () => {
    const h = harness({}, { reviewJobId: 'j1' }, [reviewJob({ state: 'RUNNING', agentResult: null })]);
    await h.tick();
    await h.tick(at(60));
    expect(h.fleetJobs.dispatch).not.toHaveBeenCalled();
    expect(h.checkpoints[0]).toMatchObject({ reviewAttempt: 1, reviewJobId: 'j1', outcome: null });
  });

  it('does nothing for a checkpoint that is already reviewed', async () => {
    // Its CI was read a moment ago, so no read of it is due yet (US-013 reads it once a minute).
    const h = harness({}, { reviewJobId: 'j1', reviewed: true, findings: [MINOR_FINDING], ciReadAt: NOW }, [reviewJob()]);
    await h.tick();
    expect(h.fleetJobs.dispatch).not.toHaveBeenCalled();
    expect(h.repo.updateCheckpoint).not.toHaveBeenCalled();
  });

  it('treats a cancel the mission stop issued as no person\'s cancel', async () => {
    const h = harness({}, { reviewJobId: 'j1' }, [
      reviewJob({ state: 'CANCELLED', cancelRequestedById: 'u1', cancelReason: 'mission stopped', agentResult: null }),
    ]);
    await h.tick();
    expect(h.fleetJobs.dispatch.mock.calls[0][3].missionReview).toEqual({ missionId: 'm1', key: 'cp1:2' });
    expect(h.checkpoints[0].outcome).toBeNull();
  });

  it('does nothing when the review job row is gone', async () => {
    const h = harness({}, { reviewJobId: 'missing' }, []);
    await h.tick();
    expect(h.repo.updateCheckpoint).not.toHaveBeenCalled();
    expect(h.fleetJobs.dispatch).not.toHaveBeenCalled();
  });

  it('adopts the job of its key at the cap instead of stopping the mission for budget', async () => {
    const h = harness({ spentUsd: '5.0000' }, {}, [
      reviewJob({ id: 'j1', missionReviewKey: 'cp1:1', agentResult: completed(verdict({ findings: [MINOR] })) }),
    ]);
    await h.tick();
    expect(h.mission()).toMatchObject({ state: 'RUNNING', stopReason: null });
    expect(h.fleetJobs.dispatch).not.toHaveBeenCalled();
    expect(h.checkpoints[0]).toMatchObject({ reviewJobId: 'j1', outcome: null });
    // The next pass judges the review that was already paid for, and ends the checkpoint by its verdict.
    await h.tick(at(60));
    expect(h.checkpoints[0]).toMatchObject({ reviewed: true, findings: [MINOR_FINDING], outcome: null });
  });

  it('stores no verdict of an attempt one job once the checkpoint has advanced to attempt two', async () => {
    const h = harness({}, { reviewAttempt: 2, reviewJobId: 'j2' }, [
      reviewJob({ id: 'j1', missionReviewKey: 'cp1:1', agentResult: completed(verdict({ findings: [MINOR] })) }),
      reviewJob({ id: 'j2', missionReviewKey: 'cp1:2', state: 'RUNNING', agentResult: null }),
    ]);
    const stale = { ...h.checkpoints[0], reviewAttempt: 1, reviewJobId: 'j1' };
    await h.checkpointer.advance(h.mission(), stale, NOW);
    expect(h.checkpoints[0]).toMatchObject({ reviewAttempt: 2, reviewJobId: 'j2', reviewed: false, findings: [] });
    expect(h.fleetJobs.dispatch).not.toHaveBeenCalled();
  });

  it('does not advance a checkpoint that has moved on to attempt two after judging attempt one', async () => {
    const h = harness({}, { reviewAttempt: 2, reviewJobId: 'j2' }, [
      reviewJob({ id: 'j1', missionReviewKey: 'cp1:1', state: 'FAILED', agentResult: null }),
      reviewJob({ id: 'j2', missionReviewKey: 'cp1:2', state: 'RUNNING', agentResult: null }),
    ]);
    const stale = { ...h.checkpoints[0], reviewAttempt: 1, reviewJobId: 'j1' };
    await h.checkpointer.advance(h.mission(), stale, NOW);
    expect(h.checkpoints[0]).toMatchObject({ reviewAttempt: 2, reviewJobId: 'j2', outcome: null });
    expect(h.fleetJobs.dispatch).not.toHaveBeenCalled();
  });

  it('attaches no attempt one job to a checkpoint that has moved on to attempt two', async () => {
    const h = harness({}, { reviewAttempt: 2, reviewJobId: null }, [
      reviewJob({ id: 'j1', missionReviewKey: 'cp1:1', state: 'FAILED', agentResult: null }),
      reviewJob({ id: 'j2', missionReviewKey: 'cp1:2', state: 'RUNNING', agentResult: null }),
    ]);
    const stale = { ...h.checkpoints[0], reviewAttempt: 1, reviewJobId: null };
    await h.checkpointer.advance(h.mission(), stale, NOW);
    expect(h.checkpoints[0]).toMatchObject({ reviewAttempt: 2, reviewJobId: null });
    expect(h.fleetJobs.dispatch).not.toHaveBeenCalled();
  });
});
