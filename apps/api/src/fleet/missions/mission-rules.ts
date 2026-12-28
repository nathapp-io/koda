import type { MissionRecord, PhaseRecord } from './domain/mission.domain';

export type NextStep =
  | { do: 'phase'; number: number; attempt: number }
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
export function nextStep(mission: MissionRecord, phases: readonly PhaseRecord[], openQuestions: number): NextStep {
  const last = phases.at(-1);
  if (last && last.outcome === null) return { do: 'wait' };
  if (last?.outcome === 'green' && last.status === 'plan_complete') return { do: 'complete' };
  if (Number(mission.spentUsd) >= Number(mission.costCapUsd)) return { do: 'stop', reason: 'budget' };
  if (!last) return { do: 'phase', number: 1, attempt: 1 };
  if (last.outcome === 'failed' && last.attempt >= MAX_ATTEMPTS) return { do: 'stop', reason: 'phase_failed' };

  const settled = lastAttempts(phases);
  if (allOfLast(settled, RED_IN_A_ROW, (phase) => phase.outcome === 'red')) return { do: 'stop', reason: 'red_phases' };
  if (allOfLast(settled, IDLE_IN_A_ROW, isIdle)) return { do: 'stop', reason: 'no_progress' };
  // A retry reuses its number, so it is not held back by the maximum.
  if (last.outcome === 'failed') return { do: 'phase', number: last.number, attempt: last.attempt + 1 };
  if (last.number >= mission.maxPhases) return { do: 'stop', reason: 'max_phases' };
  // A pause, not a stop: the answers reach the phase that starts after the resume.
  if (last.outcome === 'green' && last.status === 'blocked' && openQuestions > 0) {
    return { do: 'pause', reason: 'waiting_for_answers' };
  }
  return { do: 'phase', number: last.number + 1, attempt: 1 };
}

function lastAttempts(phases: readonly PhaseRecord[]): PhaseRecord[] {
  return phases.filter((phase, index) => phases[index + 1]?.number !== phase.number);
}

/** A failed phase is not judged for progress: its retry decides. */
function isIdle(phase: PhaseRecord): boolean {
  return phase.outcome === 'protected_paths' || (phase.outcome !== 'failed' && !phase.progressed);
}

function allOfLast(phases: readonly PhaseRecord[], count: number, matches: (phase: PhaseRecord) => boolean): boolean {
  return phases.length >= count && phases.slice(-count).every(matches);
}
