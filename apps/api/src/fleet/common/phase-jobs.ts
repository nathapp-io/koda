import { AGENT_RESULT_LIMITS } from './agent-jobs';

/** Structural mirrors of the phase job fields in @nathapp/fleet-protocol (the API image does not ship the package). */
export interface PhaseAssign {
  branch: string;
  missionName: string;
  number: number;
  task: string;
  model: string;
  timeoutSec: number;
  protectedPaths: string[];
}

export interface PhaseGate { name: string; status: 'passed' | 'failed' | 'not-run' | 'timed-out' }

export interface PhaseJobResult {
  outcome: 'green' | 'red' | 'protected_paths';
  gates: PhaseGate[];
  gatesUnavailable?: true;
  violations: string[];
  diff?: string;
  progressed: boolean;
  output: string;
  costUsd?: string;
}

/** Pinned to packages/fleet-protocol by protocol.spec.ts. */
export const PHASE_RESULT_LIMITS = {
  maxGates: 32,
  maxGateNameChars: 128,
  maxViolations: 50,
  maxViolationPathChars: 512,
  maxDiffBytes: 16_384,
} as const;

const OUTCOMES: readonly unknown[] = ['green', 'red', 'protected_paths'];
const GATE_STATUSES: readonly unknown[] = ['passed', 'failed', 'not-run', 'timed-out'];
const COST_RE = /^\d{1,8}(\.\d{1,4})?$/;

type Obj = Record<string, unknown>;
const isObject = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown, maxBytes: number): value is string => typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= maxBytes;
const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');

function gateOf(raw: unknown): PhaseGate | null {
  if (!isObject(raw)) return null;
  const { name, status } = raw;
  if (typeof name !== 'string' || name.length > PHASE_RESULT_LIMITS.maxGateNameChars || !GATE_STATUSES.includes(status)) return null;
  return { name, status: status as PhaseGate['status'] };
}

/**
 * A runner's phase result, from a snapshot or from the column, as one bounded field: a part that is wrong or over
 * its limit refuses the whole result. Only the known fields are kept.
 */
export function parsePhaseResult(raw: unknown): PhaseJobResult | null {
  if (!isObject(raw)) return null;
  const { outcome, gates, gatesUnavailable, violations, diff, progressed, output, costUsd } = raw;
  if (!OUTCOMES.includes(outcome) || typeof progressed !== 'boolean') return null;
  if (!Array.isArray(gates) || gates.length > PHASE_RESULT_LIMITS.maxGates) return null;
  const parsed = gates.map(gateOf);
  if (parsed.some((gate) => gate === null)) return null;
  if (gatesUnavailable !== undefined && gatesUnavailable !== true) return null;
  if (!isStringList(violations) || violations.length > PHASE_RESULT_LIMITS.maxViolations
    || violations.some((path) => path.length > PHASE_RESULT_LIMITS.maxViolationPathChars)) return null;
  if (diff !== undefined && (outcome !== 'protected_paths' || !isText(diff, PHASE_RESULT_LIMITS.maxDiffBytes))) return null;
  if (!isText(output, AGENT_RESULT_LIMITS.maxOutputBytes)) return null;
  if (costUsd !== undefined && (typeof costUsd !== 'string' || !COST_RE.test(costUsd))) return null;
  return {
    outcome: outcome as PhaseJobResult['outcome'],
    gates: parsed as PhaseGate[],
    ...(gatesUnavailable === true ? { gatesUnavailable: true as const } : {}),
    violations: [...violations],
    ...(diff !== undefined ? { diff: diff as string } : {}),
    progressed,
    output,
    ...(costUsd !== undefined ? { costUsd: costUsd as string } : {}),
  };
}

/** The `FleetJob.phaseInput` column as the domain value; a value this app did not write whole is absent. */
export function phaseInputOf(value: unknown): PhaseAssign | null {
  if (!isObject(value)) return null;
  const { branch, missionName, number, task, model, timeoutSec, protectedPaths } = value;
  if (typeof branch !== 'string' || typeof missionName !== 'string' || typeof task !== 'string' || typeof model !== 'string') return null;
  if (typeof number !== 'number' || !Number.isInteger(number) || typeof timeoutSec !== 'number' || !Number.isInteger(timeoutSec)) return null;
  if (!isStringList(protectedPaths)) return null;
  return { branch, missionName, number, task, model, timeoutSec, protectedPaths: [...protectedPaths] };
}
