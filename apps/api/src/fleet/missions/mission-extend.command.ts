import { Injectable } from '@nestjs/common';
import type { ApprovalCommand } from '../../approvals/approval-command.registry';
import type { MissionLimits } from './mission-limits';

/**
 * The input of a `fleet.mission.extend` request: the values the mission has and the ones it would get, with the
 * mission and its repository by name so that every client that shows a request shows what it changes.
 */
export interface MissionExtendInput {
  missionId: string; changeId: string; mission: string; repository: string; spentUsd: string;
  before: MissionLimits; after: MissionLimits;
}

const TEXT_FIELDS = ['missionId', 'changeId', 'mission', 'repository', 'spentUsd'] as const;
const LIMIT_FIELDS = ['costCapUsd', 'maxPhases', 'model', 'reviewModel'] as const;

/**
 * The command of `fleet.mission.extend`: the request a change to the limits of a mission waits on. `ApprovalAskService`
 * needs a registered command for the key before it opens a request, so the command is here; deciding the change comes
 * with US-004, which writes `execute`. Until then `execute` throws, so that no approval reads as executed while nothing
 * was applied.
 */
@Injectable()
export class MissionExtendCommand implements ApprovalCommand<MissionExtendInput, never> {
  readonly key = 'fleet.mission.extend';

  parse(input: unknown): MissionExtendInput {
    if (!isExtendInput(input)) throw new Error('invalid fleet mission extend input');
    const { missionId, changeId, mission, repository, spentUsd, before, after } = input;
    return { missionId, changeId, mission, repository, spentUsd, before: limitsOf(before), after: limitsOf(after) };
  }

  execute(): Promise<never> {
    throw new Error('fleet.mission.extend is decided by US-004; nothing is applied here');
  }
}

function limitsOf(limits: MissionLimits): MissionLimits {
  return { costCapUsd: limits.costCapUsd, maxPhases: limits.maxPhases, model: limits.model, reviewModel: limits.reviewModel };
}

function isExtendInput(value: unknown): value is MissionExtendInput {
  if (!isRecord(value)) return false;
  return TEXT_FIELDS.every((field) => isNonEmptyString(value[field]))
    && isLimits(value.before) && isLimits(value.after);
}

/** The four values of a mission's limits: the review model is null for a mission that has none. */
function isLimits(value: unknown): value is MissionLimits {
  if (!isRecord(value)) return false;
  return LIMIT_FIELDS.every((field) => Object.hasOwn(value, field))
    && isNonEmptyString(value.costCapUsd) && Number.isInteger(value.maxPhases)
    && isNonEmptyString(value.model)
    && (value.reviewModel === null || isNonEmptyString(value.reviewModel));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}
