import type { ThreadsService } from '../threads/threads.service';
import { NotFoundAppException, ValidationAppException } from '@nathapp/nestjs-common';
import type { HandoffRecordFile } from '@nathapp/fleet-protocol';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { BudgetPausedException } from '../budgets/budget.exceptions';
import { FleetDispatchException } from '../jobs/fleet-dispatch.exception';
import { buildStepDispatch } from './flow-step-dispatch';
import { currentBookkeepingReason } from '../../action-context/audit-coverage';
import { testFleetConfig } from '../../common/test-helpers/fleet-config';
import type { FleetJobRecord } from '../jobs/domain/fleet-job.domain';
import type { FleetJobsService } from '../jobs/fleet-jobs.service';
import type { FleetActivityService } from '../activity/fleet-activity.service';
import type { AuditRecorder } from '../../audit/audit-recorder.service';
import type { FleetFlowFeatureRecord, FleetFlowRecord, IFleetFlowRepository } from './domain/fleet-flow.domain';
import type { CreatorAccess, IFleetFlowStepRepository, LatestFlowJob } from './domain/fleet-flow-step.domain';
import type { PermissionService } from '../../permissions/permission.service';
import type { PrincipalRef } from '../../permissions/permissions.types';
import type { FlowStepAction, FlowStepInput } from './flow-step-decision';
import { FLEET_THREAD_OUTCOME, parseThreadOutcomePayload } from '../common/thread-outcome-events';
import { FLOW_PRD_EDITS_INSTRUCTION, FLOW_STOP_DETAIL_MAX } from './flow-steps';
import { FLOW_CALL_TEXT_MAX } from './flow-calls';
import { FleetFlowAdvanceService } from './fleet-flow-advance.service';
import type { FleetFlowsService } from './fleet-flows.service';
import type { GitHubAppClient } from '../git-broker/github-app-client';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import type { FleetReviewClaimService, HeadClaim } from '../reviews/fleet-review-claim.service';
import type { OutboxService } from '@nathapp/nestjs-outbox';

/** Observe decision inputs while still exercising the real decision engine on every pass. */
const decisions = vi.hoisted(() => ({ inputs: [] as FlowStepInput[], forced: null as FlowStepAction | null }));
vi.mock('./flow-step-decision', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./flow-step-decision')>();
  return {
    ...actual,
    decideFlowStep: (input: FlowStepInput) => {
      decisions.inputs.push(input);
      return decisions.forced ?? actual.decideFlowStep(input);
    },
  };
});

afterEach(() => { decisions.forced = null; });

const NOW = new Date('2026-11-07T12:30:00.000Z');
const APPROVED_AT = new Date('2026-11-07T12:00:00.000Z');
const RUN_PR = 'https://github.com/o/r/pull/12';
const CANCELLED_J1 = { cancelled: ['j1'], requested: [], live: [], wake: [] };
const SPEC_FINDING = { id: 'F1', class: 'minor', summary: 'Missing AC', fix: 'add it' };

const feature = (over: Partial<FleetFlowFeatureRecord> = {}): FleetFlowFeatureRecord => ({
  id: 'feature-1', flowId: 'flow-1', position: 0, feature: 'f', specPath: '.nax/features/f/spec.md',
  dependsOn: [], state: 'PENDING', currentStep: null, prNumber: null, mockPaths: [], mockRefsMissing: [], ...over,
});

const flow = (over: Partial<FleetFlowRecord> = {}): FleetFlowRecord => ({
  id: 'flow-1', projectId: 'p1', repoId: 'repo-1', threadId: null, entry: 'NAX',
  createdByType: 'USER', createdById: 'u1', branch: 'feat/f', specSha: 'a'.repeat(40),
  pinnedRunnerId: null, reviewerRole: 'opus', supervisorRole: 'haiku', costCapUsd: '10.0000',
  spentUsd: '0.0000', state: 'APPROVED', approvalMode: 'REQUEST', approverId: 'u1',
  approvedAt: APPROVED_AT, approvalRequestId: null, stopReason: null, uiMockGap: null, uiMockGapAcked: false, stopDetail: null,
  endedAt: null, createdAt: APPROVED_AT, updatedAt: APPROVED_AT, features: [feature()], setSha: 'a'.repeat(40), ...over,
});

const job = (over: Partial<FleetJobRecord> = {}): FleetJobRecord => ({
  id: 'job-1', projectId: 'p1', repoId: 'repo-1', ref: 'feat/f', command: 'RUN', feature: 'f',
  planFrom: null, profiles: [], maxCostUsd: '5.0000', bashMode: 'raw', approvalTimeoutSec: 600,
  selectorLabels: [], pinnedRunnerId: null, runnerId: 'runner-1', runnerBootId: 'boot-1', leaseEpoch: 2,
  state: 'COMPLETED', stateReason: null, requestedById: 'u1',
  queuedAt: new Date('2026-11-07T12:05:00.000Z'), assignedAt: null, startedAt: null,
  finishedAt: new Date('2026-11-07T12:20:00.000Z'), cancelRequestedAt: null,
  naxRunId: null, naxLogRunId: null, naxCostRunId: null, progress: null, currentStoryId: null,
  currentPhase: null, costSpentUsd: '0.0000', costCarriedUsd: '0.0000', firstStartedAt: null,
  cancelReason: null, scheduleId: null, coalescedCount: 0, scheduleCountedAt: null, lastHeartbeatAt: null,
  finishResult: null, escalationReason: null, exitCode: 0, resultBranch: 'feat/f', resultSha: 'b'.repeat(40),
  resultPrUrl: null, wipPush: null, stories: null, storiesTruncated: false, postRun: null, workflow: null,
  configResult: null, fixReady: null, flowId: 'flow-1', flowStep: 'RUN', threadId: null, eventSeq: 0,
  ackedRunnerSeq: 0, attributedAt: null, updatedAt: NOW, ...over,
} as FleetJobRecord);

interface HarnessOptions {
  specContent?: string;
  /** The row the unlocked read returns. */
  flow?: Partial<FleetFlowRecord>;
  /** The row the flow lock returns; the unlocked row when absent, null for a flow deleted meanwhile. */
  locked?: Partial<FleetFlowRecord> | null;
  /** The pair the decide phase reads: the flow's latest job with the ingest status of its own lease. */
  snapshot?: LatestFlowJob | null;
  /** Rows a separate, unlocked job read would return — the stale snapshots the regression probes model. */
  staleRows?: FleetJobRecord[];
  /** What a separate ingest-status read would answer. */
  settledApart?: boolean;
  sum?: string;
  threadMissing?: boolean;
  repoMissing?: boolean;
  reviewRepo?: { id?: string; projectId?: string; owner: string; name: string; githubInstallationId?: bigint | null } | null;
  publishedSha?: string;
  creatorAccess?: CreatorAccess;
  creatorKeys?: ReadonlySet<string>;
  /** What the review head claim answers; `claimed` for `c1` unless a test says otherwise. */
  claim?: HeadClaim;
  /** US-006: the record the feature's handoff stored; null when the feature has none. */
  handoffRecord?: HandoffRecordFile[] | null;
}

function build(opts: HarnessOptions = {}) {
  const row = flow(opts.flow);
  // Existing RUNNING fixtures represent already-recorded jobs unless a test supplies feature progress.
  const record = opts.flow?.state === 'RUNNING' && opts.flow.features === undefined && opts.snapshot
    ? flow({ ...opts.flow, features: [feature({ state: 'RUNNING', currentStep: opts.snapshot.job.flowStep ?? null })] })
    : row;
  const order: string[] = [];
  const staleRows = [...(opts.staleRows ?? [])];
  const flows = {
    findById: vi.fn<IFleetFlowRepository['findById']>(async () => record),
    lockById: vi.fn<IFleetFlowRepository['lockById']>(async () => {
      order.push('flow');
      return opts.locked === null ? null : flow({ ...record, ...opts.locked });
    }),
    stop: vi.fn<IFleetFlowRepository['stop']>(async () => record),
    // US-006: the handoff record is read only when a handoff RUN is dispatched.
    findHandoffRecord: vi.fn<IFleetFlowRepository['findHandoffRecord']>(async () => opts.handoffRecord ?? null),
  };
  const steps = {
    latestJobWithIngest: vi.fn(async () => opts.snapshot ?? null),
    latestJob: vi.fn(async () => staleRows.shift() ?? opts.snapshot?.job ?? null),
    ingestSettled: vi.fn(async () => opts.settledApart ?? opts.snapshot?.ingestSettled ?? false),
    sumCost: vi.fn(async () => opts.sum ?? record.spentUsd),
    setSpent: vi.fn(async () => undefined),
    complete: vi.fn(async () => undefined),
    markFeatureState: vi.fn(async () => undefined),
    setFlowState: vi.fn(async () => undefined),
    setWaiting: vi.fn(async () => undefined),
    markStep: vi.fn<IFleetFlowStepRepository['markStep']>(async () => undefined),
    creatorAccess: vi.fn(async () => opts.creatorAccess ?? { exists: true, disabled: false }),
    listAdvanceable: vi.fn(async () => []),
    countJobsForStepSince: vi.fn<IFleetFlowStepRepository['countJobsForStepSince']>(async () => 0),
    recordCalls: vi.fn(async () => undefined),
    latestJobForStep: vi.fn<IFleetFlowStepRepository['latestJobForStep']>(async () => null),
  };
  const threads = {
    publishedSpecContent: vi.fn<ThreadsService['publishedSpecContent']>(async () => opts.specContent ?? null),
    lockForFlowTransition: vi.fn(async () => {
      order.push('thread');
      return opts.threadMissing === true ? null : { id: 'thread-1', projectId: 'p1', publishedSha: opts.publishedSha ?? record.specSha };
    }),
  };
  const repos = {
    lockById: vi.fn(async () => {
      order.push('repo');
      return opts.repoMissing === true ? null : { id: 'repo-1', projectId: 'p1' };
    }),
    findReviewRepo: vi.fn(async () =>
      opts.reviewRepo === undefined ? { id: 'repo-1', projectId: 'p1', owner: 'o', name: 'r', githubInstallationId: 1n } : opts.reviewRepo),
  };
  const activity = { record: vi.fn<FleetActivityService['record']>(async () => undefined) };
  const audit = { record: vi.fn<AuditRecorder['record']>(async () => undefined) };
  let inTransaction = false;
  let activeTransaction: object | null = null;
  const txManager = { run: vi.fn(async <T>(fn: () => Promise<T>) => {
    inTransaction = true;
    activeTransaction = {};
    try { return await fn(); } finally { inTransaction = false; activeTransaction = null; }
  }) };
  const adoptForFlow = vi.fn<FleetJobsService['adoptForFlow']>(async () => {
    expect(inTransaction).toBe(true);
    return true;
  });
  const jobs = {
    dispatch: vi.fn<(...args: Parameters<FleetJobsService['dispatch']>) => Promise<{ job: { id: string } }>>(async () => {
      expect(inTransaction).toBe(false);
      return { job: { id: 'j1' } };
    }),
    adoptForFlow,
    cancel: vi.fn(),
    /** #721: ends the job this pass dispatched when the record transaction finds the flow stopped. */
    cancelDispatchedForFlowStop: vi.fn<FleetJobsService['cancelDispatchedForFlowStop']>(async () => {
      expect(inTransaction).toBe(true);
      return CANCELLED_J1;
    }),
    publishCancellation: vi.fn<FleetJobsService['publishCancellation']>(() => {
      expect(inTransaction).toBe(false);
    }),
  };
  const reviews = {
    claimHead: vi.fn<FleetReviewClaimService['claimHead']>(async () => {
      expect(inTransaction).toBe(false);
      return opts.claim ?? { kind: 'claimed', claimId: 'c1' };
    }),
    markDispatched: vi.fn<FleetReviewClaimService['markDispatched']>(async () => undefined),
    /** Review B4: the claim's fence, run inside the job insert. */
    fence: vi.fn<FleetReviewClaimService['fence']>(() => async () => undefined),
    release: vi.fn<FleetReviewClaimService['release']>(async () => undefined),
  };
  const permissions = {
    effectiveKeys: vi.fn<PermissionService['effectiveKeys']>(async () => opts.creatorKeys ?? new Set(['fleet.job.dispatch'])),
  };
  const flowService = {
    reaskLocked: vi.fn<FleetFlowsService['reaskLocked']>(async () => {
      expect(inTransaction).toBe(true);
      return record;
    }),
  };
  const github = {
    mintReadOnlyToken: vi.fn<GitHubAppClient['mintReadOnlyToken']>(async () => {
      expect(inTransaction).toBe(false);
      return { token: 'test-only-token', expiresAt: NOW };
    }),
    getBranchHead: vi.fn<GitHubAppClient['getBranchHead']>(async () => {
      expect(inTransaction).toBe(false);
      return record.specSha;
    }),
  };
  const config = testFleetConfig();
  const outbox = { record: vi.fn(async (..._args: Parameters<OutboxService['record']>) => undefined) };
  const rulings = { ruledItemIds: vi.fn(async () => []), createForFlow: vi.fn(), commentRefused: vi.fn() };
  const ticketActors = { forFlow: vi.fn(async (): Promise<undefined> => undefined) };
  const service = new FleetFlowAdvanceService(
    flows as never, steps as never, threads as never, repos as never,
    activity as never, audit as never, txManager as never, jobs as never, permissions as never,
    flowService as never, github as never, reviews as never, config, { apply: vi.fn() } as never, outbox as never,
    rulings as never,
    {} as never, {} as never, { checkMockRefs: vi.fn() } as never, ticketActors as never,
  );
  /** Every write the pass could make; each AC's "writes nothing" claim holds over all of them. */
  const wrote = (): boolean => [
    flows.stop, steps.setSpent, steps.complete, steps.markStep, activity.record, audit.record, flowService.reaskLocked,
    outbox.record,
  ].some((fn) => fn.mock.calls.length > 0);

  return { ticketActors, service, flows, steps, threads, repos, reviews, activity, audit, txManager, jobs, permissions, flowService, github,
    order, record, wrote, config, outbox, rulings, inTransaction: () => inTransaction, transactionIdentity: () => activeTransaction };
}

