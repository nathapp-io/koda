import type { PhaseJobResult, SnapshotEventPayload } from '@nathapp/fleet-protocol';
import type { Journal } from '../../journal/journal';
import type { JobRow } from '../../journal/types';
import type { Verdict } from '../../verdict/run-verdict';
import type { JobExecutor } from '../job-executor';
import { agentRunVerdict, type AgentRunVerdict } from './agent-run-verdict';
import type { GateWatch } from './gate-watch';

export { fitPhaseSnapshot } from './phase-result';

/**
 * How an `agents run` job is judged. A phase whose agent completed is not CANCELLED here: `finishPhase` decides that,
 * since its commit may already be on the remote.
 */
export async function judgeAgentRun(row: JobRow, cancelled: boolean, failure: string | undefined): Promise<AgentRunVerdict> {
  if (row.command !== 'PHASE') return agentRunVerdict(row.jobDir, cancelled, failure);
  const judged = await agentRunVerdict(row.jobDir, false, failure);
  if (judged.verdict.state === 'COMPLETED' || !cancelled || row.resultSha !== null) return judged;
  return agentRunVerdict(row.jobDir, true, failure);
}

export interface PhaseFinishInput {
  readonly row: JobRow;
  readonly executor: Pick<JobExecutor, 'readPhaseReport' | 'pushPhase'>;
  readonly journal: Pick<Journal, 'updateJob'>;
  readonly gates: Pick<GateWatch, 'sweep' | 'failure'>;
  readonly isCancelled: () => boolean;
  readonly isHalted: () => boolean;
}

export interface PhaseFinish {
  readonly verdict: Verdict;
  /** The snapshot of a phase that has a result; absent, the agent's own stands. */
  readonly snapshot?: SnapshotEventPayload;
  /** The pushed commit, or nulls. */
  readonly result: { readonly branch: string | null; readonly sha: string | null };
}

const failed = (reason: string): Verdict => ({ state: 'FAILED', reason });
const CANCELLED: Verdict = { state: 'CANCELLED', reason: null };

const snapshotOf = (phaseResult: PhaseJobResult): SnapshotEventPayload =>
  ({ phaseResult, ...(phaseResult.costUsd ? { costSpentUsd: phaseResult.costUsd } : {}) });

/**
 * How a phase whose agent completed ends: every process of the job ended, the result read, and the commit pushed. A
 * row that holds a pushed sha is not pushed again, and no cancel undoes it. A cancelled phase sends nothing; the push
 * step still says whether an earlier send arrived. Null when halted: report nothing.
 */
export async function finishPhase(input: PhaseFinishInput): Promise<PhaseFinish | null> {
  const { row, executor, journal, gates, isHalted } = input;
  const recorded = { branch: row.resultBranch, sha: row.resultSha };
  const pushed = row.resultSha !== null;
  const cancelled = (): boolean => !pushed && input.isCancelled();
  const end = (verdict: Verdict, result?: PhaseJobResult, to = recorded): PhaseFinish =>
    ({ verdict, result: to, ...(result ? { snapshot: snapshotOf(result) } : {}) });
  const ended = await gates.sweep(row);
  if (isHalted()) return null;
  if (!ended) return end(failed(gates.failure ?? 'leftover processes: check failed'));
  const report = await executor.readPhaseReport(row);
  if (isHalted()) return null;
  if (report.kind === 'failed') return end(cancelled() ? CANCELLED : failed(report.reason));
  const { result, unavailable } = report;
  const verdict: Verdict = unavailable === null ? { state: 'COMPLETED', reason: null } : failed(`gates unavailable: ${unavailable}`);
  if (pushed) return end(verdict, result);
  // Missions §4 step 5: a phase that changed a protected path pushes nothing.
  if (result.outcome === 'protected_paths') return cancelled() ? end(CANCELLED) : end(verdict, result);
  const push = await executor.pushPhase(row, { isCancelled: input.isCancelled, isHalted });
  // After a halt the journal may be closed; the next daemon finds the remote already at the commit.
  if (push.kind === 'halted' || isHalted()) return null;
  if (push.kind === 'cancelled') return end(CANCELLED);
  if (push.kind === 'failed') return cancelled() ? end(CANCELLED) : end(failed(push.reason), result);
  const to = { branch: row.assign.phase?.branch ?? row.branch, sha: push.sha };
  journal.updateJob(row.jobId, row.leaseEpoch, { resultBranch: to.branch, resultSha: to.sha });
  return end(verdict, result, to);
}
