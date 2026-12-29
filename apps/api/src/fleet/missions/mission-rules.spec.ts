import type { CheckpointOutcome, CheckpointRecord, MissionRecord, PhaseOutcome, PhaseRecord } from './domain/mission.domain';
import { limitReached, nextStep } from './mission-rules';

const mission: MissionRecord = {
  id: 'm1', projectId: 'p1', repoId: 'r1', name: 'demo', branch: 'mission/demo', planPath: 'docs/plan.md', planThreadId: null, planThreadVersion: null, planSha256: null, planBaseSha: null, branchReadyAt: null,
  model: 'provider/model', reviewModel: null, mergeAllowed: false, costCapUsd: '10.0000', maxPhases: 50, phaseTimeoutSec: 3600, protectedPaths: [],
  state: 'RUNNING', stopReason: null, stopDetail: null, spentUsd: '1.0000',
  createdByType: 'USER', createdById: 'u1', approvalRequestId: null,
};

function phase(number: number, outcome: PhaseOutcome | null, over: Partial<PhaseRecord> = {}): PhaseRecord {
  return {
    id: `ph${number}-${over.attempt ?? 1}`, missionId: 'm1', number, attempt: 1, jobId: null, outcome,
    status: outcome === null || outcome === 'failed' ? null : 'done', summary: null, unverified: [],
    progressed: outcome !== null && outcome !== 'failed', headSha: null, givenItemIds: [], ...over,
  };
}

/** Finished phases that progressed unless told otherwise. */
const phases = (...outcomes: PhaseOutcome[]): PhaseRecord[] => outcomes.map((outcome, index) => phase(index + 1, outcome));
const idle = (...outcomes: PhaseOutcome[]): PhaseRecord[] => phases(...outcomes).map((p) => ({ ...p, progressed: false }));
const next = (number: number, attempt = 1) => ({ do: 'phase', number, attempt });
const stop = (reason: string) => ({ do: 'stop', reason });
const pause = (reason: string) => ({ do: 'pause', reason });
const checkpoint = (
  number: number, phaseNumber: number, outcome: CheckpointOutcome | null,
): CheckpointRecord => ({
  id: `cp${number}`, missionId: 'm1', number, phaseNumber, outcome,
  headSha: null, baseSha: null, prNumber: null, prUrl: null, changes: [], violations: [],
  reviewAttempt: 1, reviewJobId: null, reviewed: false, findings: [], ciState: null,
  preparedAt: null, ciReadAt: null, waitSince: null, detail: null, createdAt: new Date(0), finishedAt: null,
  mergeOutcome: null, mergeSha: null,
});
const reviewedMission = { ...mission, reviewModel: 'provider/reviewer' };

describe('limitReached', () => {
  it('AC-6: reports a budget waiting on a checkpoint review with no job', () => {
    expect(limitReached({ ...mission, state: 'PAUSED', spentUsd: '10.0000' }, [phase(1, 'green')], 0, [checkpoint(1, 1, null)])).toBe('budget');
  });
  it('AC-7: reports a budget waiting on an undispatched phase', () => {
    expect(limitReached({ ...mission, state: 'PAUSED', spentUsd: '10.0000' }, [phase(1, null)], 0, [])).toBe('budget');
  });
  it('AC-8: clears an old phase limit after it is raised', () => {
    expect(limitReached({ ...mission, state: 'PAUSED', maxPhases: 2, stopReason: 'max_phases' }, [phase(1, 'green')], 0, [])).toBeNull();
  });
  it('AC-9: does not report a cap for stopped missions', () => {
    expect(limitReached({ ...mission, state: 'STOPPED', spentUsd: '10.0000' }, [phase(1, 'green')], 0, [])).toBeNull();
  });
});