describe('FleetFlowAdvanceService.advance, decide phase', () => {
  beforeEach(() => {
    decisions.inputs.length = 0;
  });

  it('#849: a PLAN carries the open tickets and the creator who moves them; an unavailable creator stops nothing', async () => {
    const tickets = [
      { id: 't1', ref: 'KEY-1', title: 'A', status: 'CREATED', deleted: false },
      { id: 't2', ref: 'KEY-2', title: 'B', status: 'CLOSED', deleted: false },
    ];
    const done = () => job({ id: 'sr', flowStep: 'SPEC_REVIEW', command: 'AGENT',
      agentResult: { status: 'completed', output: '{"verdict":"ready","findings":[]}', truncated: false, deniedAsks: [], deniedAsksTruncated: false } });
    decisions.forced = { kind: 'dispatch', step: 'PLAN' } as never;
    const ticketActor = { principal: { id: 'u1' }, projectSlug: 'shop' };
    for (const actor of [ticketActor, undefined]) {
      const h = build({ flow: { state: 'RUNNING', features: [feature({ state: 'RUNNING', currentStep: 'SPEC_REVIEW', tickets })] }, snapshot: { job: done(), ingestSettled: true } });
      h.ticketActors.forFlow.mockResolvedValue(actor as never);
      await h.service.advance('flow-1', NOW);
      const [, , body, opts] = h.jobs.dispatch.mock.calls[0];
      expect(body).toMatchObject({ command: 'PLAN', ticketRefs: ['KEY-1'] });
      if (actor) expect(opts).toMatchObject({ ticketActor: actor }); else expect(opts).not.toHaveProperty('ticketActor');
    }
  });

  it('uses the configured PR wait duration in the decision engine', async () => {
    const h = build({ flow: { state: 'RUNNING' }, snapshot: { job: job(), ingestSettled: false } });
    h.config.flowPrWaitMs = 60_000;
    await h.service.advance('flow-1', NOW);
    expect(decisions.inputs.at(-1)?.prWaitMs).toBe(60_000);
    expect(h.flows.stop).toHaveBeenCalledWith('flow-1', 'run_no_pr', NOW, expect.any(String));
  });

  it('AC-1: REVIEW decision receives RUN workflow, protected ids and ruling job id', async () => {
    const run = job({ id: 'run-1', workflow: { runId: 'nax-1', workflowPassed: false, reasons: [], outcome: 'draft', openItems: [{ id: 'D-1', kind: 'advisor', issue: 'I', severity: null, file: null, line: null, suggestion: null }] } });
    const review = job({ id: 'review-1', flowStep: 'REVIEW', command: 'REVIEW',
      agentResult: { status: 'completed', output: '{"findings":[]}', truncated: false, deniedAsks: [], deniedAsksTruncated: false } });
    const h = build({ flow: { state: 'RUNNING', features: [feature({ state: 'RUNNING', currentStep: 'REVIEW', prNumber: 12, rulingsJobId: 'rule-old' })] },
      snapshot: { job: review, ingestSettled: true } });
    h.steps.latestJobForStep.mockResolvedValue(run);
    h.rulings.ruledItemIds.mockResolvedValue(['D-1']);
    await h.service.advance('flow-1', NOW);
    expect(h.rulings.ruledItemIds).toHaveBeenCalledExactlyOnceWith('run-1');
    expect(decisions.inputs.at(-1)).toEqual(expect.objectContaining({
      run: { outcome: 'draft', openItems: [{ id: 'D-1', kind: 'advisor', issue: 'I', severity: null, file: null, line: null, suggestion: null }] },
      ruledItemIds: ['D-1'], rulingsJobId: 'rule-old',
    }));
  });
  it('AC-3: automatic RULE dispatch uses RUN resultBranch and excludes non-ruleable/protected items', async () => {
    const run = job({ id: 'run-1', resultBranch: 'pr/head', workflow: { runId: 'nax-1', workflowPassed: false, reasons: [], outcome: 'draft', openItems: [
      { id: 'D-1', kind: 'advisor', issue: 'Protected', severity: null, file: null, line: null, suggestion: null }, { id: 'F-1', kind: 'finding', issue: 'Finding', severity: null, file: null, line: null, suggestion: null },
      { id: 'C-1', kind: 'ci', issue: 'CI', severity: null, file: null, line: null, suggestion: null }, { id: 'D-2', kind: 'advisor', issue: 'Eligible', severity: null, file: null, line: null, suggestion: null },
    ] } });
    const review = job({ id: 'review-1', flowStep: 'REVIEW', command: 'REVIEW',
      agentResult: { status: 'completed', output: '{"findings":[]}', truncated: false, deniedAsks: [], deniedAsksTruncated: false } });
    const h = build({ flow: { state: 'RUNNING', features: [feature({ state: 'RUNNING', currentStep: 'REVIEW', prNumber: 12 })] },
      snapshot: { job: review, ingestSettled: true } });
    h.steps.latestJobForStep.mockResolvedValue(run);
    h.rulings.ruledItemIds.mockResolvedValue(['D-1']);
    await h.service.advance('flow-1', NOW);
    const body = h.jobs.dispatch.mock.calls[0]?.[2];
    expect(body).toEqual(expect.objectContaining({ command: 'AGENT', ref: 'pr/head', bashMode: 'raw' }));
    if (body.command !== 'AGENT') throw new Error('expected RULE AGENT dispatch');
    expect(body.agent.task).toContain('- D-2 (advisor): Eligible');
    expect(body.agent.task).not.toContain('D-1');
    expect(body.agent.task).not.toContain('F-1');
    expect(body.agent.task).not.toContain('C-1');
  });
  it('dispatches review steps with the configured review agent', async () => {
    const h = build();
    h.config.flowReviewAgent = 'plugin:reviewer';
    await h.service.advance('flow-1', NOW);
    expect(h.jobs.dispatch).toHaveBeenCalledWith('u1', 'p1', expect.objectContaining({
      agent: expect.objectContaining({ name: 'plugin:reviewer' }),
    }), expect.any(Object));
  });

  it('AC-1: writes nothing for a PENDING flow', async () => {
    const h = build({ flow: { state: 'PENDING', approvedAt: null, approvalMode: null, approverId: null } });

    await h.service.advance('flow-1', NOW);

    expect(h.wrote()).toBe(false);
    expect(decisions.inputs).toEqual([]);
  });

  it('AC-2: writes nothing for a STOPPED flow', async () => {
    const h = build({ flow: { state: 'STOPPED', stopReason: 'human_stop', endedAt: NOW } });

    await h.service.advance('flow-1', NOW);

    expect(h.wrote()).toBe(false);
    expect(decisions.inputs).toEqual([]);
  });

  it('AC-3: locks the thread before the flow for a thread-entry flow', async () => {
    const h = build({ flow: { entry: 'THREAD', threadId: 'thread-1' } });

    await h.service.advance('flow-1', NOW);

    expect(h.order.slice(0, 2)).toEqual(['thread', 'flow']);
    expect(h.threads.lockForFlowTransition).toHaveBeenCalledWith('p1', 'thread-1', 'repo-1');
    expect(h.repos.lockById).not.toHaveBeenCalled();
  });

  it('AC-4: locks the repo before the flow for a nax-entry flow', async () => {
    const h = build();

    await h.service.advance('flow-1', NOW);

    expect(h.order.slice(0, 2)).toEqual(['repo', 'flow']);
    expect(h.repos.lockById).toHaveBeenCalledWith('repo-1');
    expect(h.threads.lockForFlowTransition).not.toHaveBeenCalled();
  });

  it('AC-5: writes nothing when the thread lock returns null', async () => {
    const h = build({ flow: { entry: 'THREAD', threadId: 'thread-1' }, threadMissing: true });

    await h.service.advance('flow-1', NOW);

    expect(h.wrote()).toBe(false);
    expect(h.flows.lockById).not.toHaveBeenCalled();
  });

  it('AC-6: stores a changed spend total inside fleet.flow-bookkeeping', async () => {
    const reasons: Array<string | undefined> = [];
    const h = build({ flow: { state: 'RUNNING' }, sum: '3.7500', snapshot: { job: job({ state: 'RUNNING' }), ingestSettled: false } });
    h.steps.setSpent.mockImplementation(async () => {
      reasons.push(currentBookkeepingReason());
    });

    await h.service.advance('flow-1', NOW);

    expect(h.steps.setSpent).toHaveBeenCalledWith('flow-1', '3.7500');
    expect(reasons).toEqual(['fleet.flow-bookkeeping']);
  });

  it('AC-7: leaves an unchanged spend total alone', async () => {
    const h = build({
      flow: { state: 'RUNNING', spentUsd: '3.7500' }, sum: '3.7500',
      snapshot: { job: job({ state: 'RUNNING' }), ingestSettled: false },
    });

    await h.service.advance('flow-1', NOW);

    expect(h.steps.sumCost).toHaveBeenCalledWith('flow-1');
    expect(h.steps.setSpent).not.toHaveBeenCalled();
  });

  it('AC-8: reads the repo and hands the PR number of a RUN result to the decision', async () => {
    const h = build({
      flow: { state: 'RUNNING' },
      snapshot: { job: job({ resultPrUrl: RUN_PR }), ingestSettled: false },
      reviewRepo: { owner: 'o', name: 'r' },
    });

    await h.service.advance('flow-1', NOW);

    expect(h.repos.findReviewRepo).toHaveBeenCalledWith('repo-1');
    expect(decisions.inputs.at(-1)?.latestJob?.prNumber).toBe(12);
  });

  it('AC-8: a RUN whose PR number cannot be read still stops once its ingest settles', async () => {
    const h = build({
      flow: { state: 'RUNNING' },
      snapshot: { job: job({ resultPrUrl: 'https://github.com/other/repo/pull/12' }), ingestSettled: true },
      reviewRepo: { owner: 'o', name: 'r' },
    });

    await h.service.advance('flow-1', NOW);

    expect(decisions.inputs.at(-1)?.latestJob?.prNumber).toBeNull();
    expect(h.flows.stop).toHaveBeenCalledWith('flow-1', 'run_no_pr', NOW, 'RUN ended without a PR');
  });

  it('F1: reads the repo for the authoritative RUN row, not for an unlocked snapshot', async () => {
    const withPr = job({ resultPrUrl: RUN_PR });
    // The interleaving the finding describes: an unlocked read before ingest filled the URL, an
    // authoritative read after it. Only the latter may drive the decision.
    const h = build({
      flow: { state: 'RUNNING' },
      staleRows: [job({ resultPrUrl: null })],
      snapshot: { job: withPr, ingestSettled: true },
      reviewRepo: { owner: 'o', name: 'r' },
    });

    await h.service.advance('flow-1', NOW);

    expect(h.steps.latestJob).not.toHaveBeenCalled();
    expect(h.repos.findReviewRepo).toHaveBeenCalledWith('repo-1');
    expect(decisions.inputs.at(-1)?.latestJob?.prNumber).toBe(12);
    expect(h.flows.stop).not.toHaveBeenCalled();
  });

  it('F2: pairs the ingest status with a job row read in the same statement', async () => {
    const withPr = job({ resultPrUrl: RUN_PR });
    // A separate status read would answer "settled" while a separate row read still lacks the URL —
    // the pair that stopped a flow whose PR had just been recorded.
    const h = build({
      flow: { state: 'RUNNING' },
      staleRows: [job({ resultPrUrl: null })],
      settledApart: true,
      snapshot: { job: withPr, ingestSettled: true },
      reviewRepo: { owner: 'o', name: 'r' },
    });

    await h.service.advance('flow-1', NOW);

    expect(h.steps.ingestSettled).not.toHaveBeenCalled();
    expect(h.steps.latestJob).not.toHaveBeenCalled();
    expect(h.steps.latestJobWithIngest).toHaveBeenCalledTimes(2); // Unlocked candidate, then authoritative pair under locks.
    expect(decisions.inputs.at(-1)).toMatchObject({ ingestSettled: true, latestJob: { prNumber: 12 } });
    expect(h.flows.stop).not.toHaveBeenCalled();
  });

  it('AC-9/AC-10/AC-11: a stop decision writes the stop, its activity and its audit entry', async () => {
    const h = build({
      flow: { state: 'RUNNING' },
      snapshot: {
        job: job({ flowStep: 'PLAN', command: 'PLAN', state: 'FAILED', stateReason: 'checkout failed', leaseEpoch: 3 }),
        ingestSettled: false,
      },
    });

    await h.service.advance('flow-1', NOW);

    expect(h.flows.stop).toHaveBeenCalledWith('flow-1', 'step_failed', NOW, 'PLAN job job-1 FAILED: checkout failed');
    expect(h.outbox.record).toHaveBeenCalledExactlyOnceWith({
      type: 'fleet_flow_stopped',
      payload: { flowId: 'flow-1', projectId: 'p1', feature: 'f', stopReason: 'step_failed',
        detail: 'PLAN job job-1 FAILED: checkout failed', approverId: 'u1', creatorType: 'USER', creatorId: 'u1',
        stopId: 'flow-1:stopped:job-1:3', stoppedAt: NOW.toISOString() },
      metadata: { projectId: 'p1', eventId: 'flow-1:stopped:job-1:3' },
    });
    expect(h.activity.record).toHaveBeenCalledWith({
      actorType: 'SYSTEM', actorId: 'flow', action: 'flow.stopped', entityType: 'flow', entityId: 'flow-1',
      projectId: 'p1',
      payload: {
        flowId: 'flow-1', stopReason: 'step_failed', detail: 'PLAN job job-1 FAILED: checkout failed',
        step: 'PLAN', jobId: 'job-1',
      },
    });
    expect(h.audit.record).toHaveBeenCalledWith({
      key: 'system.flow.advance', resourceType: 'flow', resourceId: 'flow-1', projectId: 'p1',
      summary: expect.any(String),
    });
    expect(h.steps.complete).not.toHaveBeenCalled();
  });

  it('AC-9: keeps a stop detail within FLOW_STOP_DETAIL_MAX', async () => {
    const h = build({
      flow: { state: 'RUNNING' },
      snapshot: {
        job: job({ flowStep: 'PLAN', command: 'PLAN', state: 'FAILED', stateReason: 'x'.repeat(FLOW_STOP_DETAIL_MAX + 500) }),
        ingestSettled: false,
      },
    });

    await h.service.advance('flow-1', NOW);

    const detail: string = h.flows.stop.mock.calls[0][3] as string;
    expect(detail).toHaveLength(FLOW_STOP_DETAIL_MAX);
    const event = h.outbox.record.mock.calls[0][0];
    expect((event.payload as { detail: string }).detail).toHaveLength(500);
  });

  it('AC-12/AC-13: a complete decision completes the flow with its activity and audit entry', async () => {
    const h = build({
      flow: { state: 'RUNNING' },
      snapshot: { job: job({ flowStep: 'FIX', command: 'FIX', fixReady: { markedReady: true } }), ingestSettled: false },
    });

    await h.service.advance('flow-1', NOW);

    expect(h.steps.complete).toHaveBeenCalledWith('flow-1', NOW);
    expect(h.outbox.record).not.toHaveBeenCalled();
    expect(h.activity.record).toHaveBeenCalledWith({
      actorType: 'SYSTEM', actorId: 'flow', action: 'flow.completed', entityType: 'flow', entityId: 'flow-1',
      projectId: 'p1', payload: { flowId: 'flow-1', step: 'FIX', jobId: 'job-1' },
    });
    expect(h.audit.record).toHaveBeenCalledWith({
      key: 'system.flow.advance', resourceType: 'flow', resourceId: 'flow-1', projectId: 'p1',
      summary: expect.any(String),
    });
    expect(h.flows.stop).not.toHaveBeenCalled();
  });

  it('US-009 AC-1: marks a ready feature READY before completing its flow', async () => {
    const h = build({
      flow: { state: 'RUNNING' },
      snapshot: { job: job({ flowStep: 'FIX', command: 'FIX', fixReady: { markedReady: true } }), ingestSettled: false },
    });

    await h.service.advance('flow-1', NOW);

    expect(h.steps.markFeatureState).toHaveBeenCalledWith('feature-1', 'READY');
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'flow.feature_ready', payload: expect.objectContaining({ feature: 'f' }),
    }));
    expect(h.steps.complete).toHaveBeenCalledWith('flow-1', NOW);
  });

  it('US-009 AC-1: marks a ready position-1 feature READY and records its feature-ready activity', async () => {
    const prior = feature({ state: 'READY' });
    const active = feature({ id: 'feature-2', position: 1, feature: 'g', dependsOn: [], state: 'RUNNING', currentStep: 'FIX' });
    const h = build({
      flow: { state: 'RUNNING', features: [prior, active] },
      snapshot: { job: job({ flowStep: 'FIX', command: 'FIX', fixReady: { markedReady: true } }), ingestSettled: false },
    });
    await h.service.advance('flow-1', NOW);
    expect(h.steps.markFeatureState).toHaveBeenCalledWith('feature-2', 'READY');
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'flow.feature_ready', payload: expect.objectContaining({ feature: 'g', featureId: 'feature-2' }),
    }));
  });

  it('US-009 AC-7: a CI-held FIX stops without marking the feature ready', async () => {
    const h = build({
      flow: { state: 'RUNNING' },
      snapshot: { job: job({ flowStep: 'FIX', command: 'FIX', fixReady: { markedReady: false, readyHeld: 'CI checks failing' } }), ingestSettled: false },
    });
    await h.service.advance('flow-1', NOW);
    expect(h.flows.stop).toHaveBeenCalledWith('flow-1', 'pr_not_ready', NOW, 'CI checks failing');
    expect(h.steps.markFeatureState).not.toHaveBeenCalled();
    expect(h.steps.complete).not.toHaveBeenCalled();
  });

  it('US-009 AC-2/3: an independent successor remains RUNNING; a dependent successor waits for merge', async () => {
    const first = feature({ state: 'RUNNING', currentStep: 'FIX', prNumber: 12 });
    const independent = feature({ id: 'feature-2', position: 1, feature: 'g', dependsOn: [], state: 'PENDING' });
    const independentHarness = build({
      flow: { state: 'RUNNING', features: [first, independent] },
      snapshot: { job: job({ flowStep: 'FIX', command: 'FIX', fixReady: { markedReady: true } }), ingestSettled: false },
    });
    await independentHarness.service.advance('flow-1', NOW);
    expect(independentHarness.steps.markFeatureState).toHaveBeenCalledWith('feature-1', 'READY');
    expect(independentHarness.steps.complete).not.toHaveBeenCalled();
    expect(independentHarness.steps.setFlowState).not.toHaveBeenCalled();

    const dependent = { ...independent, dependsOn: ['f'] };
    const waitingHarness = build({
      flow: { state: 'RUNNING', features: [first, dependent] },
      snapshot: { job: job({ flowStep: 'FIX', command: 'FIX', fixReady: { markedReady: true } }), ingestSettled: false },
    });
    await waitingHarness.service.advance('flow-1', NOW);
    expect(waitingHarness.steps.setFlowState).toHaveBeenCalledWith('flow-1', 'WAITING_MERGE');
    expect(waitingHarness.activity.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'flow.waiting_merge', payload: { featureIds: ['feature-1'] },
    }));
  });

  it('US-009 AC-6: completes a live flow with no active or pending features', async () => {
    const h = build({ flow: { state: 'RUNNING', features: [feature({ state: 'READY' })] } });
    await h.service.advance('flow-1', NOW);
    expect(h.steps.complete).toHaveBeenCalledWith('flow-1', NOW);
    expect(h.jobs.dispatch).not.toHaveBeenCalled();
  });

  it('AC-14: a wait decision writes no step, stop or audit entry', async () => {
    const h = build({ flow: { state: 'RUNNING' }, snapshot: { job: job({ state: 'RUNNING' }), ingestSettled: false } });

    await h.service.advance('flow-1', NOW);

    expect(h.wrote()).toBe(false);
    expect(decisions.inputs.at(-1)).toMatchObject({ state: 'RUNNING', firstFeature: true });
    expect(decisions.inputs.at(-1)).not.toHaveProperty('featureCount');
  });

  it('AC-15: writes nothing when the nax-entry repo row is gone at lock time', async () => {
    const h = build({ repoMissing: true });

    await h.service.advance('flow-1', NOW);

    expect(h.wrote()).toBe(false);
    expect(h.flows.lockById).not.toHaveBeenCalled();
  });

  it('writes nothing for a flow that no longer exists', async () => {
    const h = build();
    h.flows.findById.mockResolvedValue(null);

    await h.service.advance('flow-1', NOW);

    expect(h.wrote()).toBe(false);
    expect(h.txManager.run).not.toHaveBeenCalled();
  });

  it('re-reads the state under the flow lock and stops writing when the flow left the live states', async () => {
    const h = build({
      snapshot: { job: job({ flowStep: 'PLAN', command: 'PLAN', state: 'FAILED' }), ingestSettled: false },
      locked: { state: 'STOPPED' },
    });

    await h.service.advance('flow-1', NOW);

    expect(h.flows.stop).not.toHaveBeenCalled();
    expect(h.wrote()).toBe(false);
  });

  it('builds the decision input from the locked flow and its latest job', async () => {
    const h = build({
      flow: { state: 'RUNNING', features: [feature({ prNumber: 7 })] },
      snapshot: {
        job: job({ flowStep: 'RUN', state: 'COMPLETED', resultPrUrl: RUN_PR, resultSha: 'c'.repeat(40) }),
        ingestSettled: true,
      },
      reviewRepo: { owner: 'o', name: 'r' },
    });

    await h.service.advance('flow-1', NOW);

    expect(decisions.inputs.at(-1)).toMatchObject({
      state: 'RUNNING', firstFeature: true, approvedAt: APPROVED_AT, now: NOW, featurePrNumber: 7, ingestSettled: true,
      latestJob: {
        id: 'job-1', step: 'RUN', state: 'COMPLETED', prNumber: 12, resultSha: 'c'.repeat(40),
        stateReason: null, agentOutput: null, fixReady: null,
      },
    });
    expect(decisions.inputs.at(-1)?.prWaitMs).toBeGreaterThan(0);
    expect(h.steps.latestJobWithIngest).toHaveBeenCalledWith('flow-1', 'feature-1');
  });
});

