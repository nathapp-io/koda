import { PHASE_RESULT_LIMITS, type PhaseJobResult } from '../common/phase-jobs';
import { MISSION_STOPPED_REASON } from '../jobs/fleet-jobs.service';
import type { FleetJobRecord } from '../jobs/domain/fleet-job.domain';
import type { NewMissionItem, PhaseOutcome, PhaseRecord, PhaseResult } from './domain/mission.domain';
import { agentBlock, agentLine, readPhaseReport, type PhaseReport } from './phase-report';

/** How the runner starts the reason of a job whose gates could not answer. */
const GATES_UNAVAILABLE_PREFIX = 'gates unavailable';

/** What the end of a phase job does to its mission, beside finishing the phase. */
export type MissionEffect = { kind: 'gates_unavailable'; detail: string } | { kind: 'pause' } | null;

export interface PhaseEnding {
  result: PhaseResult;
  items: NewMissionItem[];
  effect: MissionEffect;
}

function effectOf(job: FleetJobRecord): MissionEffect {
  if (job.state === 'COMPLETED') return null;
  if (job.state === 'FAILED' && job.stateReason?.startsWith(GATES_UNAVAILABLE_PREFIX)) {
    return { kind: 'gates_unavailable', detail: agentLine(job.stateReason, 2_000) };
  }
  // A budget or a disabled runner cancels without a requester; a mission stop says so in its reason.
  return job.cancelRequestedById && job.cancelReason !== MISSION_STOPPED_REASON ? { kind: 'pause' } : null;
}

function needsPerson({ violations, diff }: PhaseJobResult): string {
  const paths = violations.map((path) => `- ${agentLine(path, PHASE_RESULT_LIMITS.maxViolationPathChars)}`);
  return [
    'The phase changed protected files, so nothing was pushed.',
    'Paths:',
    ...paths,
    ...(diff ? ['', 'Diff:', agentBlock(diff, PHASE_RESULT_LIMITS.maxDiffBytes)] : []),
  ].join('\n');
}

function resultOf(job: FleetJobRecord, outcome: PhaseOutcome, report: PhaseReport | null): PhaseResult {
  // Only a judged phase that pushed something can have made progress.
  const judged = outcome === 'green' || outcome === 'red';
  return {
    outcome,
    status: report?.status ?? null,
    summary: report?.summary ?? null,
    unverified: report?.unverified ?? [],
    progressed: judged && report !== null && (job.phaseResult?.progressed ?? false),
    headSha: job.resultSha,
  };
}

/** A terminal phase job as the phase it finishes. */
export function phaseEnding(phase: PhaseRecord, job: FleetJobRecord): PhaseEnding {
  const judged = job.state === 'COMPLETED' ? job.phaseResult ?? null : null;
  const outcome: PhaseOutcome = judged?.outcome ?? 'failed';
  const report = job.phaseResult ? readPhaseReport(job.phaseResult.output) : null;
  const item = (kind: NewMissionItem['kind'], text: string): NewMissionItem =>
    ({ missionId: phase.missionId, phaseId: phase.id, kind, text });
  return {
    result: resultOf(job, outcome, report),
    items: [
      ...(report?.questions ?? []).map((question) => item('question', question)),
      ...(judged?.outcome === 'protected_paths' ? [item('needs_person', needsPerson(judged))] : []),
    ],
    effect: effectOf(job),
  };
}
