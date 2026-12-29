import type { CheckpointRecord, MissionRecord, PhaseRecord } from './domain/mission.domain';

export type ReachedLimit = 'budget' | 'max_phases';

export type NextStep =
  | { do: 'phase'; number: number; attempt: number }
  | { do: 'checkpoint'; number: number; phaseNumber: number }
  | { do: 'stop'; reason: string }
  | { do: 'pause'; reason: string }
  | { do: 'complete' }
  | { do: 'wait' };

const RED_IN_A_ROW = 3;
const IDLE_IN_A_ROW = 3;
/** The first attempt and its one retry. */
const MAX_ATTEMPTS = 2;

/**
 * What a mission does next. `phases` are ordered by number, then attempt. When several reasons
 * hold, the order of the checks below decides.
 */
export function nextStep(
  mission: MissionRecord,
  phases: readonly PhaseRecord[],
  openQuestions: number,
  checkpoints: readonly CheckpointRecord[] = [],
): NextStep {
  const last = phases.at(-1);
  const lastCheckpoint = checkpoints.at(-1);
  if ((last && last.outcome === null) || lastCheckpoint?.outcome === null) return { do: 'wait' };
  const cleanCoverage = last?.outcome === 'green' && checkpoints.some(
    (checkpoint) => checkpoint.outcome === 'clean' && checkpoint.phaseNumber === last.number,
  );
  if (last?.outcome === 'green' && last.status === 'plan_complete' && (mission.reviewModel === null || cleanCoverage)) {
    return { do: 'complete' };
  }
  if (Number(mission.spentUsd) >= Number(mission.costCapUsd)) return { do: 'pause', reason: 'budget' };
  if (!last) return { do: 'phase', number: 1, attempt: 1 };
  if (last.outcome === 'failed' && last.attempt >= MAX_ATTEMPTS) return { do: 'stop', reason: 'phase_failed' };

  const settledCheckpoints = checkpoints.filter((checkpoint) => checkpoint.outcome === 'clean' || checkpoint.outcome === 'findings');
  if (mission.reviewModel !== null && allOfLast(settledCheckpoints, 3, (checkpoint) => checkpoint.outcome === 'findings')) {
    return { do: 'stop', reason: 'review_rounds' };
  }
  if (mission.reviewModel !== null && last.outcome === 'green') {
    const covered = settledCheckpoints.some((checkpoint) => checkpoint.phaseNumber === last.number);
    const lastSettled = settledCheckpoints.at(-1);
    const greenAfter = lastAttempts(phases).filter((phase) => phase.outcome === 'green'
      && phase.number > (lastSettled?.phaseNumber ?? 0));
    const blockedWithoutProgress = last.status === 'blocked' && !last.progressed;
    const failedCheckpointRetry = lastCheckpoint?.outcome === 'failed' && lastCheckpoint.phaseNumber === last.number;
    const due = failedCheckpointRetry || (!covered && (last.status === 'plan_complete'
      || (lastSettled?.outcome === 'findings' && !blockedWithoutProgress)
      || greenAfter.length >= 5));
    if (due) return {
      do: 'checkpoint', number: Math.max(0, ...checkpoints.map((checkpoint) => checkpoint.number)) + 1,
      phaseNumber: last.number,
    };
  }

  const settled = lastAttempts(phases);
  if (allOfLast(settled, RED_IN_A_ROW, (phase) => phase.outcome === 'red')) return { do: 'stop', reason: 'red_phases' };
  if (allOfLast(settled, IDLE_IN_A_ROW, isIdle)) return { do: 'stop', reason: 'no_progress' };
  // A retry reuses its number, so it is not held back by the maximum.
  if (last.outcome === 'failed') return { do: 'phase', number: last.number, attempt: last.attempt + 1 };
  if (last.number >= mission.maxPhases) return { do: 'pause', reason: 'max_phases' };
  // A pause, not a stop: the answers reach the phase that starts after the resume.
  if (last.outcome === 'green' && last.status === 'blocked' && openQuestions > 0) {
    return { do: 'pause', reason: 'waiting_for_answers' };
  }
  return { do: 'phase', number: last.number + 1, attempt: 1 };
}

/** The limit that keeps a live mission from going on, or null. */
export function limitReached(
  mission: MissionRecord, phases: readonly PhaseRecord[], openQuestions: number, checkpoints: readonly CheckpointRecord[],
): ReachedLimit | null {
  if (mission.state !== 'RUNNING' && mission.state !== 'PAUSED') return null;
  const step = nextStep(mission, phases, openQuestions, checkpoints);
  if (step.do === 'pause' && (step.reason === 'budget' || step.reason === 'max_phases')) return step.reason;
  const last = phases.at(-1);
  const lastCheckpoint = checkpoints.at(-1);
  if (Number(mission.spentUsd) >= Number(mission.costCapUsd)
    && ((last !== undefined && last.outcome === null && last.jobId === null)
      || (lastCheckpoint !== undefined && lastCheckpoint.outcome === null && !lastCheckpoint.reviewed && lastCheckpoint.reviewJobId === null))) {
    return 'budget';
  }
  return null;
}

function lastAttempts(phases: readonly PhaseRecord[]): PhaseRecord[] {
  return phases.filter((phase, index) => phases[index + 1]?.number !== phase.number);
}

/** A failed phase is not judged for progress: its retry decides. */
function isIdle(phase: PhaseRecord): boolean {
  return phase.outcome === 'protected_paths' || (phase.outcome !== 'failed' && !phase.progressed);
}

function allOfLast<T>(phases: readonly T[], count: number, matches: (phase: T) => boolean): boolean {
  return phases.length >= count && phases.slice(-count).every(matches);
}