describe('FleetFlowAdvanceService pre-push spec guard (US-015)', () => {
  const newSha = 'd'.repeat(40);
  const review = () => job({ flowStep: 'SPEC_REVIEW', ref: 'a'.repeat(40), agentResult: { status: 'completed', output: '{"findings":[]}', truncated: false, deniedAsks: [], deniedAsksTruncated: false } });

  it.each(['SPEC_REVIEW', 'PLAN'] as const)('AC-4/AC-5: thread %s re-asks from the locked publication', async (step) => {
    const h = build({
      flow: { entry: 'THREAD', threadId: 'thread-1', ...(step === 'PLAN' ? { state: 'RUNNING' } : {}) },
      publishedSha: newSha,
      snapshot: step === 'PLAN' ? { job: review(), ingestSettled: false } : null,
    });
    await h.service.advance('flow-1', NOW);
    expect(h.flowService.reaskLocked).toHaveBeenCalledWith(h.record, newSha, NOW);
    expect(h.jobs.dispatch).not.toHaveBeenCalled();
    expect(h.jobs.cancel).not.toHaveBeenCalled();
    expect(h.github.getBranchHead).not.toHaveBeenCalled();
    expect(h.repos.findReviewRepo).not.toHaveBeenCalled(); // Local-only thread branches need no forge.
  });

  it('AC-6: RUN ignores a changed thread publication', async () => {
    const h = build({
      flow: { entry: 'THREAD', threadId: 'thread-1', state: 'RUNNING' }, publishedSha: newSha,
      snapshot: { job: job({ flowStep: 'PRD_REVIEW', agentResult: { status: 'completed', output: '{"findings":[]}', truncated: false, deniedAsks: [], deniedAsksTruncated: false } }), ingestSettled: false },
    });
    h.steps.latestJobForStep.mockResolvedValue(job({ flowStep: 'PLAN' }));
    await h.service.advance('flow-1', NOW);
    expect(h.jobs.dispatch).toHaveBeenCalledWith('u1', 'p1', expect.any(Object), expect.objectContaining({ flowStep: 'RUN' }));
    expect(h.flowService.reaskLocked).not.toHaveBeenCalled();
    expect(h.github.getBranchHead).not.toHaveBeenCalled();
  });

  it('AC-7: a nax first review checks head using a read-only token outside the transaction', async () => {
    const h = build();
    h.repos.findReviewRepo.mockImplementation(async () => {
      expect(h.inTransaction()).toBe(false);
      return { id: 'repo-1', projectId: 'p1', owner: 'o', name: 'r', githubInstallationId: 1n };
    });
    await h.service.advance('flow-1', NOW);
    expect(h.github.mintReadOnlyToken).toHaveBeenCalledWith(1n, 'r');
    expect(h.github.getBranchHead).toHaveBeenCalledWith('test-only-token', 'o', 'r', 'feat/f');
    expect(h.jobs.dispatch).toHaveBeenCalledWith('u1', 'p1', expect.any(Object), expect.objectContaining({ flowStep: 'SPEC_REVIEW' }));
  });

  it.each(['SPEC_REVIEW', 'PLAN'] as const)('AC-8: changed nax head re-asks before %s', async (step) => {
    const h = step === 'PLAN' ? planPass() : build();
    h.github.getBranchHead.mockResolvedValue(newSha);
    await h.service.advance('flow-1', NOW);
    expect(h.flowService.reaskLocked).toHaveBeenCalledWith(h.record, newSha, NOW);
    expect(h.jobs.dispatch).not.toHaveBeenCalled();
  });

  it.each(['getBranchHead', 'mintReadOnlyToken'] as const)('AC-9/AC-10: a RepoCheckException from %s resolves without writes', async (method) => {
    const h = build({ sum: '3.7500' }); // Even spend bookkeeping must not be written on forge failure.
    h.github[method].mockRejectedValue(new RepoCheckException('provider_unreachable'));
    await expect(h.service.advance('flow-1', NOW)).resolves.toBeUndefined();
    expect(h.github[method]).toHaveBeenCalledOnce();
    expect(h.jobs.dispatch).not.toHaveBeenCalled();
    expect(h.wrote()).toBe(false);
    expect(h.txManager.run).not.toHaveBeenCalled();
  });

  it.each(['SPEC_REVIEW', 'PLAN'] as const)('AC-11/AC-14: missing connection refuses %s only with a lockable parent', async (step) => {
    for (const reviewRepo of [null, { owner: 'o', name: 'r', githubInstallationId: null }]) {
      const h = build({
        reviewRepo,
        ...(step === 'PLAN' ? { flow: { state: 'RUNNING' }, snapshot: { job: review(), ingestSettled: false } } : {}),
      });
      await h.service.advance('flow-1', NOW);
      expect(h.flows.stop).toHaveBeenCalledWith('flow-1', 'dispatch_refused', NOW, `${step}: repo not connected`);
      expect(h.jobs.dispatch).not.toHaveBeenCalled();
      expect(h.github.mintReadOnlyToken).not.toHaveBeenCalled();
      expect(h.github.getBranchHead).not.toHaveBeenCalled();

      const gone = build({
        reviewRepo, repoMissing: true,
        ...(step === 'PLAN' ? { flow: { state: 'RUNNING' }, snapshot: { job: review(), ingestSettled: false } } : {}),
      });
      await gone.service.advance('flow-1', NOW);
      expect(gone.wrote()).toBe(false);
    }
  });

  it.each([
    ['AC-12', job({ flowStep: 'RUN', state: 'COMPLETED' })],
    ['AC-13', job({ flowStep: 'SPEC_REVIEW', state: 'RUNNING', ref: 'a'.repeat(40) })],
  ] as const)('%s: does not read forge head for a post-push or active job', async (_ac, latest) => {
    const h = build({ flow: { state: 'RUNNING' }, snapshot: { job: latest, ingestSettled: false } });
    await h.service.advance('flow-1', NOW);
    expect(h.steps.latestJobWithIngest).toHaveBeenCalledWith('flow-1', 'feature-1');
    expect(h.github.getBranchHead).not.toHaveBeenCalled();
    expect(h.github.mintReadOnlyToken).not.toHaveBeenCalled();
    expect(h.jobs.dispatch).not.toHaveBeenCalled();
  });

  it('does not read forge head for a still-running review of an older spec', async () => {
    const h = build({
      flow: { state: 'RUNNING' },
      snapshot: { job: job({ flowStep: 'SPEC_REVIEW', state: 'RUNNING', ref: newSha }), ingestSettled: false },
    });
    await h.service.advance('flow-1', NOW);
    expect(h.github.getBranchHead).not.toHaveBeenCalled();
    expect(h.jobs.dispatch).not.toHaveBeenCalled();
    expect(h.flowService.reaskLocked).not.toHaveBeenCalled();
  });

  it('does not use a forge snapshot for a different approval generation', async () => {
    const h = build({ locked: { specSha: newSha, approvedAt: NOW } });
    await h.service.advance('flow-1', NOW);
    expect(h.jobs.dispatch).not.toHaveBeenCalled();
    expect(h.flowService.reaskLocked).not.toHaveBeenCalled();
  });

  it('defers a pre-push step that became eligible after the unlocked candidate read', async () => {
    const h = build({ flow: { state: 'RUNNING' }, snapshot: { job: job(), ingestSettled: false } });
    h.steps.latestJobWithIngest
      .mockResolvedValueOnce({ job: job(), ingestSettled: false })
      .mockResolvedValueOnce({ job: review(), ingestSettled: false });
    h.flows.lockById.mockResolvedValue(flow({ state: 'RUNNING', features: [feature({ state: 'RUNNING', currentStep: 'SPEC_REVIEW' })] }));
    await h.service.advance('flow-1', NOW);
    expect(h.jobs.dispatch).not.toHaveBeenCalled();
    expect(h.github.getBranchHead).not.toHaveBeenCalled();
    expect(h.flowService.reaskLocked).not.toHaveBeenCalled();
  });

  it('propagates an unexpected forge error without any writes', async () => {
    const h = build();
    const error = new Error('unexpected');
    h.github.getBranchHead.mockRejectedValue(error);
    await expect(h.service.advance('flow-1', NOW)).rejects.toBe(error);
    expect(h.wrote()).toBe(false);
    expect(h.jobs.dispatch).not.toHaveBeenCalled();
  });

  it.each(['cap', 'creator'] as const)('applies the %s guard before reapproval', async (guard) => {
    const h = build(guard === 'cap' ? { sum: '10.0000' } : { creatorKeys: new Set() });
    h.github.getBranchHead.mockResolvedValue(newSha);
    await h.service.advance('flow-1', NOW);
    expect(h.flows.stop).toHaveBeenCalledWith('flow-1', guard === 'cap' ? 'cost_cap' : 'creator_lost_access', NOW, expect.any(String));
    expect(h.flowService.reaskLocked).not.toHaveBeenCalled();
    expect(h.jobs.dispatch).not.toHaveBeenCalled();
  });
});

