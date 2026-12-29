import { ValidationAppException } from '@nathapp/nestjs-common';
import type { MissionRecord } from './domain/mission.domain';
import {
  floorPassed, limitsOf, planLimitChange, sameLimits,
  type ChangeLimitsInput, type MissionLimits,
} from './mission-limits';

const mission: MissionRecord = {
  id: 'm1', projectId: 'p1', repoId: 'r1', name: 'demo', branch: 'mission/demo', planPath: 'docs/plan.md',
  planThreadId: null, planThreadVersion: null, planSha256: null, planBaseSha: null, branchReadyAt: null,
  model: 'provider/model', reviewModel: 'provider/reviewer', mergeAllowed: false, costCapUsd: '10.0000',
  maxPhases: 50, phaseTimeoutSec: 3600, protectedPaths: [], state: 'RUNNING', stopReason: null, stopDetail: null,
  spentUsd: '1.0000', createdByType: 'USER', createdById: 'u1', approvalRequestId: null,
};
/** A mission that started before checkpoints, so it has no review model. */
const unreviewed: MissionRecord = { ...mission, reviewModel: null };

const LIMITS: MissionLimits = {
  costCapUsd: '10.0000', maxPhases: 50, model: 'provider/model', reviewModel: 'provider/reviewer',
};

/** The reason the change was refused, and the prefix it was refused under. */
function refusal(input: ChangeLimitsInput, record: MissionRecord = mission): { reason: string | undefined; prefix: string | undefined } {
  try {
    planLimitChange(record, input);
  } catch (error) {
    expect(error).toBeInstanceOf(ValidationAppException);
    const { prefix, args } = error as ValidationAppException;
    return { prefix, reason: (args as { reason?: string } | undefined)?.reason };
  }
  throw new Error('expected the change to be refused');
}

describe('limitsOf', () => {
  it('reads the limits of a mission and leaves the rest of the row out', () => {
    expect(limitsOf(mission)).toEqual(LIMITS);
    expect(limitsOf(unreviewed).reviewModel).toBeNull();
  });
});

describe('sameLimits', () => {
  it('answers true for the same limits and false when any one of them differs', () => {
    expect(sameLimits(LIMITS, { ...LIMITS })).toBe(true);
    expect(sameLimits(LIMITS, { ...LIMITS, costCapUsd: '10.0001' })).toBe(false);
    expect(sameLimits(LIMITS, { ...LIMITS, maxPhases: 51 })).toBe(false);
    expect(sameLimits(LIMITS, { ...LIMITS, model: 'provider/other' })).toBe(false);
    expect(sameLimits(LIMITS, { ...LIMITS, reviewModel: null })).toBe(false);
  });

  it('reads a budget by its value, not by the way it is written', () => {
    expect(sameLimits(LIMITS, { ...LIMITS, costCapUsd: '10' })).toBe(true);
  });
});

