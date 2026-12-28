import { ValidationAppException } from '@nathapp/nestjs-common';
import { AGENT_MODEL_MAX_LENGTH } from '../common/agent-jobs';
import { isValidCostCapUsd } from '../flows/flow-input';
import {
  hasControlCharacter, isProtectedPattern, matchesProtected, mergeProtectedPaths, PROTECTED_EXTRA_MAX_ENTRIES,
  PROTECTED_PATTERN_MAX_CHARS,
} from './protected-paths';

export const MISSION_NAME_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const MISSION_MAX_PHASES = { min: 1, max: 200, default: 50 } as const;
export const MISSION_PHASE_MINUTES = { min: 5, max: 240, default: 60 } as const;
export const PLAN_PATH_MAX_CHARS = 512;
export const ANSWER_MAX_CHARS = 4_000;
/** Native agents only (missions design). */
const EXTERNAL_MODEL_PREFIX = 'acp:';
/** The option part of a model name: `openai/x` and `openai/x[high]` are one model. */
const MODEL_OPTION_RE = /\[[^[\]]*\]$/;

/** What a caller sends to start a mission. */
export interface StartMissionInput {
  repoId: string;
  name: string;
  planPath: string;
  model: string;
  reviewModel: string;
  costCapUsd: number | string;
  maxPhases?: number;
  minutesPerPhase?: number;
  protectedPaths?: string[];
}

export interface NormalizedMissionInput {
  repoId: string;
  name: string;
  branch: string;
  planPath: string;
  model: string;
  reviewModel: string;
  costCapUsd: string;
  maxPhases: number;
  phaseTimeoutSec: number;
  protectedPaths: string[];
}

function fail(reason: string): never {
  throw new ValidationAppException({ reason }, 'fleet.missions.input');
}

function wholeWithin(value: number | undefined, bounds: { min: number; max: number; default: number }, field: string): number {
  if (value === undefined) return bounds.default;
  if (!Number.isInteger(value) || value < bounds.min || value > bounds.max) fail(field);
  return value;
}

/** A native model name, refused with `reason`: the model of the phases and the review model share the rule. */
function checkModel(model: string, reason: string): string {
  if (typeof model !== 'string' || model.length === 0 || model.length > AGENT_MODEL_MAX_LENGTH || /\s/.test(model)
    || hasControlCharacter(model)) fail(reason);
  if (model.startsWith('-') || model.startsWith(EXTERNAL_MODEL_PREFIX)) fail(reason);
  return model;
}

function withoutOption(model: string): string {
  return model.replace(MODEL_OPTION_RE, '');
}

/**
 * The review comes from a model of its own: it names a provider with a `/` (a bare runner alias would hide which
 * model it is), and it is not the model of the phases, the option part aside.
 */
function checkReviewModel(reviewModel: string, model: string): string {
  checkModel(reviewModel, 'reviewModel');
  if (!reviewModel.includes('/')) fail('reviewModel');
  if (withoutOption(reviewModel) === withoutOption(model)) fail('reviewModel');
  return reviewModel;
}

function extraPaths(paths: readonly string[]): readonly string[] {
  if (paths.length > PROTECTED_EXTRA_MAX_ENTRIES) fail('protectedPaths');
  if (paths.some((path) => path.length > PROTECTED_PATTERN_MAX_CHARS || !isProtectedPattern(path))) fail('protectedPaths');
  return paths;
}

/** A relative file path inside the repository that no phase is forbidden to change. */
function checkPlanPath(path: string, protectedPaths: readonly string[]): string {
  if (path.length === 0 || path.length > PLAN_PATH_MAX_CHARS || path.startsWith('/') || path.startsWith('-')) fail('planPath');
  if (path.includes('\\') || hasControlCharacter(path)) fail('planPath');
  if (path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) fail('planPath');
  if (matchesProtected(path, protectedPaths)) fail('planPath');
  return path;
}

export function normalizeMissionInput(input: StartMissionInput): NormalizedMissionInput {
  if (!MISSION_NAME_RE.test(input.name)) fail('name');
  if (!isValidCostCapUsd(input.costCapUsd)) fail('costCapUsd');
  const protectedPaths = mergeProtectedPaths(extraPaths(input.protectedPaths ?? []));
  const model = checkModel(input.model, 'model');
  return {
    repoId: input.repoId,
    name: input.name,
    branch: `mission/${input.name}`,
    planPath: checkPlanPath(input.planPath, protectedPaths),
    model,
    reviewModel: checkReviewModel(input.reviewModel, model),
    costCapUsd: Number(input.costCapUsd).toFixed(4),
    maxPhases: wholeWithin(input.maxPhases, MISSION_MAX_PHASES, 'maxPhases'),
    phaseTimeoutSec: wholeWithin(input.minutesPerPhase, MISSION_PHASE_MINUTES, 'minutesPerPhase') * 60,
    protectedPaths,
  };
}

export function checkAnswer(answer: string): string {
  if (answer.trim() === '' || answer.length > ANSWER_MAX_CHARS || answer.includes('\u0000')) fail('answer');
  return answer;
}
