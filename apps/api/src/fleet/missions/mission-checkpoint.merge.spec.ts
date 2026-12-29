import { RepoCheckException, type RepoCheckReason } from '../git-broker/repo-check.exception';
import type { FleetJobRecord } from '../jobs/domain/fleet-job.domain';
import type {
  CheckpointFinding, CheckpointPatch, CheckpointRecord, CheckpointUpdateOptions, MissionRecord,
} from './domain/mission.domain';
import { MissionAdvanceService } from './mission-advance.service';
import { MissionCheckpointService } from './mission-checkpoint.service';
import type { MergeAttempt } from './mission-merge.service';
import { MissionTicker } from './mission.ticker';

const NOW = new Date('2026-12-28T00:00:00Z');
const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

/** A mission that may merge its checkpoints: the merge step is what this file is about. */
const missionRecord = (over: Partial<MissionRecord> = {}): MissionRecord => ({
  id: 'm1', projectId: 'p1', repoId: 'r1', name: 'demo', branch: 'mission/demo', planPath: 'docs/plan.md', planThreadId: null, planThreadVersion: null, planSha256: null, planBaseSha: null, branchReadyAt: null,
  model: 'x/y', reviewModel: 'x/reviewer', mergeAllowed: true, costCapUsd: '5.0000', maxPhases: 50, phaseTimeoutSec: 3600,
  protectedPaths: ['.gitlab/**'], state: 'RUNNING', stopReason: null, stopDetail: null, spentUsd: '0.0000',
  createdByType: 'USER', createdById: 'u1', approvalRequestId: 'a1', ...over,
});

const CHANGES = [{ id: 'C1', kind: 'deleted_test' as const, path: 'src/a.spec.ts' }];
const MINOR_FINDING: CheckpointFinding = { severity: 'minor', source: 'review', text: 'src/b.ts: a nit' };
const REVIEW_MAJOR: CheckpointFinding = { severity: 'major', source: 'review', text: 'src/a.ts: too clever' };

/** A reviewed, prepared checkpoint: its review is done and the CI is what is left. */
const reviewed = (over: Partial<CheckpointRecord> = {}): CheckpointRecord => ({
  id: 'cp1', missionId: 'm1', number: 1, phaseNumber: 5,
  headSha: 'head1', baseSha: 'mb1', prNumber: 7, prUrl: 'https://github.com/o/r/pull/7',
  changes: CHANGES, violations: [], reviewAttempt: 1, reviewJobId: 'j1', reviewed: true, findings: [],
  ciState: null, preparedAt: NOW, ciReadAt: null, waitSince: null, outcome: null, detail: null,
  createdAt: NOW, finishedAt: null, mergeOutcome: null, mergeSha: null, ...over,
});

/** The same checkpoint once its CI is settled and the merge step has taken it over. */
const MERGE_STEP = { ciState: 'green' as const };

type CiAnswer = { state: 'none' | 'pending' | 'green' | 'red'; failed: string[] };

function harness(start: Partial<MissionRecord> = {}, checkpoint: Partial<CheckpointRecord> = {}) {
  let record = missionRecord(start);
  const checkpoints: CheckpointRecord[] = [reviewed(checkpoint)];
  const keys = new Set(['fleet.mission.create']);

  const repo = {
    findById: async () => record,
    lockById: async () => record,
    listAdvanceable: vi.fn(async (): Promise<MissionRecord[]> => [record]),
    listUnapproved: vi.fn(async (): Promise<{ id: string }[]> => []),
    listOrphanedJobs: vi.fn(async (): Promise<object[]> => []),
    phases: async () => [],
    checkpoints: async (_missionId: string) => checkpoints.map((candidate) => ({ ...candidate })),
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
  };

  const jobRows = { findById: async (_id: string): Promise<FleetJobRecord | null> => null };

  const fleetJobs = {
    dispatch: vi.fn(async (): Promise<{ job: { id: string } }> => { throw new Error('no job is dispatched here'); }),
    cancelForMissionStop: vi.fn(async () => ({ cancelled: [], requested: [], live: [], wake: [] })),
    publishCancellation: vi.fn(),
  };

  const forge = {
    mintReviewToken: vi.fn(async () => ({ token: 'review-token', expiresAt: at(3600) })),
    readCommitCi: vi.fn(async (): Promise<CiAnswer> => ({ state: 'pending', failed: [] })),
  };

  const repos = {
    findReviewRepo: vi.fn(async () => ({
      id: 'r1', projectId: 'p1', owner: 'o', name: 'r', defaultBranch: 'main', githubInstallationId: 42n,
      provider: 'github',
    })),
  };

  /** The merge attempt of the merge step: `held` unless a case says what the forge answers. */
  const merger = {
    attempt: vi.fn(async (): Promise<MergeAttempt> => ({ kind: 'held' })),
  };

  const audit = { record: vi.fn(async () => undefined) };
  const activity = { record: vi.fn(async () => undefined) };
  const tx = { run: vi.fn(async <T>(fn: () => Promise<T>) => await fn()) };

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
    repo, forge, repos, merger, audit, activity, tx, checkpoints, engine, checkpointer,
    tick: (when = NOW) => ticker.tick(when),
    mission: () => record,
    set: (over: Partial<MissionRecord>) => { record = { ...record, ...over }; },
    failForge: (reason: RepoCheckReason) => new RepoCheckException(reason),
  };
}