function planPass() {
  return build({
    flow: { state: 'RUNNING', features: [feature({ state: 'RUNNING', currentStep: 'SPEC_REVIEW' })] },
    snapshot: { job: job({ flowStep: 'SPEC_REVIEW', ref: 'a'.repeat(40), agentResult: { status: 'completed', output: '{"findings":[]}', truncated: false, deniedAsks: [], deniedAsksTruncated: false } }), ingestSettled: false },
  });
}

/** The head the `RUN` pushed: the `REVIEW` claim key. */
const REVIEW_HEAD = 'h1';

/** A RUNNING flow whose `RUN` pushed PR 12 at `REVIEW_HEAD`, so the decision is `dispatch REVIEW`. */
function reviewPass(over: HarnessOptions = {}) {
  return build({
    flow: { state: 'RUNNING', features: [feature({ state: 'RUNNING', currentStep: 'RUN', prNumber: 12 })] },
    snapshot: {
      job: job({ id: 'j2', flowStep: 'RUN', command: 'RUN', state: 'COMPLETED', resultPrUrl: RUN_PR, resultSha: REVIEW_HEAD }),
      ingestSettled: true,
    },
    reviewRepo: { id: 'repo-1', projectId: 'p1', owner: 'o', name: 'r', githubInstallationId: 1n },
    ...over,
  });
}

