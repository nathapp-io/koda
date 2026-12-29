import { RepoCheckException, type RepoCheckReason } from '../git-broker/repo-check.exception';
import type { FleetJobRecord } from '../jobs/domain/fleet-job.domain';
import type {
  CheckpointFinding, CheckpointPatch, CheckpointRecord, CheckpointUpdateOptions, MissionRecord,
} from './domain/mission.domain';
import { MissionAdvanceService } from './mission-advance.service';
import { MissionCheckpointService } from './mission-checkpoint.service';
import { MissionTicker } from './mission.ticker';

const NOW = new Date('2026-12-28T00:00:00Z');
const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

const missionRecord = (over: Partial<MissionRecord> = {}): MissionRecord => ({
  id: 'm1', projectId: 'p1', repoId: 'r1', name: 'demo', branch: 'mission/demo', planPath: 'docs/plan.md', planThreadId: null, planThreadVersion: null, planSha256: null, planBaseSha: null, branchReadyAt: null,
  model: 'x/y', reviewModel: 'x/reviewer', mergeAllowed: false, costCapUsd: '5.0000', maxPhases: 50, phaseTimeoutSec: 3600,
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
    repo, forge, repos, audit, activity, tx, checkpoints, engine, checkpointer,
    tick: (when = NOW) => ticker.tick(when),
    mission: () => record,
    set: (over: Partial<MissionRecord>) => { record = { ...record, ...over }; },
    failForge: (reason: RepoCheckReason) => new RepoCheckException(reason),
  };
}

/** The updates that carry an outcome: an ending is one of them, whatever the claim wrote before it. */
const endings = (h: ReturnType<typeof harness>) =>
  h.repo.updateCheckpoint.mock.calls.filter(([, patch]) => patch.outcome !== undefined);