/** The updates that carry an outcome: an ending is one of them, whatever the claim wrote before it. */
const endings = (h: ReturnType<typeof harness>) =>
  h.repo.updateCheckpoint.mock.calls.filter(([, patch]) => patch.outcome !== undefined);

describe('MissionCheckpointService — the merge step of a checkpoint', () => {
  it('AC-1: keeps a clean checkpoint open with ciState green when its CI is green and the mission may merge', async () => {
    const h = harness({}, { findings: [MINOR_FINDING], waitSince: at(-120), ciReadAt: at(-90) });
    h.forge.readCommitCi.mockResolvedValue({ state: 'green', failed: [] });
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({
      outcome: null, ciState: 'green', findings: [MINOR_FINDING], ciReadAt: null, waitSince: null, finishedAt: null,
    });
    expect(endings(h)).toEqual([]);
    expect(h.repo.updateCheckpoint).toHaveBeenCalledWith('cp1', {
      ciState: 'green', findings: [MINOR_FINDING], ciReadAt: null, waitSince: null,
    }, { reviewed: true, ciStateNull: true });
    expect(h.merger.attempt).not.toHaveBeenCalled();
  });

  it('AC-2: ends the checkpoint clean with mergeOutcome null when the mission may not merge', async () => {
    const h = harness({ mergeAllowed: false });
    h.forge.readCommitCi.mockResolvedValue({ state: 'green', failed: [] });
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({
      outcome: 'clean', ciState: 'green', mergeOutcome: null, detail: null, finishedAt: NOW,
    });
    expect(endings(h)).toHaveLength(1);
    expect(endings(h)[0][1]).not.toHaveProperty('mergeOutcome');
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'mission.checkpoint_finished',
      payload: { missionId: 'm1', checkpoint: 1, outcome: 'clean', merge: null },
    }));
    expect(h.merger.attempt).not.toHaveBeenCalled();
  });

  it('AC-3: blocks a clean checkpoint whose CI settled as none, because none never leads to a merge', async () => {
    const h = harness({}, { preparedAt: at(-30 * 60) });
    h.forge.readCommitCi.mockResolvedValue({ state: 'none', failed: [] });
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({
      outcome: 'clean', ciState: 'none', mergeOutcome: 'blocked', detail: 'no CI for the reviewed commit',
      finishedAt: NOW,
    });
    expect(h.merger.attempt).not.toHaveBeenCalled();
    expect(h.mission().state).toBe('RUNNING');
  });

  it('AC-4: ends a checkpoint with a major finding as findings without attempting a merge', async () => {
    const h = harness({}, { findings: [MINOR_FINDING, REVIEW_MAJOR] });
    h.forge.readCommitCi.mockResolvedValue({ state: 'green', failed: [] });
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({ outcome: 'findings', ciState: 'green', mergeOutcome: null });
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'mission.checkpoint_finished',
      payload: { missionId: 'm1', checkpoint: 1, outcome: 'findings', merge: null },
    }));
    expect(h.merger.attempt).not.toHaveBeenCalled();
  });

  it('AC-5: ends a checkpoint in the merge step clean with the merge commit the attempt answers', async () => {
    const h = harness({}, MERGE_STEP);
    h.merger.attempt.mockResolvedValue({ kind: 'merged', sha: 'merge1' });
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({
      outcome: 'clean', mergeOutcome: 'merged', mergeSha: 'merge1', detail: null, finishedAt: NOW, ciState: 'green',
    });
    expect(h.merger.attempt).toHaveBeenCalledWith(h.mission(), expect.objectContaining({ id: 'cp1', ciState: 'green' }));
    expect(h.repo.updateCheckpoint).toHaveBeenCalledWith('cp1', expect.objectContaining({
      outcome: 'clean', mergeOutcome: 'merged', mergeSha: 'merge1', detail: null,
    }), { reviewed: true });
    expect(h.mission().state).toBe('RUNNING');
  });

  it('AC-6: a merged end records the activity mission.merged with the checkpoint, pull request and commit', async () => {
    const h = harness({}, MERGE_STEP);
    h.merger.attempt.mockResolvedValue({ kind: 'merged', sha: 'merge1' });
    await h.tick();
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'mission.merged', entityType: 'mission', entityId: 'm1',
      payload: { missionId: 'm1', checkpoint: 1, prNumber: 7, mergeSha: 'merge1' },
    }));
  });

  it('AC-7: ends a checkpoint in the merge step blocked with the reason, and says so in checkpoint_finished', async () => {
    const h = harness({}, MERGE_STEP);
    h.merger.attempt.mockResolvedValue({ kind: 'blocked', reason: 'the default branch is not protected' });
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({
      outcome: 'clean', mergeOutcome: 'blocked', detail: 'the default branch is not protected', finishedAt: NOW,
    });
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'mission.checkpoint_finished',
      payload: { missionId: 'm1', checkpoint: 1, outcome: 'clean', merge: 'blocked' },
    }));
    expect(h.mission().state).toBe('RUNNING');
  });

  it('AC-8: attempts the merge once within 60 seconds for a checkpoint whose attempt answers retry', async () => {
    const h = harness({}, MERGE_STEP);
    h.merger.attempt.mockResolvedValue({ kind: 'retry', reason: 'CI is still running' });
    await h.tick(NOW);
    await h.tick(at(30));
    expect(h.merger.attempt).toHaveBeenCalledTimes(1);
    expect(h.checkpoints[0]).toMatchObject({
      outcome: null, detail: null, ciState: 'green', ciReadAt: NOW, waitSince: NOW,
    });
    expect(h.mission().state).toBe('RUNNING');
  });

  it('AC-9: blocks the checkpoint on the retry reason ten minutes after its wait began', async () => {
    const h = harness({}, { ciState: 'green', waitSince: at(-600), ciReadAt: at(-90) });
    h.merger.attempt.mockResolvedValue({ kind: 'retry', reason: 'CI is still running' });
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({
      outcome: 'clean', mergeOutcome: 'blocked', detail: 'CI is still running', finishedAt: NOW,
    });
    expect(h.mission().state).toBe('RUNNING');
  });

  it('keeps waiting one second before the ten minutes of retries have passed', async () => {
    const h = harness({}, { ciState: 'green', waitSince: at(-599), ciReadAt: at(-90) });
    h.merger.attempt.mockResolvedValue({ kind: 'retry', reason: 'CI is still running' });
    await h.tick();
    expect(h.merger.attempt).toHaveBeenCalledTimes(1);
    expect(h.checkpoints[0]).toMatchObject({ outcome: null, mergeOutcome: null, waitSince: at(-599), ciReadAt: NOW });
    expect(endings(h)).toEqual([]);
  });

  it('gives a mission resumed after a pause one attempt before the retry blocks it', async () => {
    const h = harness({}, { ciState: 'green', waitSince: at(-3600), ciReadAt: at(-120) });
    h.merger.attempt.mockResolvedValue({ kind: 'retry', reason: 'branch protection could not be read' });
    await h.tick();
    expect(h.merger.attempt).toHaveBeenCalledTimes(1);
    expect(h.checkpoints[0]).toMatchObject({
      outcome: 'clean', mergeOutcome: 'blocked', detail: 'branch protection could not be read',
    });
  });

  it('AC-10: records a merged end for a mission a person stopped while the attempt ran, and leaves it stopped', async () => {
    const h = harness({}, MERGE_STEP);
    h.merger.attempt.mockImplementation(async () => {
      h.set({ state: 'STOPPED', stopReason: 'stopped_by_person' });
      return { kind: 'merged', sha: 'merge1' };
    });
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({ outcome: 'clean', mergeOutcome: 'merged', mergeSha: 'merge1' });
    expect(h.mission()).toMatchObject({ state: 'STOPPED', stopReason: 'stopped_by_person' });
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'mission.merged', payload: expect.objectContaining({ mergeSha: 'merge1' }),
    }));
  });

  it('AC-11: a merged end audits the checkpoint with the merge commit, and without one when the forge named none', async () => {
    const withSha = harness({}, MERGE_STEP);
    withSha.merger.attempt.mockResolvedValue({ kind: 'merged', sha: 'merge1' });
    await withSha.tick();
    expect(withSha.audit.record).toHaveBeenCalledWith(expect.objectContaining({
      key: 'system.mission.advance', resourceType: 'mission', resourceId: 'm1', projectId: 'p1',
      summary: 'checkpoint 1 merged as merge1',
    }));

    const withoutSha = harness({}, MERGE_STEP);
    withoutSha.merger.attempt.mockResolvedValue({ kind: 'merged', sha: null });
    await withoutSha.tick();
    expect(withoutSha.checkpoints[0]).toMatchObject({ outcome: 'clean', mergeOutcome: 'merged', mergeSha: null });
    expect(withoutSha.audit.record).toHaveBeenCalledWith(expect.objectContaining({
      key: 'system.mission.advance', resourceType: 'mission', resourceId: 'm1',
      summary: 'checkpoint 1 merged',
    }));
  });

  it('AC-12: writes no outcome for a mission a person paused while the attempt answered blocked', async () => {
    const h = harness({}, MERGE_STEP);
    h.merger.attempt.mockImplementation(async () => {
      h.set({ state: 'PAUSED' });
      return { kind: 'blocked', reason: 'the branch moved after the review' };
    });
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({ outcome: null, mergeOutcome: null, detail: null });
    expect(endings(h)).toEqual([]);
    expect(h.activity.record).not.toHaveBeenCalledWith(expect.objectContaining({
      action: 'mission.checkpoint_finished',
    }));
    expect(h.mission().state).toBe('PAUSED');
  });

  it('AC-13: leaves the checkpoint in the merge step when the attempt rejects, and tries it again a minute later', async () => {
    const h = harness({}, MERGE_STEP);
    h.merger.attempt.mockRejectedValue(h.failForge('provider_unreachable'));
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({ outcome: null, ciState: 'green', finishedAt: null });
    expect(endings(h)).toEqual([]);
    // The claim on the attempt is the only write.
    expect(h.repo.updateCheckpoint).toHaveBeenCalledTimes(1);
    expect(h.repo.updateCheckpoint).toHaveBeenCalledWith('cp1', { ciReadAt: NOW }, { ciReadAtBefore: at(-60) });
    expect(h.mission()).toMatchObject({ state: 'RUNNING', stopReason: null });

    h.merger.attempt.mockResolvedValue({ kind: 'merged', sha: 'merge1' });
    await h.tick(at(60));
    expect(h.checkpoints[0]).toMatchObject({ outcome: 'clean', mergeOutcome: 'merged', mergeSha: 'merge1' });
  });

  it('AC-15: writes no outcome for a stale CI pass on a checkpoint that is already in the merge step', async () => {
    const h = harness({}, { ciState: null });
    const snapshot = (await h.repo.checkpoints('m1'))[0];
    // The row has settled its CI and entered the merge step since this pass took its snapshot.
    h.checkpoints[0].ciState = 'green';
    h.forge.readCommitCi.mockResolvedValue({ state: 'red', failed: ['build'] });
    expect(await h.checkpointer.advance(h.mission(), snapshot, NOW)).toBe('done');
    // The ending of a snapshot whose CI is not settled still demands that the row has not settled one.
    expect(h.repo.updateCheckpoint).toHaveBeenCalledWith('cp1', expect.objectContaining({ outcome: 'findings' }), {
      reviewed: true, ciStateNull: true,
    });
    expect(h.checkpoints[0]).toMatchObject({
      outcome: null, mergeOutcome: null, detail: null, ciState: 'green', findings: [],
    });
    expect(h.merger.attempt).not.toHaveBeenCalled();
  });

  it('does not start the merge retry wait from a delayed CI pass', async () => {
    const h = harness({}, { ciState: null });
    const snapshot = (await h.repo.checkpoints('m1'))[0];
    h.checkpoints[0].ciState = 'green';
    h.forge.readCommitCi.mockResolvedValue({ state: 'pending', failed: [] });
    expect(await h.checkpointer.advance(h.mission(), snapshot, NOW)).toBe('waiting');
    expect(endings(h)).toEqual([]);
    expect(h.checkpoints[0]).toMatchObject({ outcome: null, ciState: 'green', waitSince: null });
  });

  it('writes nothing and answers waiting when the attempt is held', async () => {
    const h = harness({}, MERGE_STEP);
    h.merger.attempt.mockResolvedValue({ kind: 'held' });
    await h.tick();
    expect(endings(h)).toEqual([]);
    expect(h.checkpoints[0]).toMatchObject({ outcome: null, mergeOutcome: null, waitSince: null });
    expect(h.activity.record).not.toHaveBeenCalled();
  });
});
