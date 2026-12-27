/** PHASE jobs (missions design §4): one phase of a mission, built on the mission branch and pushed by the runner. */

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
  /** Protected paths the phase changed, at most `maxViolations`. */
  violations: string[];
  /** Only for `protected_paths`, at most `maxDiffBytes`. */
  diff?: string;
  /** A change outside docs/mission/<name>. */
  progressed: boolean;
  /** The agent's text, fitted like `AgentJobResult.output`. */
  output: string;
  costUsd?: string;
}

/**
 * The bounds of a `PhaseJobResult`; the API drops a result that passes one of them. `output` and `costUsd` follow
 * `AGENT_RESULT_LIMITS`. The whole snapshot event must still fit the sync's 16 KiB payload limit.
 */
export const PHASE_RESULT_LIMITS = {
  maxGates: 32,
  maxGateNameChars: 128,
  maxViolations: 50,
  maxViolationPathChars: 512,
  maxDiffBytes: 16_384,
} as const;