describe('MissionCheckpointService — the CI and the end of a checkpoint', () => {
  it('AC-1: reads the CI once within 60 seconds for a reviewed checkpoint whose CI is pending', async () => {
    const h = harness();
    await h.tick(NOW);
    await h.tick(at(30));
    await h.tick(at(59));
    expect(h.forge.readCommitCi).toHaveBeenCalledTimes(1);
    expect(h.forge.readCommitCi).toHaveBeenCalledWith('review-token', 'o', 'r', 'head1');
    expect(h.checkpoints[0]).toMatchObject({ outcome: null, ciState: null, ciReadAt: NOW, waitSince: NOW });
  });

  it('AC-1: asks the forge once when two passes hold the same checkpoint snapshot', async () => {
    const h = harness();
    const snapshot = (await h.repo.checkpoints('m1'))[0];
    let reads = 0;
    let release: () => void = () => undefined;
    const parked = new Promise<void>((resolve) => { release = resolve; });
    h.forge.readCommitCi.mockImplementation(async () => {
      reads += 1;
      await parked;
      return { state: 'pending', failed: [] };
    });

    const first = h.checkpointer.advance(h.mission(), snapshot, NOW);
    await vi.waitFor(() => expect(reads).toBe(1));
    // The second pass took its snapshot before the first reserved the read of the CI.
    const second = h.checkpointer.advance(h.mission(), snapshot, at(1));
    release();
    await first;

    expect(await second).toBe('waiting');
    expect(h.forge.readCommitCi).toHaveBeenCalledTimes(1);
    expect(h.checkpoints[0]).toMatchObject({ outcome: null, ciReadAt: NOW, waitSince: NOW });
  });

  it('reads the CI again a minute after the last read', async () => {
    const h = harness();
    await h.tick(NOW);
    await h.tick(at(60));
    expect(h.forge.readCommitCi).toHaveBeenCalledTimes(2);
    expect(h.checkpoints[0]).toMatchObject({ ciReadAt: at(60), waitSince: NOW });
  });

  it('answers waiting while the CI read is not due, so the ticker keeps its failure count', async () => {
    const h = harness({}, { ciReadAt: at(-30) });
    expect(await h.engine.advance('m1', NOW)).toBe('waiting');
    expect(h.forge.readCommitCi).not.toHaveBeenCalled();
    expect(h.repo.updateCheckpoint).not.toHaveBeenCalled();
  });

  it('AC-2: leaves the checkpoint open when CI is none 29 minutes after preparedAt', async () => {
    const h = harness({}, { preparedAt: at(-29 * 60) });
    h.forge.readCommitCi.mockResolvedValue({ state: 'none', failed: [] });
    expect(await h.engine.advance('m1', NOW)).toBe('waiting');
    expect(h.checkpoints[0]).toMatchObject({ outcome: null, ciState: null, ciReadAt: NOW });
  });

  it('AC-3: ends the checkpoint clean with ciState none 30 minutes after preparedAt', async () => {
    const h = harness({}, { preparedAt: at(-30 * 60) });
    h.forge.readCommitCi.mockResolvedValue({ state: 'none', failed: [] });
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({
      outcome: 'clean', ciState: 'none', findings: [], detail: null, finishedAt: NOW,
    });
    expect(endings(h)).toHaveLength(1);
    expect(h.repo.updateCheckpoint).toHaveBeenCalledWith('cp1', expect.objectContaining({
      outcome: 'clean', ciState: 'none', finishedAt: NOW,
    }), { reviewed: true, ciStateNull: true });
  });

  it('AC-4: ends the checkpoint failed with ci did not finish two hours after the first read of CI', async () => {
    const h = harness({}, { waitSince: at(-2 * 3600), ciReadAt: at(-120) });
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({
      outcome: 'failed', detail: 'ci did not finish', ciState: null, finishedAt: NOW,
    });
    expect(h.mission()).toMatchObject({
      state: 'PAUSED', stopReason: 'checkpoint_failed', stopDetail: 'ci did not finish',
    });
  });

  it('starts the two-hour wait on a first read that answers none, so pending later ends it', async () => {
    const h = harness({}, { preparedAt: NOW });
    h.forge.readCommitCi.mockResolvedValue({ state: 'none', failed: [] });
    await h.tick(NOW);
    expect(h.checkpoints[0]).toMatchObject({ outcome: null, waitSince: NOW, ciReadAt: NOW });
    expect(h.mission().state).toBe('RUNNING');
    h.forge.readCommitCi.mockResolvedValue({ state: 'pending', failed: [] });
    await h.tick(at(2 * 3600));
    expect(h.checkpoints[0]).toMatchObject({ outcome: 'failed', detail: 'ci did not finish', finishedAt: at(2 * 3600) });
    expect(h.mission()).toMatchObject({
      state: 'PAUSED', stopReason: 'checkpoint_failed', stopDetail: 'ci did not finish',
    });
  });

  it('keeps waiting one second before two hours have passed since the first read of CI', async () => {
    const h = harness({}, { waitSince: at(-2 * 3600 + 1), ciReadAt: at(-120) });
    await h.tick();
    expect(h.forge.readCommitCi).toHaveBeenCalledTimes(1);
    expect(h.checkpoints[0]).toMatchObject({ outcome: null, waitSince: at(-2 * 3600 + 1), ciReadAt: NOW });
    expect(h.mission().state).toBe('RUNNING');
  });

  it('AC-5: leaves the checkpoint open when the first read of CI answers pending three hours after createdAt', async () => {
    const h = harness({}, { createdAt: at(-3 * 3600), preparedAt: at(-3 * 3600 + 120) });
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({ outcome: null, ciState: null, waitSince: NOW, ciReadAt: NOW });
    expect(h.mission().state).toBe('RUNNING');
  });

  it('AC-6: ends the checkpoint clean when CI is green and the only finding is a minor', async () => {
    const h = harness({}, { findings: [MINOR_FINDING] });
    h.forge.readCommitCi.mockResolvedValue({ state: 'green', failed: [] });
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({
      outcome: 'clean', ciState: 'green', findings: [MINOR_FINDING], finishedAt: NOW,
    });
    expect(endings(h)).toHaveLength(1);
    expect(h.repo.updateCheckpoint).toHaveBeenCalledWith('cp1', expect.objectContaining({
      outcome: 'clean', findings: [MINOR_FINDING], ciState: 'green', finishedAt: NOW,
    }), { reviewed: true, ciStateNull: true });
  });

  it('AC-7: ends the checkpoint findings with a major of source ci that names the failed check', async () => {
    const h = harness({}, { findings: [REVIEW_MAJOR] });
    h.forge.readCommitCi.mockResolvedValue({ state: 'red', failed: ['build', 'test'] });
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({ outcome: 'findings', ciState: 'red', finishedAt: NOW });
    expect(h.checkpoints[0].findings).toEqual([
      REVIEW_MAJOR,
      { severity: 'major', source: 'ci', text: expect.stringContaining('build, test') },
    ]);
    expect(h.mission().state).toBe('RUNNING');
  });

  it('AC-8: ends the checkpoint findings with a blocker of source protected for an entry of violations', async () => {
    const h = harness({}, { violations: ['.gitlab/ci.yml', 'docs/adr/**'] });
    h.forge.readCommitCi.mockResolvedValue({ state: 'green', failed: [] });
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({ outcome: 'findings', ciState: 'green', finishedAt: NOW });
    expect(h.checkpoints[0].findings).toEqual([
      { severity: 'blocker', source: 'protected', text: expect.stringContaining('.gitlab/ci.yml') },
      { severity: 'blocker', source: 'protected', text: expect.stringContaining('docs/adr/**') },
    ]);
    expect(h.checkpoints[0].findings[0].text).toContain("default branch's version");
  });

  it('AC-9: the end of a checkpoint records the activity mission.checkpoint_finished with its outcome', async () => {
    const h = harness();
    h.forge.readCommitCi.mockResolvedValue({ state: 'green', failed: [] });
    await h.tick();
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'mission.checkpoint_finished', entityType: 'mission', entityId: 'm1',
      payload: expect.objectContaining({ missionId: 'm1', checkpoint: 1, outcome: 'clean' }),
    }));
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({
      key: 'system.mission.advance', resourceType: 'mission', resourceId: 'm1',
    }));
  });

  it('AC-10: ends the checkpoint failed with forge: app_permissions_insufficient when readCommitCi rejects with that reason', async () => {
    const h = harness();
    h.forge.readCommitCi.mockRejectedValue(new RepoCheckException('app_permissions_insufficient'));
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({
      outcome: 'failed', detail: 'forge: app_permissions_insufficient', finishedAt: NOW,
    });
    expect(h.mission()).toMatchObject({
      state: 'PAUSED', stopReason: 'checkpoint_failed', stopDetail: 'forge: app_permissions_insufficient',
    });
  });

  it('AC-11: a mission that is stopped while readCommitCi answers keeps its checkpoint without an outcome', async () => {
    const h = harness();
    h.forge.readCommitCi.mockImplementation(async () => {
      h.set({ state: 'STOPPED', stopReason: 'stopped_by_person' });
      return { state: 'green', failed: [] };
    });
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({ outcome: null, ciState: null });
    expect(endings(h)).toEqual([]);
    // The claim on the read is the only write: the read happened before the stop was seen.
    expect(h.repo.updateCheckpoint).toHaveBeenCalledTimes(1);
    expect(h.repo.updateCheckpoint).toHaveBeenCalledWith('cp1', { ciReadAt: NOW }, { ciReadAtBefore: at(-60) });
    expect(h.mission()).toMatchObject({ state: 'STOPPED', stopReason: 'stopped_by_person' });
  });

  it('writes no wait for a mission that is paused while the CI of a pending read answers', async () => {
    const h = harness();
    h.forge.readCommitCi.mockImplementation(async () => {
      h.set({ state: 'PAUSED' });
      return { state: 'pending', failed: [] };
    });
    await h.tick();
    expect(h.forge.readCommitCi).toHaveBeenCalledTimes(1);
    expect(h.checkpoints[0]).toMatchObject({ outcome: null, ciReadAt: NOW, waitSince: null });
    expect(h.repo.updateCheckpoint).toHaveBeenCalledTimes(1);
    expect(h.repo.updateCheckpoint).toHaveBeenCalledWith('cp1', { ciReadAt: NOW }, { ciReadAtBefore: at(-60) });
  });

  it('raises a forge failure a retry may fix, and leaves the checkpoint open for the next try', async () => {
    const h = harness();
    h.forge.readCommitCi.mockRejectedValue(h.failForge('provider_error'));
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({ outcome: null, ciState: null, ciReadAt: NOW });
    expect(endings(h)).toEqual([]);
    expect(h.mission()).toMatchObject({ state: 'RUNNING', stopReason: null });
    // The forge answering again, the next pass after the interval reads the CI of the same checkpoint.
    h.forge.readCommitCi.mockResolvedValue({ state: 'green', failed: [] });
    await h.tick(at(60));
    expect(h.checkpoints[0]).toMatchObject({ outcome: 'clean', ciState: 'green' });
  });

  it('does not read the CI again within the interval of a read the forge failed', async () => {
    const h = harness();
    h.forge.readCommitCi.mockRejectedValue(h.failForge('provider_error'));
    await h.tick();
    h.forge.readCommitCi.mockResolvedValue({ state: 'green', failed: [] });
    await h.tick(at(30));
    expect(h.forge.readCommitCi).toHaveBeenCalledTimes(1);
    expect(h.checkpoints[0]).toMatchObject({ outcome: null, ciState: null, ciReadAt: NOW });
  });
});