describe('FleetFlowAdvanceService.advance, dispatch and record', () => {
  it.each(['RUN', 'REVIEW'])('B1: recovers a linked REVIEW PR from %s progress and then dispatches FIX', async (currentStep) => {
    const review = job({ command: 'REVIEW', flowStep: 'REVIEW', feature: 'review-pr-12', state: 'QUEUED' });
    const h = build({
      flow: { state: 'RUNNING', features: [feature({ state: 'RUNNING', currentStep, prNumber: null })] },
      snapshot: { job: review, ingestSettled: false },
    });
    let current = h.record;
    h.flows.findById.mockImplementation(async () => current);
    h.flows.lockById.mockImplementation(async () => current);
    h.steps.markStep.mockImplementation(async (_flowId, _featureId, step, data) => {
      current = flow({ ...current, features: [feature({ state: 'RUNNING', currentStep: step, prNumber: data.prNumber ?? null })] });
    });
    await h.service.advance('flow-1', NOW);
    expect(current.features[0]).toMatchObject({ currentStep: 'REVIEW', prNumber: 12 });
    expect(h.jobs.dispatch).not.toHaveBeenCalled();
    review.state = 'COMPLETED';
    await h.service.advance('flow-1', NOW);
    expect(h.jobs.dispatch).toHaveBeenCalledWith('u1', 'p1', expect.objectContaining({ command: 'FIX', prNumber: 12 }),
      expect.objectContaining({ flowId: 'flow-1', flowStep: 'FIX' }));
    expect(h.reviews.claimHead).not.toHaveBeenCalled();
  });

  it.each(['COMPLETED', 'ESCALATED'] as const)('B2: bounds the missing head wait for a %s RUN with a workflow-derived PR', async (state) => {
    const h = build({ flow: { state: 'RUNNING' }, snapshot: {
      job: job({ state, resultPrUrl: RUN_PR, resultSha: null }), ingestSettled: false,
    } });
    await h.service.advance('flow-1', NOW);
    expect(h.wrote()).toBe(false);
    h.steps.latestJobWithIngest.mockResolvedValue({
      job: job({ state, resultPrUrl: RUN_PR, resultSha: null }), ingestSettled: true,
    });
    await h.service.advance('flow-1', NOW);
    expect(h.flows.stop).toHaveBeenCalledWith('flow-1', 'run_no_pr', NOW, 'RUN PR has no result sha for REVIEW');
    h.flows.stop.mockClear();
    h.steps.latestJobWithIngest.mockResolvedValue({
      job: job({ state, resultPrUrl: RUN_PR, resultSha: null }), ingestSettled: false,
    });
    const deadline = new Date(new Date('2026-11-07T12:20:00.000Z').getTime() + h.config.flowPrWaitMs);
    await h.service.advance('flow-1', deadline);
    expect(h.flows.stop).toHaveBeenCalledWith('flow-1', 'run_no_pr', deadline, 'RUN PR has no result sha for REVIEW');
    expect(h.jobs.dispatch).not.toHaveBeenCalled();
    expect(h.reviews.claimHead).not.toHaveBeenCalled();
  });

  it.each(['QUEUED', 'COMPLETED', 'FAILED'] as const)('F1/AC-14: does not recover stale spec A inserted after spec B reapproval (%s)', async (state) => {
    const h = build();
    const specA = h.record.specSha;
    const specB = 'd'.repeat(40);
    let current = h.record;
    let latest: LatestFlowJob | null = null;
    h.flows.findById.mockImplementation(async () => current);
    h.github.getBranchHead.mockImplementation(async () => current.specSha);
    h.flows.lockById.mockImplementation(async () => current);
    h.steps.latestJobWithIngest.mockImplementation(async () => latest);
    h.steps.markStep.mockImplementation(async () => {
      current = flow({ ...current, state: 'RUNNING', features: [feature({ state: 'RUNNING', currentStep: 'SPEC_REVIEW' })] });
    });
    h.jobs.dispatch.mockImplementation(async (_actor, _project, body) => {
      expect(h.inTransaction()).toBe(false);
      if (body.ref === specA) {
        // Re-ask and approval happen during A's preflight, before its durable insert.
        current = flow({ specSha: specB, approvedAt: NOW });
        latest = { job: job({
          id: 'jA', command: 'AGENT', flowStep: 'SPEC_REVIEW', ref: specA,
          queuedAt: new Date(NOW.getTime() + 1), state,
          agentResult: { status: 'completed', output: '{"findings":[]}', truncated: false, deniedAsks: [], deniedAsksTruncated: false },
        }), ingestSettled: false };
        return { job: { id: 'jA' } };
      }
      latest = { job: job({
        id: 'jB', command: 'AGENT', flowStep: 'SPEC_REVIEW', ref: specB,
        queuedAt: new Date(NOW.getTime() + 2), state: 'QUEUED',
      }), ingestSettled: false };
      return { job: { id: 'jB' } };
    });

    await h.service.advance('flow-1', NOW);
    expect(current).toMatchObject({ state: 'APPROVED', specSha: specB });
    expect(h.wrote()).toBe(false); // A's record phase must skip the new approval.

    await h.service.advance('flow-1', new Date(NOW.getTime() + 3));
    expect(h.jobs.dispatch.mock.calls.map(([, , body]) => body.ref)).toEqual([specA, specB]);
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'flow.step', payload: { step: 'SPEC_REVIEW', jobId: 'jB' },
    }));
    expect(h.activity.record).not.toHaveBeenCalledWith(expect.objectContaining({
      action: 'flow.step', payload: { step: 'SPEC_REVIEW', jobId: 'jA' },
    }));
    expect(h.flows.stop).not.toHaveBeenCalled();
    expect(h.jobs.cancel).not.toHaveBeenCalled();

    // Even A's successful verdict must not start PLAN while B's review remains queued.
    await h.service.advance('flow-1', new Date(NOW.getTime() + 4));
    expect(h.jobs.dispatch).toHaveBeenCalledTimes(2);
  });

  it.each(['STOPPED', 'PENDING'] as const)('does not overwrite a concurrent %s when dispatch refuses', async (state) => {
    const h = planPass();
    h.jobs.dispatch.mockImplementation(async () => {
      h.flows.lockById.mockResolvedValue(flow({ state }));
      throw new ConflictAppException({}, 'fleet.jobs');
    });
    await h.service.advance('flow-1', NOW);
    expect(h.jobs.dispatch).toHaveBeenCalledTimes(1);
    expect(h.wrote()).toBe(false);
  });

  it.each(['missing parent', 'missing flow', 'new approval', 'new sha'] as const)('skips record for a %s', async (change) => {
    const h = build();
    h.jobs.dispatch.mockImplementation(async () => {
      if (change === 'missing parent') h.repos.lockById.mockResolvedValue(null);
      if (change === 'missing flow') h.flows.lockById.mockResolvedValue(null);
      if (change === 'new approval') h.flows.lockById.mockResolvedValue(flow({ approvedAt: NOW }));
      if (change === 'new sha') h.flows.lockById.mockResolvedValue(flow({ specSha: 'd'.repeat(40) }));
      return { job: { id: 'j1' } };
    });
    await h.service.advance('flow-1', NOW);
    expect(h.jobs.dispatch).toHaveBeenCalledTimes(1);
    expect(h.wrote()).toBe(false);
    expect(h.jobs.cancel).not.toHaveBeenCalled();
  });

  it('bounds a dispatch refusal in both the row and activity', async () => {
    const h = planPass();
    h.jobs.dispatch.mockRejectedValue(new ValidationAppException({ reason: 'x'.repeat(3000) }, 'fleet'));
    await h.service.advance('flow-1', NOW);
    const detail = `PLAN: ${'x'.repeat(3000)}`.slice(0, FLOW_STOP_DETAIL_MAX);
    expect(h.flows.stop).toHaveBeenCalledWith('flow-1', 'dispatch_refused', NOW, detail);
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({ detail }) }));
  });

  it('never dispatches an unclaimed REVIEW: the head claim comes first', async () => {
    const h = reviewPass({ claim: { kind: 'busy' } });
    await h.service.advance('flow-1', NOW);
    expect(h.reviews.claimHead).toHaveBeenCalledWith('repo-1', 12, REVIEW_HEAD, NOW);
    expect(h.jobs.dispatch).not.toHaveBeenCalled();
    expect(h.wrote()).toBe(false);
  });

  it('advances the first feature of a multi-feature flow', async () => {
    const h = build({ flow: { features: [feature(), feature({ id: 'feature-2', position: 1 })] } });
    await h.service.advance('flow-1', NOW);
    expect(h.jobs.dispatch).toHaveBeenCalledWith('u1', 'p1', expect.objectContaining({ command: 'AGENT' }),
      expect.objectContaining({ flowId: 'flow-1', flowFeatureId: 'feature-1', flowStep: 'SPEC_REVIEW' }));
  });

  it('dispatch AC-1: sends exactly buildStepDispatch output on behalf of the creator outside a transaction', async () => {
    const h = build();
    await h.service.advance('flow-1', NOW);
    expect(h.jobs.dispatch).toHaveBeenCalledTimes(1);
    expect(h.jobs.dispatch).toHaveBeenCalledWith('u1', 'p1', buildStepDispatch({
      flow: h.record, feature: h.record.features[0], step: 'SPEC_REVIEW',
      remainingCapUsd: '10.0000', reviewAgent: 'explore',
    }), expect.any(Object));
  });

  it('dispatch AC-2: supplies the durable flow link and system audit key', async () => {
    const h = build();
    await h.service.advance('flow-1', NOW);
    expect(h.jobs.dispatch.mock.calls[0]?.[3]).toEqual({
      flowId: 'flow-1', flowStep: 'SPEC_REVIEW', flowFeatureId: 'feature-1', auditKey: 'system.flow.advance',
    });
  });

  it('US-001 AC-11: dispatches SPEC_REVIEW with the feature of a single-feature flow', async () => {
    const h = build();
    await h.service.advance('flow-1', NOW);
    expect(h.jobs.dispatch).toHaveBeenCalledTimes(1);
    expect(h.jobs.dispatch.mock.calls[0]?.[3]).toMatchObject({
      flowId: 'flow-1', flowStep: 'SPEC_REVIEW', flowFeatureId: 'feature-1',
    });
  });

  it('US-001 AC-12: reads the latest job of the feature of a single-feature flow', async () => {
    const h = build();
    await h.service.advance('flow-1', NOW);
    expect(h.steps.latestJobWithIngest).toHaveBeenCalledWith('flow-1', 'feature-1');
  });

  it('dispatch AC-3: marks SPEC_REVIEW RUNNING inside the record transaction', async () => {
    const h = build();
    h.steps.markStep.mockImplementation(async () => { expect(h.inTransaction()).toBe(true); });
    await h.service.advance('flow-1', NOW);
    expect(h.steps.markStep).toHaveBeenCalledWith('flow-1', 'feature-1', 'SPEC_REVIEW', { flowState: 'RUNNING' });
    expect(h.order).toEqual(['repo', 'flow', 'repo', 'flow']);
  });

  it('dispatch AC-4: records flow.started with approval attribution as SYSTEM flow', async () => {
    const h = build();
    await h.service.advance('flow-1', NOW);
    expect(h.activity.record).toHaveBeenCalledWith({
      actorType: 'SYSTEM', actorId: 'flow', action: 'flow.started', entityType: 'flow', entityId: 'flow-1',
      projectId: 'p1', payload: { approvalMode: 'REQUEST', approverId: 'u1' },
    });
  });

  it('US-005 AC-11/12: records accepted THREAD review summaries and keeps the flow RUNNING', async () => {
    const findings = [
      { ...SPEC_FINDING, summary: `first ${'a'.repeat(FLOW_CALL_TEXT_MAX + 40)}` },
      { ...SPEC_FINDING, id: 'F2', summary: `second ${'b'.repeat(FLOW_CALL_TEXT_MAX + 40)}` },
    ];
    const h = build({ flow: { entry: 'THREAD', threadId: 'thread-1', state: 'RUNNING' },
      snapshot: { job: job({ flowStep: 'SPEC_REVIEW', command: 'AGENT', ref: 'a'.repeat(40), state: 'COMPLETED',
        agentResult: { status: 'completed', output: JSON.stringify({ findings }), truncated: false, deniedAsks: [], deniedAsksTruncated: false } }), ingestSettled: true } });
    await h.service.advance('flow-1', NOW);
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'flow.step',
      payload: { step: 'PLAN', jobId: 'j1', accepted: [`first ${'a'.repeat(FLOW_CALL_TEXT_MAX - 6)}`, `second ${'b'.repeat(FLOW_CALL_TEXT_MAX - 7)}`] },
    }));
    expect(h.steps.markStep).toHaveBeenCalledWith('flow-1', 'feature-1', 'PLAN', { flowState: 'RUNNING' });
    expect(h.flows.stop).not.toHaveBeenCalled();
    expect(h.jobs.dispatch).toHaveBeenCalledWith('u1', 'p1', expect.objectContaining({ command: 'PLAN' }), expect.objectContaining({ flowStep: 'PLAN' }));
  });

  it('dispatch AC-5: records the exact flow.step payload in the transaction', async () => {
    const h = build();
    h.activity.record.mockImplementation(async () => { expect(h.inTransaction()).toBe(true); });
    await h.service.advance('flow-1', NOW);
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({
      actorType: 'SYSTEM', actorId: 'flow', action: 'flow.step', payload: { step: 'SPEC_REVIEW', jobId: 'j1' },
    }));
  });

  it('dispatch AC-6: audits the flow write in the record transaction', async () => {
    const h = build();
    h.audit.record.mockImplementation(async () => { expect(h.inTransaction()).toBe(true); });
    await h.service.advance('flow-1', NOW);
    expect(h.audit.record).toHaveBeenCalledWith({
      key: 'system.flow.advance', resourceType: 'flow', resourceId: 'flow-1', projectId: 'p1', summary: expect.any(String),
    });
  });

  it('dispatch AC-7: a RUNNING flow dispatches PLAN and records only flow.step', async () => {
    const h = planPass();
    await h.service.advance('flow-1', NOW);
    expect(h.jobs.dispatch).toHaveBeenCalledWith('u1', 'p1', buildStepDispatch({
      flow: h.record, feature: h.record.features[0], step: 'PLAN', remainingCapUsd: '10.0000', reviewAgent: 'explore',
    }), { flowId: 'flow-1', flowStep: 'PLAN', flowFeatureId: 'feature-1', auditKey: 'system.flow.advance' });
    expect(h.outbox.record).not.toHaveBeenCalled();
    expect(h.activity.record.mock.calls.map(([entry]) => entry.action)).toEqual(['flow.step']);
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({ payload: { step: 'PLAN', jobId: 'j1' } }));
  });

  it('dispatch AC-8: records budget_paused in the same transaction as the stop', async () => {
    const h = planPass();
    const error = new BudgetPausedException({ id: 'b1', scopeType: 'global', scopeId: null, scopeKey: 'global' });
    h.jobs.dispatch.mockRejectedValue(error);
    let stopTransaction: object | null = null;
    let outboxTransaction: object | null = null;
    h.flows.stop.mockImplementation(async () => {
      expect(h.inTransaction()).toBe(true);
      stopTransaction = h.transactionIdentity();
      return h.record;
    });
    h.outbox.record.mockImplementation(async () => {
      expect(h.inTransaction()).toBe(true);
      outboxTransaction = h.transactionIdentity();
    });

    await h.service.advance('flow-1', NOW);

    expect(stopTransaction).not.toBeNull();
    expect(outboxTransaction).toBe(stopTransaction);
    expect(h.flows.stop).toHaveBeenCalledWith('flow-1', 'budget_paused', NOW, 'PLAN: BudgetPausedException');
    expect(h.outbox.record).toHaveBeenCalledExactlyOnceWith({
      type: 'fleet_flow_stopped',
      payload: expect.objectContaining({ flowId: 'flow-1', stopReason: 'budget_paused' }),
      metadata: { projectId: 'p1', eventId: 'flow-1:stopped' },
    });
  });

  it.each([
    ['AC-8', new BudgetPausedException({ id: 'b1', scopeType: 'global', scopeId: null, scopeKey: 'global' }), 'budget_paused', 'PLAN: BudgetPausedException'],
    ['AC-9', new ValidationAppException({ reason: 'specMissing' }, 'fleet'), 'dispatch_refused', 'PLAN: specMissing'],
    ['AC-10', new FleetDispatchException('tools'), 'dispatch_refused', 'PLAN: FleetDispatchException'],
    ['AC-11', new ConflictAppException({}, 'fleet.jobs'), 'dispatch_refused', 'PLAN: ConflictAppException'],
    ['AC-15 not-found', new NotFoundAppException({}, 'fleet.repos'), 'dispatch_refused', 'PLAN: NotFoundAppException'],
    ['AC-15 no reason', new ValidationAppException({}, 'fleet'), 'dispatch_refused', 'PLAN: ValidationAppException'],
    ['AC-15 non-string reason', new ValidationAppException({ reason: 42 }, 'fleet'), 'dispatch_refused', 'PLAN: ValidationAppException'],
  ])('dispatch %s: stops a known refusal with bounded detail', async (_ac, error, reason, detail) => {
    const h = planPass();
    h.jobs.dispatch.mockRejectedValue(error);
    h.flows.stop.mockImplementation(async () => { expect(h.inTransaction()).toBe(true); return h.record; });
    await h.service.advance('flow-1', NOW);
    expect(h.flows.stop).toHaveBeenCalledWith('flow-1', reason, NOW, detail);
    expect(h.steps.markStep).not.toHaveBeenCalled();
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'flow.stopped' }));
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({ key: 'system.flow.advance', resourceType: 'flow' }));
  });

  it('dispatch AC-12/AC-13: propagates unexpected errors without stopping', async () => {
    const h = planPass();
    const error = new Error('unavailable');
    h.jobs.dispatch.mockRejectedValue(error);
    await expect(h.service.advance('flow-1', NOW)).rejects.toBe(error);
    expect(h.jobs.dispatch).toHaveBeenCalledTimes(1);
    expect(h.flows.stop).not.toHaveBeenCalled();
    expect(h.wrote()).toBe(false);
  });

  it('dispatch AC-14: leaves the job running when record sees a re-ask (PENDING)', async () => {
    const h = build();
    h.jobs.dispatch.mockImplementation(async () => {
      h.flows.lockById.mockResolvedValue(flow({ state: 'PENDING' }));
      return { job: { id: 'j1' } };
    });
    await h.service.advance('flow-1', NOW);
    expect(h.jobs.dispatch).toHaveBeenCalledTimes(1);
    expect(h.flows.lockById).toHaveBeenCalledTimes(2);
    expect(h.wrote()).toBe(false);
    expect(h.jobs.cancel).not.toHaveBeenCalled();
    expect(h.jobs.cancelDispatchedForFlowStop).not.toHaveBeenCalled();
    expect(h.jobs.publishCancellation).not.toHaveBeenCalled();
  });

  it('#721: cancels the job it dispatched when the record transaction finds the flow stopped', async () => {
    // The stop committed between the dispatch insert and the record lock: it read the flow's live jobs
    // before this job existed, so the job is this pass's to end.
    const h = build();
    h.jobs.dispatch.mockImplementation(async () => {
      h.flows.lockById.mockResolvedValue(flow({ state: 'STOPPED', stopReason: 'human_stop', endedAt: NOW }));
      return { job: { id: 'j1' } };
    });
    await h.service.advance('flow-1', NOW);
    expect(h.flows.lockById).toHaveBeenCalledTimes(2); // The decide lock, then the record lock: no extra read.
    expect(h.jobs.cancelDispatchedForFlowStop).toHaveBeenCalledExactlyOnceWith('flow-1', 'j1', NOW);
    expect(h.jobs.publishCancellation).toHaveBeenCalledExactlyOnceWith(CANCELLED_J1);
    expect(h.steps.markStep).not.toHaveBeenCalled();
    expect(h.wrote()).toBe(false);
  });

  it('leaves the job alone when its flow runs again by the time the flow is locked', async () => {
    const h = build({ locked: { state: 'RUNNING' } });
    await h.service.cancelOrphanedJob({ id: 'j1', flowId: 'flow-1', projectId: 'project-1' }, NOW);
    expect(h.flows.lockById).toHaveBeenCalledWith('flow-1');
    expect(h.jobs.cancelDispatchedForFlowStop).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
    expect(h.jobs.publishCancellation).not.toHaveBeenCalled();
  });

  it('#730: cancels an orphaned job in a transaction and publishes after the commit', async () => {
    const h = build({ locked: { state: 'STOPPED' } });
    await h.service.cancelOrphanedJob({ id: 'j1', flowId: 'flow-1', projectId: 'project-1' }, NOW);
    // The mocks assert the transaction themselves: cancel inside it, publish outside it.
    expect(h.jobs.cancelDispatchedForFlowStop).toHaveBeenCalledExactlyOnceWith('flow-1', 'j1', NOW);
    expect(h.audit.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      key: 'system.flow.advance', resourceType: 'fleet-job', resourceId: 'j1', projectId: 'project-1',
    }));
    expect(h.jobs.publishCancellation).toHaveBeenCalledExactlyOnceWith(CANCELLED_J1);
  });

  it('#730: records nothing when the job ended before its lock was taken', async () => {
    const h = build({ locked: { state: 'STOPPED' } });
    h.jobs.cancelDispatchedForFlowStop.mockResolvedValue({ cancelled: [], requested: [], live: [], wake: [] });
    await h.service.cancelOrphanedJob({ id: 'j1', flowId: 'flow-1', projectId: 'project-1' }, NOW);
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('#721: records the step and cancels nothing when the flow is still live', async () => {
    const h = build();
    await h.service.advance('flow-1', NOW);
    expect(h.steps.markStep).toHaveBeenCalledWith('flow-1', 'feature-1', 'SPEC_REVIEW', { flowState: 'RUNNING' });
    expect(h.jobs.cancelDispatchedForFlowStop).not.toHaveBeenCalled();
    expect(h.jobs.publishCancellation).not.toHaveBeenCalled();
  });

  it.each(['QUEUED', 'COMPLETED'] as const)('recovers an APPROVED SPEC_REVIEW at approvedAt (%s) without redispatch', async (state) => {
    const h = build({ snapshot: { job: job({ id: 'j1', flowStep: 'SPEC_REVIEW', ref: 'a'.repeat(40), queuedAt: APPROVED_AT, state }), ingestSettled: false } });
    await h.service.advance('flow-1', NOW);
    expect(h.jobs.dispatch).not.toHaveBeenCalled();
    expect(h.steps.markStep).toHaveBeenCalledWith('flow-1', 'feature-1', 'SPEC_REVIEW', { flowState: 'RUNNING' });
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'flow.started' }));
    expect(h.activity.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'flow.step', payload: { step: 'SPEC_REVIEW', jobId: 'j1' } }));
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({ key: 'system.flow.advance', resourceType: 'flow' }));
  });

  it('does not adopt a SPEC_REVIEW from an earlier approval', async () => {
    const h = build({ snapshot: { job: job({ flowStep: 'SPEC_REVIEW', ref: 'a'.repeat(40), queuedAt: new Date(APPROVED_AT.getTime() - 1) }), ingestSettled: false } });
    await h.service.advance('flow-1', NOW);
    expect(h.jobs.dispatch).toHaveBeenCalledTimes(1);
  });

  it('recovers missing RUNNING progress and does not duplicate the recovered activity on the next pass', async () => {
    const h = build({ flow: { state: 'RUNNING', features: [feature()] }, snapshot: { job: job({ id: 'j1', flowStep: 'PLAN', state: 'QUEUED' }), ingestSettled: false } });
    await h.service.advance('flow-1', NOW);
    expect(h.steps.markStep).toHaveBeenCalledWith('flow-1', 'feature-1', 'PLAN', { flowState: 'RUNNING' });
    h.flows.lockById.mockResolvedValue(flow({ state: 'RUNNING', features: [feature({ currentStep: 'PLAN', state: 'RUNNING' })] }));
    await h.service.advance('flow-1', NOW);
    expect(h.steps.markStep).toHaveBeenCalledTimes(1);
    expect(h.activity.record.mock.calls.map(([entry]) => entry.action)).toEqual(['flow.step']);
    expect(h.jobs.dispatch).not.toHaveBeenCalled();
  });

  it.each(['PRD_REVIEW', 'RUN', 'FIX'] as const)('dispatches the exact %s body using durable PLAN/feature data', async (step) => {
    const plan = job({ flowStep: 'PLAN', resultBranch: 'plan/branch', resultSha: 'c'.repeat(40) });
    const previous = step === 'PRD_REVIEW' ? plan : step === 'RUN'
      ? job({ flowStep: 'PRD_REVIEW', agentResult: { status: 'completed', output: '{"findings":[]}', truncated: false, deniedAsks: [], deniedAsksTruncated: false } })
      : job({ flowStep: 'REVIEW' });
    const h = build({
      flow: { state: 'RUNNING', pinnedRunnerId: 'pinned', features: [feature({ state: 'RUNNING', currentStep: previous.flowStep ?? null, prNumber: 12 })] },
      snapshot: { job: previous, ingestSettled: false },
    });
    h.steps.latestJobForStep.mockResolvedValue(plan);
    await h.service.advance('flow-1', NOW);
    expect(h.jobs.dispatch).toHaveBeenCalledWith('u1', 'p1', buildStepDispatch({
      flow: h.record, feature: h.record.features[0], step, remainingCapUsd: '10.0000', reviewAgent: 'explore',
      plan, ...(step === 'PRD_REVIEW' ? { prdEdits: true } : {}), ...(step === 'FIX' ? { pr: { number: 12 } } : {}),
    }), { flowId: 'flow-1', flowStep: step, flowFeatureId: 'feature-1', auditKey: 'system.flow.advance' });
    if (step === 'FIX') expect(h.rulings.ruledItemIds).not.toHaveBeenCalled();
    expect(h.steps.markStep).toHaveBeenCalledWith('flow-1', 'feature-1', step,
      { flowState: 'RUNNING', ...(step === 'FIX' ? { prNumber: 12 } : {}) });
  });

  it('US-009 AC-1: supplies spec review count only for the latest SPEC_REVIEW', async () => {
    const review = job({ flowStep: 'SPEC_REVIEW', ref: 'a'.repeat(40), state: 'COMPLETED',
      agentResult: { status: 'completed', output: JSON.stringify({ findings: [SPEC_FINDING] }), truncated: false, deniedAsks: [], deniedAsksTruncated: false } });
    const h = build({ flow: { state: 'RUNNING', features: [feature({ state: 'RUNNING', currentStep: 'SPEC_REVIEW', callsJobId: 'job-1' })] }, snapshot: { job: review, ingestSettled: true } });
    h.steps.countJobsForStepSince.mockImplementation(async (_flowId, _featureId, step) => step === 'SPEC_REVIEW' ? 1 : 0);
    await h.service.advance('flow-1', NOW);
    expect(h.steps.countJobsForStepSince).toHaveBeenCalledWith('flow-1', 'feature-1', 'SPEC_REVIEW', APPROVED_AT);
    expect(decisions.inputs.at(-1)).toMatchObject({ specReviewCount: 1 });

    const plan = build({ flow: { state: 'RUNNING' }, snapshot: { job: job({ flowStep: 'PLAN', command: 'PLAN', state: 'FAILED' }), ingestSettled: true } });
    await plan.service.advance('flow-1', NOW);
    expect(plan.steps.countJobsForStepSince).not.toHaveBeenCalledWith('flow-1', 'feature-1', 'SPEC_REVIEW', expect.any(Date));
    expect(decisions.inputs.at(-1)).not.toHaveProperty('specReviewCount');
  });

  it('US-009 AC-3/AC-4: dispatches second review at the calls commit sha', async () => {
    const h = build({ flow: { state: 'RUNNING', specSha: 'calls-sha', features: [feature({
      state: 'RUNNING', currentStep: 'SPEC_REVIEW', callsJobId: 'review-1',
    })] }, snapshot: { job: job({ id: 'review-1', flowStep: 'SPEC_REVIEW', ref: 's1', state: 'COMPLETED', queuedAt: new Date(APPROVED_AT.getTime() + 1),
      agentResult: { status: 'completed', output: JSON.stringify({ findings: [SPEC_FINDING] }), truncated: false, deniedAsks: [], deniedAsksTruncated: false } }), ingestSettled: true } });
    h.steps.countJobsForStepSince.mockImplementation(async (_flowId, _featureId, step) => step === 'SPEC_REVIEW' ? 1 : 0);
    h.github.getBranchHead.mockResolvedValue('calls-sha');
    await h.service.advance('flow-1', NOW);
    expect(decisions.inputs.at(-1)).toMatchObject({ latestJob: { id: 'review-1', step: 'SPEC_REVIEW' }, specReviewCount: 1, callsJobId: 'review-1' });
    expect(h.jobs.dispatch).toHaveBeenCalledWith('u1', 'p1', expect.objectContaining({ command: 'AGENT', ref: 'calls-sha' }),
      expect.objectContaining({ flowStep: 'SPEC_REVIEW' }));
  });

  it('US-009 AC-5: dispatches PLAN after two spec reviews', async () => {
    const h = build({ flow: { state: 'RUNNING', features: [feature({ state: 'RUNNING', currentStep: 'SPEC_REVIEW', callsJobId: 'review-1' })] },
      snapshot: { job: job({ id: 'review-1', flowStep: 'SPEC_REVIEW', ref: 'a'.repeat(40), state: 'COMPLETED',
        agentResult: { status: 'completed', output: JSON.stringify({ findings: [SPEC_FINDING] }), truncated: false, deniedAsks: [], deniedAsksTruncated: false } }), ingestSettled: true } });
    h.steps.countJobsForStepSince.mockImplementation(async (_flowId, _featureId, step) => step === 'SPEC_REVIEW' ? 2 : 0);
    await h.service.advance('flow-1', NOW);
    expect(h.jobs.dispatch).toHaveBeenCalledWith('u1', 'p1', expect.objectContaining({ command: 'PLAN' }),
      expect.objectContaining({ flowStep: 'PLAN' }));
  });

  it('US-009 AC-6: passes durable PRD edit marker into the decision', async () => {
    const h = build({ flow: { state: 'RUNNING', features: [feature({ state: 'RUNNING', currentStep: 'PRD_REVIEW', callsJobId: 'prd-job', prdEditsJobId: 'prd-job' })] },
      snapshot: { job: job({ id: 'prd-job', flowStep: 'PRD_REVIEW', command: 'AGENT', state: 'COMPLETED',
        agentResult: { status: 'completed', output: '{"findings":[]}', truncated: false, deniedAsks: [], deniedAsksTruncated: false } }), ingestSettled: true } });
    h.steps.latestJobForStep.mockResolvedValue(job({ flowStep: 'PLAN', command: 'PLAN', resultBranch: 'plan/branch', resultSha: 'plan-sha' }));
    await h.service.advance('flow-1', NOW);
    expect(decisions.inputs.at(-1)).toMatchObject({ prdEditsJobId: 'prd-job' });
    expect(h.jobs.dispatch).toHaveBeenCalledWith('u1', 'p1', expect.objectContaining({ command: 'RUN' }),
      expect.objectContaining({ flowStep: 'RUN' }));
  });

  it('US-009 AC-8: thread PRD_REVIEW includes the PRD edits instruction', async () => {
    const plan = job({ flowStep: 'PLAN', command: 'PLAN' });
    const h = build({ flow: { entry: 'THREAD', threadId: 'thread-1', state: 'RUNNING' },
      snapshot: { job: job({ flowStep: 'PLAN', command: 'PLAN', state: 'COMPLETED' }), ingestSettled: true } });
    h.steps.latestJobForStep.mockResolvedValue(plan);
    // A PLAN with completed clean verdict advances to PRD_REVIEW in the real decision engine.
    h.steps.latestJobWithIngest.mockResolvedValue({ job: job({ flowStep: 'PLAN', command: 'PLAN', state: 'COMPLETED',
      agentResult: { status: 'completed', output: '{"findings":[]}', truncated: false, deniedAsks: [], deniedAsksTruncated: false } }), ingestSettled: true });
    await h.service.advance('flow-1', NOW);
    const task = h.jobs.dispatch.mock.calls[0]?.[2];
    expect(task?.command).toBe('AGENT');
    expect(h.jobs.dispatch.mock.calls[0]?.[3]).toMatchObject({ flowStep: 'PRD_REVIEW' });
    if (task?.command === 'AGENT') expect(task.agent.task).toContain(FLOW_PRD_EDITS_INSTRUCTION);
  });

  describe('mock-flow-checks: the committed mocks in the PRD_REVIEW task', () => {
    const MOCK = '.nax/features/f/mocks/inbox.html';
    const prdReview = async (over: Partial<FleetFlowRecord>, mockPaths: string[], specContent?: string) => {
      const plan = job({ flowStep: 'PLAN', command: 'PLAN', state: 'COMPLETED', resultSha: 'c'.repeat(40),
        agentResult: { status: 'completed', output: '{"findings":[]}', truncated: false, deniedAsks: [], deniedAsksTruncated: false } });
      const h = build({ flow: { state: 'RUNNING', features: [feature({ state: 'RUNNING', currentStep: 'PLAN', mockPaths })], ...over },
        snapshot: { job: plan, ingestSettled: true }, specContent });
      h.steps.latestJobForStep.mockResolvedValue(plan);
      await h.service.advance('flow-1', NOW);
      const body = h.jobs.dispatch.mock.calls[0]?.[2];
      if (body?.command !== 'AGENT') throw new Error('no review was dispatched');
      return { h, task: body.agent.task };
    };

    it('says which paths the published spec of a thread flow names, without the spec text', async () => {
      const { h, task } = await prdReview({ entry: 'THREAD', threadId: 'thread-1' }, [MOCK], `SECRET-SPEC ${MOCK}`);
      expect(h.threads.publishedSpecContent).toHaveBeenCalledWith('thread-1', 'repo-1');
      expect(task).toContain(`- ${MOCK} (named in the spec)`);
      expect(task).not.toContain('SECRET-SPEC');
    });

    it('states the paths without a verdict when the published spec is not found', async () => {
      const { task } = await prdReview({ entry: 'THREAD', threadId: 'thread-1' }, [MOCK]);
      expect(task).toContain(`- ${MOCK}\n`);
      expect(task).not.toContain('named in the spec)');
    });

    it('reads no spec for a flow without a thread', async () => {
      const { h, task } = await prdReview({ entry: 'NAX', threadId: null }, [MOCK], MOCK);
      expect(h.threads.publishedSpecContent).not.toHaveBeenCalled();
      expect(task).toContain(`\n\nMocks committed on this branch:\n- ${MOCK}\n\n`);
    });

    it('reads no spec for a feature without mocks', async () => {
      const { h, task } = await prdReview({ entry: 'THREAD', threadId: 'thread-1' }, []);
      expect(h.threads.publishedSpecContent).not.toHaveBeenCalled();
      expect(task).not.toContain('/mocks/');
      expect(task).not.toContain('Mocks committed on this branch:');
    });
  });

  it('US-009 AC-9: stops a failed SPEC_REVIEW instead of dispatching another pass', async () => {
    const h = build({ flow: { state: 'RUNNING', features: [feature({ state: 'RUNNING', currentStep: 'SPEC_REVIEW' })] },
      snapshot: { job: job({ flowStep: 'SPEC_REVIEW', ref: 'a'.repeat(40), state: 'FAILED', stateReason: 'review failed' }), ingestSettled: true } });
    await h.service.advance('flow-1', NOW);
    expect(h.flows.stop).toHaveBeenCalledWith('flow-1', 'step_failed', NOW, 'SPEC_REVIEW job job-1 FAILED: review failed');
    expect(h.jobs.dispatch).not.toHaveBeenCalled();
  });

  it('US-005 AC-13: stops an exhausted-cap THREAD review before dispatching accepted findings', async () => {
    const findings = [SPEC_FINDING, { ...SPEC_FINDING, id: 'F2', summary: 'Second note' }];
    const h = build({ flow: { entry: 'THREAD', threadId: 'thread-1', state: 'RUNNING', spentUsd: '5.0000', costCapUsd: '5.0000' },
      sum: '5.0000',
      snapshot: { job: job({ flowStep: 'SPEC_REVIEW', command: 'AGENT', ref: 'a'.repeat(40), state: 'COMPLETED',
        agentResult: { status: 'completed', output: JSON.stringify({ findings }), truncated: false, deniedAsks: [], deniedAsksTruncated: false } }), ingestSettled: true } });
    await h.service.advance('flow-1', NOW);
    expect(h.flows.stop).toHaveBeenCalledWith('flow-1', 'cost_cap', NOW, 'spent 5.0000 of cap 5.0000');
    expect(h.jobs.dispatch).not.toHaveBeenCalled();
  });

  it('US-014 AC-1/AC-2: stops at an exhausted cap without dispatching', async () => {
    const h = build({ flow: { costCapUsd: '5.0000', spentUsd: '0.0000' }, sum: '5.0000' });
    await h.service.advance('flow-1', NOW);
    expect(h.flows.stop).toHaveBeenCalledWith('flow-1', 'cost_cap', NOW, 'spent 5.0000 of cap 5.0000');
    expect(h.jobs.dispatch).not.toHaveBeenCalled();
  });

  it('US-014 AC-3: dispatches with the freshly recomputed remaining cap', async () => {
    const h = build({ flow: { costCapUsd: '5' }, sum: '3.5000' });
    await h.service.advance('flow-1', NOW);
    expect(h.jobs.dispatch.mock.calls[0]?.[2].maxCostUsd).toBe(1.5);
  });

  it.each([
    ['disabled creator', { exists: true, disabled: true }],
    ['missing creator', { exists: false, disabled: false }],
  ] as const)('US-014 %s: stops without dispatch', async (_label, creatorAccess) => {
    const h = build({ creatorAccess });
    await h.service.advance('flow-1', NOW);
    expect(h.flows.stop).toHaveBeenCalledWith('flow-1', 'creator_lost_access', NOW, expect.any(String));
    expect(h.jobs.dispatch).not.toHaveBeenCalled();
  });

  it('US-014 AC-6/AC-7: stops when the creator lacks the project dispatch key', async () => {
    const h = build({ creatorKeys: new Set(['project.read']) });
    await h.service.advance('flow-1', NOW);
    expect(h.flows.stop).toHaveBeenCalledWith('flow-1', 'creator_lost_access', NOW, expect.any(String));
    expect(h.permissions.effectiveKeys).toHaveBeenCalledWith({ type: 'USER', id: 'u1' }, { projectId: 'p1' });
    expect(h.jobs.dispatch).not.toHaveBeenCalled();
  });

  it('US-014 AC-8: checks cap before creator access', async () => {
    const h = build({ flow: { costCapUsd: '5.0000' }, sum: '5.0000', creatorAccess: { exists: true, disabled: true } });
    await h.service.advance('flow-1', NOW);
    expect(h.flows.stop).toHaveBeenCalledWith('flow-1', 'cost_cap', NOW, 'spent 5.0000 of cap 5.0000');
    expect(h.steps.creatorAccess).not.toHaveBeenCalled();
    expect(h.jobs.dispatch).not.toHaveBeenCalled();
  });
});

