import type { FleetJobRecord } from '../jobs/domain/fleet-job.domain';
import type { CheckpointPatch, CheckpointRecord, CheckpointUpdateOptions, MissionRecord } from './domain/mission.domain';
import { MissionAdvanceService } from './mission-advance.service';
import { MissionCheckpointService } from './mission-checkpoint.service';
import type { MergeAttempt } from './mission-merge.service';
import { MissionTicker } from './mission.ticker';

const NOW = new Date('2026-12-28T00:00:00Z');
const mission = (over: Partial<MissionRecord> = {}): MissionRecord => ({
  id: 'm1', projectId: 'p1', repoId: 'r1', name: 'demo', branch: 'mission/demo', planPath: 'docs/plan.md', planThreadId: null, planThreadVersion: null, planSha256: null, planBaseSha: null, branchReadyAt: null,
  model: 'x/y', reviewModel: 'x/reviewer', mergeAllowed: true, costCapUsd: '5.0000', maxPhases: 50,
  phaseTimeoutSec: 3600, protectedPaths: [], state: 'RUNNING', stopReason: null, stopDetail: null,
  spentUsd: '0.0000', createdByType: 'USER', createdById: 'u1', approvalRequestId: 'a1', ...over,
});
const checkpoint = (over: Partial<CheckpointRecord> = {}): CheckpointRecord => ({
  id: 'cp1', missionId: 'm1', number: 1, phaseNumber: 5, headSha: 'head1', baseSha: 'base1', prNumber: 7,
  prUrl: 'https://github.com/o/r/pull/7', changes: [], violations: [], reviewAttempt: 1, reviewJobId: 'j1',
  reviewed: true, findings: [], ciState: 'green', preparedAt: NOW, ciReadAt: null, waitSince: null,
  outcome: null, detail: null, createdAt: NOW, finishedAt: null, mergeOutcome: null, mergeSha: null, ...over,
});
function harness(missionOver: Partial<MissionRecord> = {}, checkpointOver: Partial<CheckpointRecord> = {}) {
  let current = mission(missionOver);
  const cp = checkpoint(checkpointOver);
  let reviewJob: FleetJobRecord | null = null;
  const notices = {
    record: vi.fn(async (_m: MissionRecord, _notice: unknown) => undefined),
    closeOver: vi.fn(async () => 0),
    checkpointEnded: vi.fn(async (_m: MissionRecord, _checkpointId: string) => undefined),
  };
  const repo = {
    findById: vi.fn(async () => current),
    listAdvanceable: vi.fn(async () => [current]), listUnapproved: vi.fn(async () => []), listOrphanedJobs: vi.fn(async () => []),
    checkpoints: vi.fn(async () => [{ ...cp }]), phases: vi.fn(async () => []), sumCost: vi.fn(async () => current.spentUsd),
    setSpent: vi.fn(async (_id: string, value: string) => { current = {...current, spentUsd:value}; }), lockById: vi.fn(async () => current),
    updateCheckpoint: vi.fn(async (_id: string, patch: CheckpointPatch, _opts?: CheckpointUpdateOptions) => {
      if (cp.outcome !== null) return false; Object.assign(cp, patch); return true;
    }),
    setState: vi.fn(async (_id: string, _from: string[], to: MissionRecord['state'], stop?: {reason: string|null; detail?: string|null}) => {
      current = { ...current, state: to, stopReason: stop?.reason ?? null, stopDetail: stop?.detail ?? null }; return true;
    }),
    markBranchReady: vi.fn(async (_id: string, at: Date): Promise<boolean> => {
      if (current.state !== 'RUNNING' || current.branchReadyAt !== null) return false;
      current = { ...current, branchReadyAt: at }; return true;
    }),
    reviewJobId: vi.fn(async () => null),
  };
  const merger = { attempt: vi.fn(async (): Promise<MergeAttempt> => ({ kind: 'held' })) };
  const jobs = { dispatch: vi.fn(async () => { throw new Error('unexpected dispatch'); }), cancelForMissionStop: vi.fn(async () => ({cancelled: [], requested: [], live: [], wake: []})), publishCancellation: vi.fn() };
  const audit = { record: vi.fn(async () => undefined) }, activity = { record: vi.fn(async () => undefined) };
  const tx = { run: vi.fn(async <T>(fn: () => Promise<T>) => fn()) };
  const cpService = new MissionCheckpointService(repo as never, { findReviewRepo: vi.fn(async () => ({ owner:'o', name:'r', defaultBranch:'main', githubInstallationId:42n })) } as never,
    { mintReviewToken: vi.fn(async () => ({ token:'review' })), readCommitCi: vi.fn(async () => ({state:'green', failed:[]})),
      getBranchHead: vi.fn(async () => 'head'), compareCommits: vi.fn(async () => ({aheadBy:0})) } as never, audit as never, activity as never, tx as never,
    { findById: vi.fn(async (): Promise<FleetJobRecord|null> => reviewJob) } as never, jobs as never, merger as never, notices as never);
  const advance = new MissionAdvanceService(repo as never, {} as never, jobs as never,
    { effectiveKeys: async () => new Set(['fleet.mission.create']) } as never, audit as never, activity as never,
    tx as never, cpService, notices as never, { prepare: vi.fn(async () => ({ kind: 'ready' as const })) } as never);
  const ticker = new MissionTicker(repo as never, advance as never, { sweepEnabled: true, missionTickMs: 5000 });
  return { tick: () => ticker.tick(NOW), repo, cp, current: () => current, notices, merger, jobs, set: (m: Partial<MissionRecord>) => { current = {...current, ...m}; }, setReviewJob: (job: FleetJobRecord) => { reviewJob = job; } };
}