describe('nextStep', () => {
  it('starts with phase 1', () => {
    expect(nextStep(mission, [], 0)).toEqual(next(1));
  });

  it('waits while the last phase has no outcome', () => {
    expect(nextStep(mission, [phase(1, 'green'), phase(2, null)], 0)).toEqual({ do: 'wait' });
  });

  it('goes on after two red phases', () => {
    expect(nextStep(mission, phases('red', 'red'), 0)).toEqual(next(3));
  });

  it('stops after three red phases in a row', () => {
    expect(nextStep(mission, phases('red', 'red', 'red'), 0)).toEqual(stop('red_phases'));
  });

  it('starts the red count again after a green phase', () => {
    expect(nextStep(mission, phases('red', 'red', 'green', 'red'), 0)).toEqual(next(5));
  });

  it('does not count a protected_paths phase as red', () => {
    expect(nextStep(mission, phases('red', 'red', 'protected_paths'), 0)).toEqual(next(4));
  });

  it('stops after three phases without progress', () => {
    expect(nextStep(mission, idle('green', 'green', 'green'), 0)).toEqual(stop('no_progress'));
  });

  it('goes on after two phases without progress', () => {
    expect(nextStep(mission, idle('green', 'green'), 0)).toEqual(next(3));
  });

  it('counts a protected_paths phase as a phase without progress', () => {
    expect(nextStep(mission, phases('protected_paths', 'protected_paths', 'protected_paths'), 0)).toEqual(stop('no_progress'));
  });

  it('retries a failed phase once, under the same number', () => {
    expect(nextStep(mission, phases('green', 'failed'), 0)).toEqual(next(2, 2));
  });

  it('retries a failed phase that follows two phases without progress', () => {
    expect(nextStep(mission, [...idle('green', 'green'), phase(3, 'failed')], 0)).toEqual(next(3, 2));
  });

  it('stops when the retry fails too', () => {
    expect(nextStep(mission, [phase(1, 'failed'), phase(1, 'failed', { attempt: 2 })], 0)).toEqual(stop('phase_failed'));
  });

  it('counts only the last attempt of each number', () => {
    const history = [phase(1, 'red'), phase(2, 'red'), phase(3, 'failed'), phase(3, 'red', { attempt: 2 })];
    expect(nextStep(mission, history, 0)).toEqual(stop('red_phases'));
  });

  it('AC-1: checkpoints after five green done phases', () => {
    const history = phases('green', 'green', 'green', 'green', 'green');
    expect(nextStep(reviewedMission, history, 0, [])).toEqual({ do: 'checkpoint', number: 1, phaseNumber: 5 });
  });

  it('AC-2: waits until five green phases before checkpoint', () => {
    const history = phases('green', 'green', 'green', 'green');
    expect(nextStep(reviewedMission, history, 0, [])).toEqual(next(5));
    expect(nextStep(reviewedMission, [...history, phase(5, 'green')], 0, [])).toEqual({ do: 'checkpoint', number: 1, phaseNumber: 5 });
  });

  it('AC-3: checkpoints a green plan-complete phase', () => {
    expect(nextStep(reviewedMission, [phase(1, 'green', { status: 'plan_complete' })], 0, [])).toEqual({ do: 'checkpoint', number: 1, phaseNumber: 1 });
  });

  it('AC-4: completes plan-complete phase covered by clean checkpoint', () => {
    const complete = [phase(1, 'green', { status: 'plan_complete' })];
    expect(nextStep(reviewedMission, complete, 0, [checkpoint(1, 1, 'clean')])).toEqual({ do: 'complete' });
    expect(nextStep(reviewedMission, complete, 0, [])).toEqual({ do: 'checkpoint', number: 1, phaseNumber: 1 });
  });

  it('AC-5: old mission completes without review model', () => {
    const complete = [phase(1, 'green', { status: 'plan_complete' })];
    expect(nextStep(mission, complete, 0, [])).toEqual({ do: 'complete' });
    expect(nextStep(reviewedMission, complete, 0, [])).toEqual({ do: 'checkpoint', number: 1, phaseNumber: 1 });
  });

  it('AC-6: budget takes precedence over an unpaid checkpoint', () => {
    expect(nextStep({ ...reviewedMission, spentUsd: '10.0000' }, [phase(1, 'green', { status: 'plan_complete' })], 0, [])).toEqual(pause('budget'));
  });

  it('AC-7: schedules another checkpoint after findings', () => {
    expect(nextStep(reviewedMission, [phase(1, 'green'), phase(2, 'green')], 0, [checkpoint(1, 1, 'findings')])).toEqual({ do: 'checkpoint', number: 2, phaseNumber: 2 });
  });

  it('AC-8: red phase after findings proceeds to next phase', () => {
    const findings = [checkpoint(1, 1, 'findings')];
    expect(nextStep(reviewedMission, [phase(1, 'green'), phase(2, 'red')], 0, findings)).toEqual(next(3));
    expect(nextStep(reviewedMission, [phase(1, 'green'), phase(2, 'red'), phase(3, 'green')], 0, findings))
      .toEqual({ do: 'checkpoint', number: 2, phaseNumber: 3 });
  });

  it('AC-9: blocked green phase after findings pauses for answers', () => {
    const findings = [checkpoint(1, 1, 'findings')];
    expect(nextStep(reviewedMission, [phase(1, 'green'), phase(2, 'green', { status: 'blocked', progressed: false })], 1, findings)).toEqual(pause('waiting_for_answers'));
    expect(nextStep(reviewedMission, [phase(1, 'green'), phase(2, 'green', { status: 'blocked', progressed: true })], 0, findings))
      .toEqual({ do: 'checkpoint', number: 2, phaseNumber: 2 });
  });

  it('AC-10: stops after three consecutive findings checkpoints', () => {
    expect(nextStep(reviewedMission, [phase(1, 'green')], 0, [checkpoint(1, 1, 'findings'), checkpoint(2, 1, 'findings'), checkpoint(3, 1, 'findings')])).toEqual(stop('review_rounds'));
  });

  it('AC-11: clean checkpoint covering last phase suppresses another review', () => {
    const history = [phase(1, 'green'), phase(2, 'green')];
    expect(nextStep(reviewedMission, history, 0, [checkpoint(1, 1, 'findings')]))
      .toEqual({ do: 'checkpoint', number: 2, phaseNumber: 2 });
    expect(nextStep(reviewedMission, history, 0, [checkpoint(1, 1, 'findings'), checkpoint(2, 2, 'clean')])).toEqual(next(3));
    expect(nextStep(reviewedMission, history, 0, [checkpoint(1, 1, 'findings'), checkpoint(2, 2, 'clean'), checkpoint(3, 2, 'findings')])).toEqual(next(3));
  });

  it('AC-12: failed checkpoint is retried for the same phase with next number', () => {
    expect(nextStep(reviewedMission, [phase(1, 'green')], 0, [checkpoint(1, 1, 'failed')])).toEqual({ do: 'checkpoint', number: 2, phaseNumber: 1 });
  });

  it('AC-13: checkpoint takes precedence at max phase count', () => {
    const history = phases('green', 'green', 'green', 'green', 'green');
    expect(nextStep({ ...reviewedMission, maxPhases: 5 }, history, 0, [])).toEqual({ do: 'checkpoint', number: 1, phaseNumber: 5 });
  });

  it('AC-14: waits while latest checkpoint is unsettled', () => {
    expect(nextStep(reviewedMission, [phase(1, 'green')], 0, [checkpoint(1, 1, null)])).toEqual({ do: 'wait' });
  });

  it('completes on a green phase that reports the plan complete', () => {
    expect(nextStep(mission, [phase(1, 'green', { status: 'plan_complete' })], 0)).toEqual({ do: 'complete' });
  });

  it('does not complete on a red phase that reports the plan complete', () => {
    expect(nextStep(mission, [phase(1, 'red', { status: 'plan_complete' })], 0)).toEqual(next(2));
  });

  it('pauses to wait for answers when blocked with an open question', () => {
    expect(nextStep(mission, [phase(1, 'green', { status: 'blocked' })], 1)).toEqual(pause('waiting_for_answers'));
  });

  it('goes on when blocked with no open question', () => {
    expect(nextStep(mission, [phase(1, 'green', { status: 'blocked' })], 0)).toEqual(next(2));
  });

  it('pauses when the spent amount reaches the cap', () => {
    expect(nextStep({ ...mission, spentUsd: '10.0000' }, phases('green'), 0)).toEqual(pause('budget'));
  });

  it('pauses after the last allowed phase number', () => {
    const history = phases(...Array.from({ length: 50 }, () => 'green' as const));
    expect(nextStep(mission, history, 0)).toEqual(pause('max_phases'));
  });

  it('retries a failed phase that has the last allowed number', () => {
    expect(nextStep({ ...mission, maxPhases: 2 }, phases('green', 'failed'), 0)).toEqual(next(2, 2));
  });

  describe('when several reasons hold, the first wins', () => {
    const spent = { ...mission, spentUsd: '10.0000' };

    it('complete before budget', () => {
      expect(nextStep(spent, [phase(1, 'green', { status: 'plan_complete' })], 0)).toEqual({ do: 'complete' });
    });

    it('budget before phase_failed', () => {
      expect(nextStep(spent, [phase(1, 'failed', { attempt: 2 })], 0)).toEqual(pause('budget'));
    });

    it('red_phases before no_progress', () => {
      expect(nextStep(mission, idle('red', 'red', 'red'), 0)).toEqual(stop('red_phases'));
    });

    it('no_progress before waiting_for_answers', () => {
      const history = idle('green', 'green', 'green').map((p) => ({ ...p, status: 'blocked' as const }));
      expect(nextStep(mission, history, 1)).toEqual(stop('no_progress'));
    });

    it('max_phases before waiting_for_answers: no phase is left to read an answer', () => {
      expect(nextStep({ ...mission, maxPhases: 1 }, [phase(1, 'green', { status: 'blocked' })], 1)).toEqual(pause('max_phases'));
    });
  });
});