/**
 * US-006 (#477): a handoff flow starts at RUN. The chat run's record travels with that RUN, so the
 * runner can restore the run the flow takes over; without the record the flow stops instead of
 * dispatching a RUN that would build the feature from scratch.
 */
describe('FleetFlowAdvanceService.advance, handoff flows (US-006)', () => {
  const RECORD: HandoffRecordFile[] = [
    { runId: 'run-1', file: 'result.json', mtimeMs: 1_700_000_000_000, content: '{"schemaVersion":1}' },
    { runId: 'run-1', file: 'ledger.md', mtimeMs: 1_700_000_000_000, content: '# ledger' },
  ];

  /** An APPROVED handoff flow: one feature, the chat run's head as its spec sha. */
  const handoffFlow = (over: Partial<FleetFlowFeatureRecord> = {}): Partial<FleetFlowRecord> =>
    ({ features: [feature({ handoff: true, ...over })] });

  it('AC-6: dispatches the handoff RUN with the stored record', async () => {
    const h = build({ flow: handoffFlow(), handoffRecord: RECORD });

    await h.service.advance('flow-1', NOW);

    expect(h.jobs.dispatch).toHaveBeenCalledTimes(1);
    expect(h.flows.findHandoffRecord).toHaveBeenCalledWith('feature-1');
    expect(h.jobs.dispatch.mock.calls[0]?.[3]).toMatchObject({ handoff: RECORD });
  });

  it('AC-7: dispatches a RUN against the flow spec sha', async () => {
    const h = build({ flow: handoffFlow(), handoffRecord: RECORD });

    await h.service.advance('flow-1', NOW);

    expect(h.jobs.dispatch.mock.calls[0]?.[2]).toMatchObject({ command: 'RUN', ref: h.record.specSha });
  });

  it('AC-8: recovers an APPROVED handoff flow whose RUN is already queued', async () => {
    const h = build({
      flow: handoffFlow(),
      snapshot: { job: job({ flowStep: 'RUN', command: 'RUN', state: 'QUEUED', queuedAt: new Date(APPROVED_AT.getTime() + 1_000) }), ingestSettled: false },
    });

    await h.service.advance('flow-1', NOW);

    expect(h.steps.markStep).toHaveBeenCalledWith('flow-1', 'feature-1', 'RUN', { flowState: 'RUNNING' });
    expect(h.flows.stop).not.toHaveBeenCalled();
  });

  it('AC-9: does not dispatch a second RUN while recovering one', async () => {
    const h = build({
      flow: handoffFlow(),
      snapshot: { job: job({ flowStep: 'RUN', command: 'RUN', state: 'QUEUED', queuedAt: new Date(APPROVED_AT.getTime() + 1_000) }), ingestSettled: false },
    });

    await h.service.advance('flow-1', NOW);

    expect(h.jobs.dispatch).not.toHaveBeenCalled();
    expect(h.flows.findHandoffRecord).not.toHaveBeenCalled();
  });

  it('AC-10: stops with dispatch_refused when the handoff record is missing', async () => {
    const h = build({ flow: handoffFlow(), handoffRecord: null });

    await h.service.advance('flow-1', NOW);

    expect(h.flows.findHandoffRecord).toHaveBeenCalledWith('feature-1');
    expect(h.flows.stop).toHaveBeenCalledWith('flow-1', 'dispatch_refused', NOW, 'RUN: handoff record missing');
    expect(h.jobs.dispatch).not.toHaveBeenCalled();
  });

  it('AC-11: an ordinary dispatch carries no handoff key at all', async () => {
    const h = planPass();

    await h.service.advance('flow-1', NOW);

    expect(h.jobs.dispatch).toHaveBeenCalledTimes(1);
    expect(h.jobs.dispatch.mock.calls[0]?.[3]).not.toHaveProperty('handoff');
    expect(Object.keys(h.jobs.dispatch.mock.calls[0]?.[3] ?? {})).not.toContain('handoff');
  });
});

