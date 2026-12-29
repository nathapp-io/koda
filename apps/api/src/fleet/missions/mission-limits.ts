import { ValidationAppException } from '@nathapp/nestjs-common';
import { isValidCostCapUsd } from '../flows/flow-input';
import type { MissionRecord } from './domain/mission.domain';
import { MISSION_MAX_PHASES, checkModel, checkReviewModel } from './mission-input';

/** The limits of a mission a person may change: its budget, its number of phases and its two models. */
export interface MissionLimits { costCapUsd: string; maxPhases: number; model: string; reviewModel: string | null }

/** The fields a caller may change; a field that is absent keeps its value. */
export interface ChangeLimitsInput { costCapUsd?: number | string; maxPhases?: number; model?: string; reviewModel?: string }

export interface LimitChange { before: MissionLimits; after: MissionLimits; needsApproval: boolean }

/** `lastPhase` is the highest phase number the mission has claimed, 0 for none. */
export interface LimitProgress { spentUsd: string; lastPhase: number }

function fail(reason: string): never {
  throw new ValidationAppException({ reason }, 'fleet.missions.input');
}

/** Money as whole units of 0.0001 USD, so that no comparison rides on a float. */
function tenThousandths(usd: string): number {
  return Math.round(Number(usd) * 10_000);
}

export function limitsOf(mission: MissionRecord): MissionLimits {
  return {
    costCapUsd: mission.costCapUsd,
    maxPhases: mission.maxPhases,
    model: mission.model,
    reviewModel: mission.reviewModel,
  };
}

export function sameLimits(a: MissionLimits, b: MissionLimits): boolean {
  return tenThousandths(a.costCapUsd) === tenThousandths(b.costCapUsd)
    && a.maxPhases === b.maxPhases
    && a.model === b.model
    && a.reviewModel === b.reviewModel;
}

function checkPhases(maxPhases: number): number {
  if (!Number.isInteger(maxPhases) || maxPhases < MISSION_MAX_PHASES.min || maxPhases > MISSION_MAX_PHASES.max) {
    fail('maxPhases');
  }
  return maxPhases;
}

/**
 * The change each given field makes, checked by the rules of a start and refused under the field's name. A mission
 * with no review model can never be given one, and its model changes without the comparison a review model needs:
 * that a review model differs from the model of the phases.
 */
function changedLimits(before: MissionLimits, input: ChangeLimitsInput): MissionLimits {
  const after: MissionLimits = { ...before };
  if (input.costCapUsd !== undefined) {
    if (!isValidCostCapUsd(input.costCapUsd)) fail('costCapUsd');
    after.costCapUsd = Number(input.costCapUsd).toFixed(4);
  }
  if (input.maxPhases !== undefined) after.maxPhases = checkPhases(input.maxPhases);
  if (input.model !== undefined) after.model = checkModel(input.model, 'model');
  if (input.reviewModel !== undefined) {
    if (before.reviewModel === null) fail('reviewModel');
    after.reviewModel = checkReviewModel(input.reviewModel, after.model);
  } else if (input.model !== undefined && after.reviewModel !== null) {
    // A new model is compared with the review model the mission keeps, as both are after the change.
    checkReviewModel(after.reviewModel, after.model);
  }
  return after;
}

/**
 * What a change would do to a mission. Raising the budget, raising the number of phases or changing either model
 * needs a person's approval; one raise is enough for the change as a whole.
 */
export function planLimitChange(mission: MissionRecord, input: ChangeLimitsInput): LimitChange {
  const before = limitsOf(mission);
  const after = changedLimits(before, input);
  if (sameLimits(before, after)) fail('unchanged');
  const needsApproval = tenThousandths(after.costCapUsd) > tenThousandths(before.costCapUsd)
    || after.maxPhases > before.maxPhases
    || after.model !== before.model
    || after.reviewModel !== before.reviewModel;
  return { before, after, needsApproval };
}

/**
 * The floor a change may not pass: the budget of the spend already made, and the number of phases already claimed.
 * Only a field the change touches is checked, the budget first. A value equal to the spend or to the last phase is
 * allowed — the mission then pauses at its next step.
 */
export function floorPassed(
  after: MissionLimits, before: MissionLimits, progress: LimitProgress,
): 'costCapUsd' | 'maxPhases' | null {
  if (tenThousandths(after.costCapUsd) !== tenThousandths(before.costCapUsd)
    && tenThousandths(after.costCapUsd) < tenThousandths(progress.spentUsd)) return 'costCapUsd';
  if (after.maxPhases !== before.maxPhases && after.maxPhases < progress.lastPhase) return 'maxPhases';
  return null;
}