describe('MissionCheckpointService notices', () => {
  it('AC-1: records merged with the checkpoint PR number', async () => {
    const h = harness(); h.merger.attempt.mockResolvedValue({kind:'merged', sha:'merge1'});
    await h.tick(); expect(h.notices.record).toHaveBeenCalledWith(expect.anything(), {kind:'merged', prNumber:7});
  });
  it('AC-2: records merged even when a person stops during merge', async () => {
    const h = harness(); h.merger.attempt.mockImplementation(async () => { h.set({state:'STOPPED'}); return {kind:'merged',sha:'merge1'}; });
    await h.tick(); expect(h.notices.record).toHaveBeenCalledWith(expect.anything(), {kind:'merged',prNumber:7});
  });
  it('AC-3: records blocked clean checkpoint as to_merge with detail', async () => {
    const h = harness(); h.merger.attempt.mockResolvedValue({kind:'blocked',reason:'the default branch is not protected'});
    await h.tick(); expect(h.notices.record).toHaveBeenCalledWith(expect.anything(), {kind:'to_merge',prNumber:7,reason:'the default branch is not protected'});
  });
  it('AC-4: records clean non-merge checkpoint as to_merge with null reason', async () => {
    const h = harness({mergeAllowed:false}, {ciState:null}); await h.tick();
    expect(h.notices.record).toHaveBeenCalledWith(expect.anything(), {kind:'to_merge',prNumber:7,reason:null});
  });
  it('AC-5: gives no notice when the branch has nothing to review', async () => {
    const h = harness({}, {headSha:null}); await h.tick();
    expect(h.cp).toMatchObject({outcome:'clean',detail:'nothing to review'}); expect(h.notices.record).not.toHaveBeenCalled();
  });
  it('AC-6: gives no notice when the CI conclusion has findings', async () => {
    const h = harness({}, {ciState:null, findings:[{severity:'major', source:'review', text:'needs work'}]});
    await h.tick(); expect(h.cp).toMatchObject({outcome:'findings'}); expect(h.notices.record).not.toHaveBeenCalled();
  });
  it('AC-7: records checkpoint failure as paused with detail', async () => {
    const h = harness({}, {reviewed:false, reviewAttempt:2, reviewJobId:'j1'});
    h.setReviewJob({id:'j1', state:'FAILED'} as FleetJobRecord);
    await h.tick(); expect(h.notices.record).toHaveBeenCalledWith(expect.anything(), {kind:'paused',reason:'checkpoint_failed',detail:'review job failed'});
  });
  it('AC-8: records paused budget notice when review dispatch reaches cap', async () => {
    const h = harness({spentUsd:'5.0000'}, {reviewed:false, reviewJobId:null, ciState:null}); await h.tick();
    expect(h.notices.record).toHaveBeenCalledWith(expect.anything(), {kind:'paused',reason:'budget',detail:null});
  });
  it('AC-9: records paused notice when budget refuses review dispatch', async () => {
    const h = harness({spentUsd:'1.0000'}, {reviewed:false, reviewJobId:null, ciState:null});
    const { BudgetPausedException } = await import('../budgets/budget.exceptions');
    h.merger.attempt.mockClear();
    h.jobs.dispatch.mockRejectedValue(new BudgetPausedException({id:'budget-policy-1', scopeType:'project', scopeId:'p1', scopeKey:'project:p1'}));
    await h.tick(); expect(h.notices.record).toHaveBeenCalledWith(expect.anything(), {
      kind:'paused', reason:null, detail:'refused by budget rule budget-policy-1 (project:p1)',
    });
  });
  it('AC-10: records no notice when checkpoint end compare-and-set returns false', async () => {
    const h = harness(); h.repo.updateCheckpoint.mockResolvedValue(false); h.merger.attempt.mockResolvedValue({kind:'merged',sha:'merge1'});
    await h.tick(); expect(h.notices.record).not.toHaveBeenCalled();
  });
  it('US-006 AC-2: records the checkpoint comment event once for a checkpoint that ends clean with a merge', async () => {
    const h = harness(); h.merger.attempt.mockResolvedValue({kind:'merged',sha:'merge1'});
    await h.tick(); expect(h.notices.checkpointEnded).toHaveBeenCalledTimes(1);
    expect(h.notices.checkpointEnded).toHaveBeenCalledWith(h.current(), 'cp1');
  });
  it('US-006 AC-2: records the checkpoint comment event once when a person stops during merge', async () => {
    const h = harness(); h.merger.attempt.mockImplementation(async () => { h.set({state:'STOPPED'}); return {kind:'merged',sha:'merge1'}; });
    await h.tick(); expect(h.notices.checkpointEnded).toHaveBeenCalledTimes(1);
    expect(h.notices.checkpointEnded).toHaveBeenCalledWith(h.current(), 'cp1');
  });
  it('US-006 AC-3: records the checkpoint comment event once for a clean checkpoint with a pull request that may not merge', async () => {
    const h = harness({mergeAllowed:false}, {ciState:null});
    await h.tick(); expect(h.cp).toMatchObject({outcome:'clean'});
    expect(h.notices.checkpointEnded).toHaveBeenCalledTimes(1);
    expect(h.notices.checkpointEnded).toHaveBeenCalledWith(h.current(), 'cp1');
  });
  it('US-006 AC-5: records no checkpoint comment event for a checkpoint that ends failed', async () => {
    const h = harness({}, {reviewed:false, reviewAttempt:2, reviewJobId:'j1'});
    h.setReviewJob({id:'j1', state:'FAILED'} as FleetJobRecord);
    await h.tick(); expect(h.cp).toMatchObject({outcome:'failed'});
    expect(h.notices.checkpointEnded).not.toHaveBeenCalled();
  });
  it('US-006 AC-5: records no checkpoint comment event for a clean checkpoint with nothing to review', async () => {
    const h = harness({}, {headSha:null});
    await h.tick(); expect(h.cp).toMatchObject({outcome:'clean', detail:'nothing to review'});
    expect(h.notices.checkpointEnded).not.toHaveBeenCalled();
  });
});
