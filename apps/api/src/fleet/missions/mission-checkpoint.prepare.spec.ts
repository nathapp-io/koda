import type { FleetJobRecord } from '../jobs/domain/fleet-job.domain';
import { RepoCheckException, type RepoCheckReason } from '../git-broker/repo-check.exception';
import type { ForgeChangedFile, ForgeTreeEntry } from '../git-broker/forge-tree';
import type {
  CheckpointPatch, CheckpointRecord, CheckpointUpdateOptions, MissionRecord, PhaseRecord,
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

/** Five green phases, which is what makes a checkpoint due. */
const greenPhases = (): PhaseRecord[] => Array.from({ length: 5 }, (_, index) => ({
  id: `ph${index + 1}-1`, missionId: 'm1', number: index + 1, attempt: 1, jobId: null, outcome: 'green',
  status: 'done', summary: 'built', unverified: [], progressed: true, headSha: `sha${index + 1}`, givenItemIds: [],
}));

const openCheckpoint = (over: Partial<CheckpointRecord> = {}): CheckpointRecord => ({
  id: 'cp1', missionId: 'm1', number: 1, phaseNumber: 5,
  headSha: null, baseSha: null, prNumber: null, prUrl: null, changes: [], violations: [],
  reviewAttempt: 1, reviewJobId: null, reviewed: false, findings: [], ciState: null,
  preparedAt: null, ciReadAt: null, waitSince: null, outcome: null, detail: null, createdAt: NOW, finishedAt: null,
  mergeOutcome: null, mergeSha: null, ...over,
});

const CHANGED_FILES: ForgeChangedFile[] = [
  { path: 'src/a.ts', previousPath: null, status: 'modified', patch: '+const a = 1;' },
  { path: 'src/a.spec.ts', previousPath: null, status: 'removed', patch: null },
];
const PR_URL = 'https://github.com/o/r/pull/7';

function harness(start: Partial<MissionRecord> = {}) {
  let record = missionRecord(start);
  const phases = greenPhases();
  const checkpoints: CheckpointRecord[] = [];
  const keys = new Set(['fleet.mission.create']);
  const access = { exists: true, disabled: false };

  const repo = {
    findById: async () => record,
    lockById: async () => record,
    listAdvanceable: vi.fn(async (): Promise<MissionRecord[]> => [record]),
    listUnapproved: vi.fn(async (): Promise<{ id: string }[]> => []),
    listOrphanedJobs: vi.fn(async (): Promise<object[]> => []),
    phases: async () => phases.map((phase) => ({ ...phase })),
    checkpoints: async () => checkpoints.map((checkpoint) => ({ ...checkpoint })),
    claimCheckpoint: vi.fn(async (missionId: string, number: number, phaseNumber: number) => {
      if (checkpoints.some((checkpoint) => checkpoint.number === number)) return null;
      const claimed = openCheckpoint({ id: `cp${number}`, missionId, number, phaseNumber });
      checkpoints.push(claimed);
      return { ...claimed };
    }),
    updateCheckpoint: vi.fn(async (
      id: string,
      patch: CheckpointPatch,
      options?: CheckpointUpdateOptions,
    ) => {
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
    setState: vi.fn(async (_id: string, from: string[], to: MissionRecord['state'], stop?: { reason: string | null; detail?: string | null }) => {
      if (!from.includes(record.state)) return false;
      record = { ...record, state: to, stopReason: stop?.reason ?? null, stopDetail: stop?.detail ?? null };
      return true;
    }),
    addItems: async () => [],
    items: async () => [],
    undeliveredAnswers: async () => [],
    markDelivered: async () => undefined,
    creatorAccess: async () => access,
    askClosedWithoutApproval: vi.fn(async () => true),
  };

  const fleetJobs = {
    dispatch: vi.fn(async (): Promise<{ job: { id: string } }> => { throw new Error('no phase job is dispatched here'); }),
    cancelForMissionStop: vi.fn(async () => ({ cancelled: [], requested: [], live: [], wake: [] })),
    publishCancellation: vi.fn(),
  };

  const forge = {
    mintReviewToken: vi.fn(async () => ({ token: 'review-token', expiresAt: at(3600) })),
    getBranchHead: vi.fn(async (_token: string, _owner: string, _name: string, branch: string) => (
      branch === 'mission/demo' ? 'head1' : 'base1'
    )),
    compareCommits: vi.fn(async () => ({ mergeBaseSha: 'mb1', aheadBy: 3 })),
    findOpenPullRequest: vi.fn(async (
      _token: string, _owner: string, _name: string, _query: { head: string; base: string },
    ): Promise<{ number: number; url: string; headSha: string } | null> => null),
    createPullRequest: vi.fn(async (
      _token: string, _owner: string, _name: string,
      _input: { title: string; body: string; head: string; base: string },
    ): Promise<{ kind: 'created'; number: number; url: string; headSha: string } | { kind: 'refused' }> => ({
      kind: 'created', number: 7, url: PR_URL, headSha: 'head1',
    })),
    listPullRequestFiles: vi.fn(async () => ({ files: CHANGED_FILES, capped: false })),
    getTree: vi.fn(async (_token: string, _owner: string, _name: string, treeish: string) => ({
      entries: [{ path: '.gitlab/ci.yml', type: 'blob', sha: treeish === 'head1' ? 'new' : 'old', size: 1 }] as ForgeTreeEntry[],
      truncated: false,
    })),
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

  // The review's collaborators: these cases only prepare a checkpoint, so no review job is read or dispatched.
  const jobRows = { findById: async (_id: string): Promise<FleetJobRecord | null> => null };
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
    repo as never, { findById: async (_id: string) => null as FleetJobRecord | null } as never, fleetJobs as never,
    { effectiveKeys: async () => keys } as never, audit as never, activity as never, tx as never, checkpointer,
    { record: vi.fn(async () => undefined), closeOver: vi.fn(async () => 0) } as never,
    { prepare: vi.fn(async () => ({ kind: 'ready' as const })) } as never,
  );
  const ticker = new MissionTicker(repo as never, engine as never, { sweepEnabled: true, missionTickMs: 5000 });

  return {
    repo, repos, forge, fleetJobs, audit, activity, tx, checkpoints, keys, access, checkpointer,
    tick: (when = NOW) => ticker.tick(when),
    mission: () => record,
    set: (over: Partial<MissionRecord>) => { record = { ...record, ...over }; },
    failForge: (reason: RepoCheckReason) => new RepoCheckException(reason),
  };
}

describe('MissionCheckpointService — preparing a checkpoint', () => {
  it('AC-1: claims checkpoint 1 for a running mission whose fifth phase is green', async () => {
    const h = harness();
    await h.tick();
    expect(h.repo.claimCheckpoint).toHaveBeenCalledWith('m1', 1, 5);
    expect(h.checkpoints).toEqual([expect.objectContaining({ number: 1, phaseNumber: 5 })]);
  });

  it('AC-2: a second tick claims no other checkpoint while checkpoint 1 is open', async () => {
    const h = harness();
    await h.tick();
    await h.tick(at(60));
    expect(h.repo.claimCheckpoint).toHaveBeenCalledTimes(1);
    expect(h.checkpoints).toHaveLength(1);
  });

  it('AC-3: stops the mission with creator_lost_access instead of claiming a checkpoint', async () => {
    const h = harness();
    h.keys.clear();
    await h.tick();
    expect(h.mission()).toMatchObject({
      state: 'STOPPED', stopReason: 'creator_lost_access', stopDetail: 'mission creator lost access',
    });
    expect(h.repo.claimCheckpoint).not.toHaveBeenCalled();
    expect(h.checkpoints).toEqual([]);
  });

  it('AC-4: claiming a checkpoint records the activity mission.checkpoint_claimed', async () => {
    const h = harness();
    await h.tick();
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'mission.checkpoint_claimed', entityType: 'mission', entityId: 'm1',
      payload: expect.objectContaining({ missionId: 'm1', checkpoint: 1 }),
    }));
  });

  it('AC-5: opens a pull request from the mission branch to the default branch', async () => {
    const h = harness();
    h.checkpoints.push(openCheckpoint());
    await h.tick();
    expect(h.forge.createPullRequest).toHaveBeenCalledWith('review-token', 'o', 'r', expect.objectContaining({
      title: 'Mission demo', head: 'mission/demo', base: 'main',
    }));
    const body = h.forge.createPullRequest.mock.calls[0][3].body;
    expect(body).toContain('demo');
    expect(body).toContain('docs/plan.md');
    expect(body).toContain('mission/demo');
    expect(body).toContain('koda');
  });

  it('AC-10: the PR body says koda merges when mergeAllowed is true', async () => {
    const h = harness({ mergeAllowed: true });
    h.checkpoints.push(openCheckpoint());
    await h.tick();
    expect(h.forge.createPullRequest.mock.calls[0][3].body).toContain(
      'koda merges it after a clean checkpoint with green CI.',
    );
    expect(h.forge.createPullRequest.mock.calls[0][3].body).not.toContain('A person merges it.');
  });

  it('AC-11: the PR body says a person merges when mergeAllowed is false', async () => {
    const h = harness({ mergeAllowed: false });
    h.checkpoints.push(openCheckpoint());
    await h.tick();
    expect(h.forge.createPullRequest.mock.calls[0][3].body).toContain('A person merges it.');
    expect(h.forge.createPullRequest.mock.calls[0][3].body).not.toContain(
      'koda merges it after a clean checkpoint with green CI.',
    );
  });

  it('AC-6: does not call createPullRequest when findOpenPullRequest answers a pull request', async () => {
    const h = harness();
    h.forge.findOpenPullRequest.mockResolvedValue({ number: 7, url: PR_URL, headSha: 'head1' });
    h.checkpoints.push(openCheckpoint());
    await h.tick();
    expect(h.forge.createPullRequest).not.toHaveBeenCalled();
    expect(h.checkpoints[0]).toMatchObject({ prNumber: 7, prUrl: PR_URL, headSha: 'head1' });
  });

  it('AC-7: stores headSha, baseSha, prNumber, prUrl, changes, violations and preparedAt in one update', async () => {
    const h = harness();
    h.checkpoints.push(openCheckpoint());
    await h.tick();
    expect(h.repo.updateCheckpoint).toHaveBeenCalledTimes(1);
    expect(h.repo.updateCheckpoint).toHaveBeenCalledWith('cp1', {
      headSha: 'head1', baseSha: 'mb1', prNumber: 7, prUrl: PR_URL,
      changes: [{ id: 'C1', kind: 'deleted_test', path: 'src/a.spec.ts' }],
      violations: ['.gitlab/ci.yml'], preparedAt: NOW, waitSince: null,
    }, { unprepared: true });
  });

  it('a pass that loses the race to prepare a checkpoint leaves the preparation that won', async () => {
    const h = harness();
    h.checkpoints.push(openCheckpoint());
    let bases = 0;
    h.forge.compareCommits.mockImplementation(async () => ({ mergeBaseSha: `mb${(bases += 1)}`, aheadBy: 3 }));
    let release: () => void = () => undefined;
    const parked = new Promise<void>((resolve) => { release = resolve; });
    let listed = 0;
    h.forge.listPullRequestFiles.mockImplementation(async () => {
      listed += 1;
      if (listed === 1) await parked;
      return { files: CHANGED_FILES, capped: false };
    });

    const slower = h.tick(NOW);
    await vi.waitFor(() => expect(listed).toBe(1));
    // The second pass reaches its write while the first is still waiting for the forge.
    await h.tick(at(1));
    release();
    await slower;

    expect(h.repo.updateCheckpoint).toHaveBeenCalledTimes(2);
    expect(h.repo.updateCheckpoint.mock.calls[1][1]).toMatchObject({ baseSha: 'mb1', preparedAt: NOW });
    expect(h.checkpoints[0]).toMatchObject({ headSha: 'head1', baseSha: 'mb2', preparedAt: at(1) });
  });

  it('AC-8: stores no headSha while the pull request head differs from the branch head', async () => {
    const h = harness();
    h.forge.findOpenPullRequest.mockResolvedValue({ number: 7, url: PR_URL, headSha: 'older' });
    h.checkpoints.push(openCheckpoint());
    await h.tick();
    expect(h.repo.updateCheckpoint).toHaveBeenCalledWith('cp1', { waitSince: NOW },
      { waitSinceNull: true, unprepared: true });
    expect(h.checkpoints[0]).toMatchObject({ headSha: null, outcome: null });
  });

  it('AC-8: keeps the first waitSince when a competing pass stores a later one', async () => {
    const h = harness();
    h.forge.findOpenPullRequest.mockResolvedValue({ number: 7, url: PR_URL, headSha: 'older' });
    const snapshot = openCheckpoint();
    h.checkpoints.push({ ...snapshot });
    // Both passes hold a snapshot taken before either stored a wait.
    expect(await h.checkpointer.advance(h.mission(), { ...snapshot }, NOW)).toBe('waiting');
    expect(await h.checkpointer.advance(h.mission(), { ...snapshot }, at(30))).toBe('waiting');
    expect(h.checkpoints[0]).toMatchObject({ waitSince: NOW, outcome: null });
    expect(h.mission().state).toBe('RUNNING');
  });

  it('keeps a prepared checkpoint when a delayed preparation finds nothing to review', async () => {
    const h = harness();
    const snapshot = openCheckpoint();
    h.checkpoints.push(openCheckpoint({ headSha: 'head1', baseSha: 'mb1', prNumber: 7, prUrl: PR_URL, preparedAt: NOW }));
    h.forge.compareCommits.mockResolvedValue({ mergeBaseSha: 'mb1', aheadBy: 0 });
    await h.checkpointer.advance(h.mission(), snapshot, at(30));
    expect(h.checkpoints[0]).toMatchObject({ headSha: 'head1', outcome: null, detail: null });
    expect(h.mission()).toMatchObject({ state: 'RUNNING', stopReason: null });
  });

  it('keeps a prepared checkpoint when a delayed preparation meets a permanent forge error', async () => {
    const h = harness();
    const snapshot = openCheckpoint();
    h.checkpoints.push(openCheckpoint({ headSha: 'head1', baseSha: 'mb1', prNumber: 7, prUrl: PR_URL, preparedAt: NOW }));
    h.forge.mintReviewToken.mockRejectedValue(h.failForge('app_permissions_insufficient'));
    await h.checkpointer.advance(h.mission(), snapshot, at(30));
    expect(h.checkpoints[0]).toMatchObject({ headSha: 'head1', outcome: null });
    expect(h.mission()).toMatchObject({ state: 'RUNNING', stopReason: null });
  });

  it('AC-8: stores waitSince once, and keeps waiting before the ten minutes pass', async () => {
    const h = harness();
    h.forge.findOpenPullRequest.mockResolvedValue({ number: 7, url: PR_URL, headSha: 'older' });
    h.checkpoints.push(openCheckpoint({ waitSince: at(-30) }));
    await h.tick();
    expect(h.repo.updateCheckpoint).not.toHaveBeenCalled();
    expect(h.checkpoints[0]).toMatchObject({ waitSince: at(-30), outcome: null });
  });

  it('AC-9: ends the checkpoint failed ten minutes after waitSince', async () => {
    const h = harness();
    h.forge.findOpenPullRequest.mockResolvedValue({ number: 7, url: PR_URL, headSha: 'older' });
    h.checkpoints.push(openCheckpoint({ waitSince: at(-600) }));
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({
      outcome: 'failed', detail: 'pull request does not follow the branch', finishedAt: NOW,
    });
  });

  it('AC-10: ends the checkpoint clean when the mission branch is not ahead', async () => {
    const h = harness();
    h.forge.compareCommits.mockResolvedValue({ mergeBaseSha: 'mb1', aheadBy: 0 });
    h.checkpoints.push(openCheckpoint());
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({ outcome: 'clean', detail: 'nothing to review', finishedAt: NOW });
    expect(h.forge.findOpenPullRequest).not.toHaveBeenCalled();
    expect(h.mission().state).toBe('RUNNING');
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({
      key: 'system.mission.advance', resourceType: 'mission', resourceId: 'm1',
    }));
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'mission.checkpoint_finished', entityType: 'mission', entityId: 'm1',
      payload: expect.objectContaining({ missionId: 'm1', checkpoint: 1, outcome: 'clean' }),
    }));
  });

  it('AC-11: ends the checkpoint failed when the creation is refused and no open pull request is found', async () => {
    const h = harness();
    h.forge.createPullRequest.mockResolvedValue({ kind: 'refused' });
    h.checkpoints.push(openCheckpoint());
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({ outcome: 'failed', detail: 'pull request refused' });
    expect(h.forge.findOpenPullRequest).toHaveBeenCalledTimes(2);
  });

  it('AC-12: a failed checkpoint leaves the mission paused with checkpoint_failed and the checkpoint detail', async () => {
    const h = harness();
    h.forge.createPullRequest.mockResolvedValue({ kind: 'refused' });
    h.checkpoints.push(openCheckpoint());
    await h.tick();
    expect(h.mission()).toMatchObject({
      state: 'PAUSED', stopReason: 'checkpoint_failed', stopDetail: 'pull request refused',
    });
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'mission.checkpoint_finished', entityType: 'mission', entityId: 'm1',
      payload: expect.objectContaining({ missionId: 'm1', checkpoint: 1, outcome: 'failed' }),
    }));
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({
      key: 'system.mission.advance', resourceType: 'mission', resourceId: 'm1',
    }));
  });

  it('AC-13: stores a protected_unchecked change when the forge marks a tree as truncated', async () => {
    const h = harness();
    h.forge.getTree.mockImplementation(async (_token: string, _owner: string, _name: string, treeish: string) => ({
      entries: [{ path: '.gitlab/ci.yml', type: 'blob', sha: treeish === 'head1' ? 'new' : 'old', size: 1 }] as ForgeTreeEntry[],
      truncated: treeish === 'head1',
    }));
    h.checkpoints.push(openCheckpoint());
    await h.tick();
    expect(h.checkpoints[0].changes).toContainEqual(
      expect.objectContaining({ kind: 'protected_unchecked', path: null }),
    );
    expect(h.checkpoints[0].violations).toEqual([]);
  });

  it('AC-14: leaves the checkpoint open when a forge call rejects with provider_unreachable', async () => {
    const h = harness();
    h.forge.compareCommits.mockRejectedValueOnce(h.failForge('provider_unreachable'));
    h.checkpoints.push(openCheckpoint());
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({ outcome: null, headSha: null, detail: null });
    expect(h.repo.updateCheckpoint).not.toHaveBeenCalled();
    expect(h.mission()).toMatchObject({ state: 'RUNNING', stopReason: null });
    // The forge answering again, the next pass prepares the same checkpoint.
    await h.tick(at(60));
    expect(h.checkpoints[0]).toMatchObject({ headSha: 'head1', prNumber: 7 });
  });

  it('AC-15: keeps the checkpoint without a headSha when the mission is paused while the forge answers', async () => {
    const h = harness();
    h.checkpoints.push(openCheckpoint());
    h.forge.listPullRequestFiles.mockImplementationOnce(async () => {
      h.set({ state: 'PAUSED' });
      return { files: CHANGED_FILES, capped: false };
    });
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({ headSha: null, outcome: null });
    expect(h.repo.updateCheckpoint).not.toHaveBeenCalled();
    // A resume prepares the checkpoint that was left unprepared.
    h.set({ state: 'RUNNING' });
    await h.tick(at(60));
    expect(h.checkpoints[0]).toMatchObject({ headSha: 'head1', prNumber: 7 });
  });

  it('ends the checkpoint failed on a forge refusal a retry cannot fix', async () => {
    const h = harness();
    h.forge.mintReviewToken.mockRejectedValue(h.failForge('app_permissions_insufficient'));
    h.checkpoints.push(openCheckpoint());
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({
      outcome: 'failed', detail: 'forge: app_permissions_insufficient',
    });
    expect(h.mission()).toMatchObject({
      state: 'PAUSED', stopReason: 'checkpoint_failed', stopDetail: 'forge: app_permissions_insufficient',
    });
  });

  it('leaves a checkpoint open when the mission was stopped before the answer is written', async () => {
    const h = harness();
    h.checkpoints.push(openCheckpoint());
    h.forge.listPullRequestFiles.mockImplementationOnce(async () => {
      h.set({ state: 'STOPPED', stopReason: 'stopped_by_person' });
      return { files: CHANGED_FILES, capped: false };
    });
    await h.tick();
    expect(h.checkpoints[0]).toMatchObject({ headSha: null, outcome: null });
    expect(h.repo.updateCheckpoint).not.toHaveBeenCalled();
    expect(h.mission()).toMatchObject({ state: 'STOPPED', stopReason: 'stopped_by_person' });
    // A mission that is stopped again is not touched, and one that resumes is.
    h.set({ state: 'RUNNING', stopReason: null });
    await h.tick(at(60));
    expect(h.checkpoints[0]).toMatchObject({ headSha: 'head1', prNumber: 7 });
  });
});
