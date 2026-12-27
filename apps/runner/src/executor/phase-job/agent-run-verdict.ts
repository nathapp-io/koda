import type { SnapshotEventPayload } from '@nathapp/fleet-protocol';
import type { Verdict } from '../../verdict/run-verdict';
import { fitAgentResult, readAgentResult } from '../agent-job/agent-result';

export interface AgentRunVerdict {
  readonly verdict: Verdict;
  readonly snapshot: SnapshotEventPayload;
  readonly workflow: undefined;
}

/**
 * How an `nax agents run` job (AGENT, and a mission's PHASE) ends. `failure` is what went wrong after a PHASE's agent,
 * and it outranks a cancel: a process that would not end, or changed git settings, must show on the job.
 * A PHASE whose agent completed goes on to `finishPhase`, which replaces this snapshot with its result.
 */
export async function agentRunVerdict(jobDir: string, cancelled: boolean, failure: string | undefined): Promise<AgentRunVerdict> {
  const read = await readAgentResult(jobDir);
  const agentResult = read.ok ? fitAgentResult(read.result) : undefined;
  const snapshot: SnapshotEventPayload = agentResult === undefined ? {} : {
    agentResult,
    ...(agentResult.costUsd !== undefined ? { costSpentUsd: agentResult.costUsd } : {}),
  };
  const end = (verdict: Verdict): AgentRunVerdict => ({ verdict, snapshot, workflow: undefined });
  if (failure !== undefined) return end({ state: 'FAILED', reason: failure });
  if (cancelled) return end({ state: 'CANCELLED', reason: null });
  if (!read.ok) return end({ state: 'FAILED', reason: `agent result unreadable${read.stderrLine ? `: ${read.stderrLine}` : ''}` });
  if (agentResult?.status === 'completed') return end({ state: 'COMPLETED', reason: null });
  return end({ state: 'FAILED', reason: `agent ${agentResult?.status}` });
}