/**
 * US-006: a flow started from a thread records one `fleet_thread_outcome` event per flow activity it
 * writes. The note text is built by the pure builders in `flow-thread-notes.ts`; these cases drive
 * the real decision engine into each activity and check the payload the outbox commits.
 */
describe('FleetFlowAdvanceService thread outcomes (US-006)', () => {
  const outcomeEvents = (h: ReturnType<typeof build>) => h.outbox.record.mock.calls
    .map(([event]) => event)
    .filter((event) => event.type === FLEET_THREAD_OUTCOME);
  const outcome = (h: ReturnType<typeof build>, eventId: string) =>
    outcomeEvents(h).find((event) => event.metadata.eventId === eventId);

  it('AC-1: a stop decision records one thread outcome naming the stop reason and detail', async () => {
    const h = build({ flow: { threadId: 't1', createdByType: 'USER', createdById: 'u1', state: 'RUNNING' } });
    h.outbox.record.mockImplementation(async () => { expect(h.inTransaction()).toBe(true); });
    decisions.forced = { kind: 'stop', reason: 'step_failed', detail: 'PLAN failed' };

    await h.service.advance('flow-1', NOW);

    const events = outcomeEvents(h);
    expect(events).toHaveLength(1);
    expect(events[0]?.metadata).toEqual({ projectId: 'p1', eventId: 'flow-1:stopped' });
    expect(parseThreadOutcomePayload(events[0]?.payload)).toEqual({
      eventId: 'flow-1:stopped', threadId: 't1', projectId: 'p1',
      note: 'Flow flow-1 (f) stopped: step_failed, detail "PLAN failed"',
      wake: true, requester: { type: 'USER', id: 'u1' },
    });
    expect(h.outbox.record).toHaveBeenCalledWith(expect.objectContaining({ type: 'fleet_flow_stopped' }));
  });

  it('names the failed attempt in both stop events, so a stop after a retry is delivered too', async () => {
    const failed = job({ flowStep: 'PLAN', command: 'PLAN', state: 'FAILED', stateReason: 'x', leaseEpoch: 4 });
    const h = build({ flow: { threadId: 't1', state: 'RUNNING' }, snapshot: { job: failed, ingestSettled: false } });

    await h.service.advance('flow-1', NOW);

    const ids = h.outbox.record.mock.calls.map(([event]) => [event.type, event.metadata.eventId]);
    expect(ids).toEqual([
      ['fleet_flow_stopped', 'flow-1:stopped:job-1:4'],
      [FLEET_THREAD_OUTCOME, 'flow-1:stopped:job-1:4'],
    ]);
  });

  it('AC-3: a wait_answer decision records the questions outcome for the flow thread', async () => {
    const findings = [
      { id: 'a1', class: 'ambiguous', summary: 'Need bound', question: 'Which bound?' },
      { id: 'a2', class: 'ambiguous', summary: 'Need owner', question: 'Who owns it?' },
    ];
    const h = build({
      flow: { threadId: 't1', state: 'RUNNING', features: [feature({ state: 'RUNNING', currentStep: 'PRD_REVIEW' })] },
      snapshot: { job: job({ id: 'q9', flowStep: 'PRD_REVIEW', command: 'AGENT', state: 'COMPLETED',
        agentResult: { status: 'completed', output: JSON.stringify({ findings }), truncated: false, deniedAsks: [], deniedAsksTruncated: false } }), ingestSettled: true },
    });

    await h.service.advance('flow-1', NOW);

    const events = outcomeEvents(h);
    expect(events).toHaveLength(1);
    expect(events[0]?.metadata).toEqual({ projectId: 'p1', eventId: 'flow-1:questions:q9' });
    expect(parseThreadOutcomePayload(events[0]?.payload)).toEqual({
      eventId: 'flow-1:questions:q9', threadId: 't1', projectId: 'p1',
      note: 'Flow flow-1 (f) is waiting for an answer at PRD_REVIEW: 2 question(s). Answer them on the flow page.',
      wake: true, requester: { type: 'USER', id: 'u1' },
    });
    expect(h.outbox.record).toHaveBeenCalledWith(expect.objectContaining({ type: 'fleet_flow_questions' }));
  });

  it('AC-4: completing the last feature in writeDecision records the completed outcome with its PR', async () => {
    const h = build({
      flow: { threadId: 't1', state: 'RUNNING', features: [feature({ state: 'RUNNING', currentStep: 'FIX', prNumber: 7 })] },
      snapshot: { job: job({ flowStep: 'FIX', command: 'FIX', fixReady: { markedReady: true } }), ingestSettled: false },
    });

    await h.service.advance('flow-1', NOW);

    const completed = outcome(h, 'flow-1:completed');
    expect(completed?.metadata).toEqual({ projectId: 'p1', eventId: 'flow-1:completed' });
    expect(parseThreadOutcomePayload(completed?.payload)).toEqual({
      eventId: 'flow-1:completed', threadId: 't1', projectId: 'p1',
      note: 'Flow flow-1 (f) completed. PR #7.',
      wake: true, requester: { type: 'USER', id: 'u1' },
    });
  });

  it('AC-5: advance with no active feature and every feature READY records the first-feature completion', async () => {
    const h = build({
      flow: { threadId: 't1', state: 'RUNNING', features: [
        feature({ id: 'feature-2', position: 1, feature: 'g', state: 'READY' }),
        feature({ state: 'READY' }),
      ] },
    });

    await h.service.advance('flow-1', NOW);

    expect(h.steps.complete).toHaveBeenCalledWith('flow-1', NOW);
    const events = outcomeEvents(h);
    expect(events).toHaveLength(1);
    expect(events[0]?.metadata).toEqual({ projectId: 'p1', eventId: 'flow-1:completed' });
    expect(parseThreadOutcomePayload(events[0]?.payload)).toEqual({
      eventId: 'flow-1:completed', threadId: 't1', projectId: 'p1',
      note: 'Flow flow-1 (f) completed.',
      wake: true, requester: { type: 'USER', id: 'u1' },
    });
  });

  it('AC-6: recording a PLAN step records a step outcome naming the step feature', async () => {
    const h = build({
      flow: { threadId: 't1', state: 'RUNNING', features: [
        feature({ state: 'READY' }),
        feature({ id: 'feature-2', position: 1, feature: 'g', state: 'RUNNING', currentStep: 'SPEC_REVIEW' }),
      ] },
    });
    h.jobs.dispatch.mockResolvedValue({ job: { id: 'j9' } });

    await h.service.advance('flow-1', NOW);

    const step = outcome(h, 'flow-1:step:j9');
    expect(step?.metadata).toEqual({ projectId: 'p1', eventId: 'flow-1:step:j9' });
    expect(parseThreadOutcomePayload(step?.payload)).toEqual({
      eventId: 'flow-1:step:j9', threadId: 't1', projectId: 'p1',
      note: 'Flow flow-1 (g): step PLAN started, job j9.',
      wake: false, requester: { type: 'USER', id: 'u1' },
    });
  });

  it('AC-7: recording flow.started records a started outcome for the flow thread', async () => {
    const h = build({ flow: { threadId: 't1', state: 'APPROVED' } });

    await h.service.advance('flow-1', NOW);

    const started = outcome(h, 'flow-1:started');
    expect(started?.metadata).toEqual({ projectId: 'p1', eventId: 'flow-1:started' });
    expect(parseThreadOutcomePayload(started?.payload)).toEqual({
      eventId: 'flow-1:started', threadId: 't1', projectId: 'p1',
      note: 'Flow flow-1 (f) started.',
      wake: false, requester: { type: 'USER', id: 'u1' },
    });
    expect(outcomeEvents(h).map((event) => event.metadata.eventId))
      .toEqual(['flow-1:started', 'flow-1:step:j1']);
  });

  it('AC-8: a ready feature waiting for merge records ready and waiting_merge outcomes with the READY count', async () => {
    const h = build({
      flow: { threadId: 't1', state: 'RUNNING', features: [
        feature({ state: 'RUNNING', currentStep: 'FIX', prNumber: 7 }),
        feature({ id: 'feature-2', position: 1, feature: 'g', dependsOn: ['f'], state: 'PENDING' }),
      ] },
      snapshot: { job: job({ flowStep: 'FIX', command: 'FIX', fixReady: { markedReady: true } }), ingestSettled: false },
    });

    await h.service.advance('flow-1', NOW);

    const events = outcomeEvents(h);
    expect(events.map((event) => event.metadata.eventId)).toEqual([
      'flow-1:ready:feature-1', 'flow-1:waiting_merge:1',
    ]);
    expect(parseThreadOutcomePayload(events[0]?.payload)).toEqual({
      eventId: 'flow-1:ready:feature-1', threadId: 't1', projectId: 'p1',
      note: 'Flow flow-1: feature f is ready (PR #7).',
      wake: false, requester: { type: 'USER', id: 'u1' },
    });
    expect(parseThreadOutcomePayload(events[1]?.payload)).toEqual({
      eventId: 'flow-1:waiting_merge:1', threadId: 't1', projectId: 'p1',
      note: 'Flow flow-1 is waiting for its pull requests to be merged.',
      wake: false, requester: { type: 'USER', id: 'u1' },
    });
  });

  it('AC-8: the decide waiting_merge site counts every READY feature of the locked view', async () => {
    const h = build({
      flow: { threadId: 't1', state: 'RUNNING', features: [
        feature({ state: 'READY' }),
        feature({ id: 'feature-2', position: 1, feature: 'g', state: 'READY' }),
        feature({ id: 'feature-3', position: 2, feature: 'h', dependsOn: ['f', 'g'], state: 'PENDING' }),
      ] },
    });

    await h.service.advance('flow-1', NOW);

    const events = outcomeEvents(h);
    expect(events).toHaveLength(1);
    expect(events[0]?.metadata).toEqual({ projectId: 'p1', eventId: 'flow-1:waiting_merge:2' });
    expect(parseThreadOutcomePayload(events[0]?.payload)).toEqual({
      eventId: 'flow-1:waiting_merge:2', threadId: 't1', projectId: 'p1',
      note: 'Flow flow-1 is waiting for its pull requests to be merged.',
      wake: false, requester: { type: 'USER', id: 'u1' },
    });
  });

  it('AC-9: null-thread stop and wait_answer decisions record no thread outcome', async () => {
    const stopped = build({ flow: { threadId: null, state: 'RUNNING' } });
    decisions.forced = { kind: 'stop', reason: 'step_failed', detail: 'PLAN failed' };
    await stopped.service.advance('flow-1', NOW);
    expect(outcomeEvents(stopped)).toEqual([]);
    expect(stopped.outbox.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'fleet_flow_stopped' }));

    decisions.forced = null;
    const waited = build({
      flow: { threadId: null, state: 'RUNNING', features: [feature({ state: 'RUNNING', currentStep: 'PRD_REVIEW' })] },
      snapshot: { job: job({ id: 'q1', flowStep: 'PRD_REVIEW', command: 'AGENT', state: 'COMPLETED',
        agentResult: { status: 'completed', output: JSON.stringify({ findings: [
          { id: 'a1', class: 'ambiguous', summary: 'Need bound', question: 'Which bound?' },
        ] }), truncated: false, deniedAsks: [], deniedAsksTruncated: false } }), ingestSettled: true },
    });
    await waited.service.advance('flow-1', NOW);
    expect(outcomeEvents(waited)).toEqual([]);
    expect(waited.outbox.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'fleet_flow_questions' }));
  });
});