describe('planLimitChange', () => {
  it('AC-1: lowers a budget without asking, with four decimal places', () => {
    const change = planLimitChange(mission, { costCapUsd: 5 });
    expect(change.needsApproval).toBe(false);
    expect(change.after.costCapUsd).toBe('5.0000');
    expect(change.before).toEqual(LIMITS);
  });

  it.each<[string, ChangeLimitsInput]>([
    ['a higher budget', { costCapUsd: 20 }],
    ['more phases', { maxPhases: 60 }],
    ['another model', { model: 'provider/other' }],
    ['another review model', { reviewModel: 'provider/other-review' }],
  ])('AC-2: asks for %s', (_label, input) => {
    expect(planLimitChange(mission, input).needsApproval).toBe(true);
  });

  it('AC-3: asks for a change that raises one limit and lowers the other, and holds both', () => {
    const change = planLimitChange(mission, { costCapUsd: 20, maxPhases: 40 });
    expect(change.needsApproval).toBe(true);
    expect(change.after).toEqual({ ...LIMITS, costCapUsd: '20.0000', maxPhases: 40 });
  });

  it('AC-4: refuses a change after which nothing differs', () => {
    expect(refusal({ costCapUsd: 10, maxPhases: 50, model: 'provider/model', reviewModel: 'provider/reviewer' }))
      .toEqual({ prefix: 'fleet.missions.input', reason: 'unchanged' });
  });

  it('AC-4: refuses an input without fields', () => {
    expect(refusal({})).toEqual({ prefix: 'fleet.missions.input', reason: 'unchanged' });
  });

  it.each([0, 1000.01, 1.23456, '0', '1000.01', '1.23456'])('AC-5: refuses the budget %j', (costCapUsd) => {
    expect(refusal({ costCapUsd })).toEqual({ prefix: 'fleet.missions.input', reason: 'costCapUsd' });
  });

  it.each([0, 201, 2.5])('AC-5: refuses the phases %j', (maxPhases) => {
    expect(refusal({ maxPhases })).toEqual({ prefix: 'fleet.missions.input', reason: 'maxPhases' });
  });

  it('checks the models by the rules of a start, each under its own reason', () => {
    expect(refusal({ model: 'acp:codex/x' })).toEqual({ prefix: 'fleet.missions.input', reason: 'model' });
    expect(refusal({ model: 'provider/model' })).toEqual({ prefix: 'fleet.missions.input', reason: 'unchanged' });
    expect(refusal({ reviewModel: 'provider' })).toEqual({ prefix: 'fleet.missions.input', reason: 'reviewModel' });
  });

  it('AC-6: refuses a model that becomes the review model, the option part aside', () => {
    const reviewed: MissionRecord = { ...mission, model: 'openai/y', reviewModel: 'openai/x' };
    expect(refusal({ model: 'openai/x[high]' }, reviewed))
      .toEqual({ prefix: 'fleet.missions.input', reason: 'reviewModel' });
  });

  it('AC-7: refuses to give a review model to a mission that has none', () => {
    expect(refusal({ reviewModel: 'provider/other-review' }, unreviewed))
      .toEqual({ prefix: 'fleet.missions.input', reason: 'reviewModel' });
  });

  it('AC-8: changes the model of a mission without a review model and keeps the review model null', () => {
    const change = planLimitChange(unreviewed, { model: 'provider/other' });
    expect(change.after).toEqual({ ...LIMITS, model: 'provider/other', reviewModel: null });
    expect(change.needsApproval).toBe(true);
  });

  it('keeps every field the input does not name', () => {
    expect(planLimitChange(mission, { maxPhases: 20 }).after).toEqual({ ...LIMITS, maxPhases: 20 });
  });
});

describe('floorPassed', () => {
  it('AC-9: answers the budget of a lowering below the spend, and allows one equal to it', () => {
    const progress = { spentUsd: '2.0000', lastPhase: 3 };
    expect(floorPassed({ ...LIMITS, costCapUsd: '1.9999' }, LIMITS, progress)).toBe('costCapUsd');
    expect(floorPassed({ ...LIMITS, costCapUsd: '2.0000' }, LIMITS, progress)).toBeNull();
  });

  it('AC-10: answers the phases of a lowering below the last phase, and allows as many', () => {
    const progress = { spentUsd: '1.0000', lastPhase: 5 };
    expect(floorPassed({ ...LIMITS, maxPhases: 4 }, { ...LIMITS, maxPhases: 6 }, progress)).toBe('maxPhases');
    expect(floorPassed({ ...LIMITS, maxPhases: 5 }, { ...LIMITS, maxPhases: 6 }, progress)).toBeNull();
  });

  it('AC-11: looks at the budget first when both floors are passed', () => {
    expect(floorPassed(
      { ...LIMITS, costCapUsd: '1.9999', maxPhases: 4 },
      { ...LIMITS, maxPhases: 50 },
      { spentUsd: '2.0000', lastPhase: 10 },
    )).toBe('costCapUsd');
  });

  it('AC-12: ignores a budget the change did not touch, even when the spend is above it', () => {
    expect(floorPassed(
      { ...LIMITS, costCapUsd: '1.0000', maxPhases: 60 },
      { ...LIMITS, costCapUsd: '1.0000', maxPhases: 50 },
      { spentUsd: '2.0000', lastPhase: 3 },
    )).toBeNull();
  });

  it('ignores the phases a change did not touch, even when more phases are claimed than they allow', () => {
    expect(floorPassed(
      { ...LIMITS, costCapUsd: '20.0000', maxPhases: 5 },
      { ...LIMITS, maxPhases: 5 },
      { spentUsd: '2.0000', lastPhase: 10 },
    )).toBeNull();
  });
});
