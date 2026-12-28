import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AGENT_RESULT_LIMITS, PHASE_RESULT_LIMITS, type PhaseJobResult, type SnapshotEventPayload } from '@nathapp/fleet-protocol';
import { SYNC_LIMITS } from '../../sync/batch';
import { clip, formatCost } from '../../watcher/status-snapshot';
import { apiSafeText, readAgentResult } from '../agent-job/agent-result';
import { tailBytes } from '../config-job/result-fit';
import type { Git } from '../git';
import { VIOLATIONS_FILE, hasGateStep } from './gate-step';
import { readGateVerdict } from './gates';
import type { JudgedCommits } from './phase-push';
import { readPhaseState, type PhaseState } from './phase-state';
import { NO_REPLACE } from './protected-paths';

/** What the gate step found: the phase's result, and why the gates could not answer when they could not. */
export type PhaseReport =
  | { readonly kind: 'judged'; readonly result: PhaseJobResult; readonly unavailable: string | null }
  | { readonly kind: 'failed'; readonly reason: string };

export interface PhaseReportInput {
  readonly git: Git;
  readonly jobDir: string;
  readonly mirrorDir: string;
  readonly missionName: string;
  /** What this daemon judged, over what the job folder says. */
  readonly judged?: JudgedCommits;
}

const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');
/** The first `max` bytes, without a character the cut split. */
const headBytes = (text: string, max: number): string => new TextDecoder().decode(Buffer.from(text, 'utf8').subarray(0, max), { stream: max < bytes(text) });

/** A change outside the mission's own folder between the start and the commit the gates judged, read in the mirror. */
async function progressed({ git, mirrorDir, missionName }: PhaseReportInput, { startSha, gatedSha }: PhaseState): Promise<boolean> {
  if (gatedSha === undefined) return false;
  const changed = await git.ok(['diff-tree', '-r', '--no-renames', '--name-only', '-z', startSha, gatedSha], { cwd: mirrorDir, env: { ...NO_REPLACE, GIT_DIR: mirrorDir } });
  return changed.split('\0').some((path) => path !== '' && !path.startsWith(`docs/mission/${missionName}/`));
}

async function violationsOf(jobDir: string): Promise<{ paths: string[]; diff: string } | null> {
  const text = await readFile(join(jobDir, VIOLATIONS_FILE), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  return text === null ? null : JSON.parse(text) as { paths: string[]; diff: string };
}

/** The outcome half of a result, from the files the gate step left. */
async function outcomeOf(jobDir: string): Promise<{ part: Pick<PhaseJobResult, 'outcome' | 'gates' | 'violations' | 'diff' | 'gatesUnavailable'>; unavailable: string | null } | null> {
  const violations = await violationsOf(jobDir);
  if (violations !== null) {
    const paths = violations.paths.slice(0, PHASE_RESULT_LIMITS.maxViolations)
      .map((path) => clip(apiSafeText(path), PHASE_RESULT_LIMITS.maxViolationPathChars) ?? '');
    const diff = headBytes(apiSafeText(violations.diff), PHASE_RESULT_LIMITS.maxDiffBytes);
    return { part: { outcome: 'protected_paths', gates: [], violations: paths, diff }, unavailable: null };
  }
  if (!await hasGateStep(jobDir)) return null;
  const verdict = await readGateVerdict(jobDir);
  return verdict.kind === 'unavailable'
    ? { part: { outcome: 'red', gates: [], gatesUnavailable: true, violations: [] }, unavailable: verdict.reason }
    : { part: { outcome: verdict.kind, gates: verdict.gates, violations: [] }, unavailable: null };
}

/** Reads the job folder and the mirror, never the clone, so a restarted daemon gets the same answer. */
export async function readPhaseReport(input: PhaseReportInput): Promise<PhaseReport> {
  const stored = await readPhaseState(input.jobDir);
  const state = stored === null ? null : { ...stored, ...input.judged };
  if (state === null) return { kind: 'failed', reason: 'phase state not readable' };
  const agent = await readAgentResult(input.jobDir);
  if (!agent.ok) return { kind: 'failed', reason: 'agent result unreadable' };
  const outcome = await outcomeOf(input.jobDir);
  if (outcome === null) return { kind: 'failed', reason: 'gates did not run' };
  const costUsd = agent.result.costUsd === undefined ? undefined : formatCost(agent.result.costUsd);
  const result: PhaseJobResult = {
    ...outcome.part,
    progressed: await progressed(input, state),
    output: tailBytes(apiSafeText(agent.result.output), AGENT_RESULT_LIMITS.maxOutputBytes),
    ...(costUsd === undefined ? {} : { costUsd }),
  };
  return { kind: 'judged', result, unavailable: outcome.unavailable };
}

/** The largest `n` in 0..max that fits, or null when none does; what fits must fit with anything smaller. */
function largest(max: number, fits: (n: number) => boolean): number | null {
  if (!fits(0)) return null;
  let [low, high] = [0, max];
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** The end of the output that violation paths and gate names give way to: the report block is there. */
const KEPT_OUTPUT_BYTES = 6_000;
const SHORT_GATE_NAMES = [64, 32, 16, 8] as const;

/**
 * The server refuses a whole sync over one event that is too big. The diff is cut first, then the agent's output, of
 * which the end is kept. Before that end would be cut further, violation paths go, then gate names are shortened.
 */
export function fitPhaseSnapshot(snapshot: SnapshotEventPayload): SnapshotEventPayload {
  const phase = snapshot.phaseResult;
  const fits = (phaseResult: PhaseJobResult): boolean => bytes(JSON.stringify({ ...snapshot, phaseResult })) <= SYNC_LIMITS.payloadBytes;
  if (phase === undefined || fits(phase)) return snapshot;
  const as = (phaseResult: PhaseJobResult): SnapshotEventPayload => ({ ...snapshot, phaseResult });
  const { diff, ...bare } = phase;
  if (diff !== undefined) {
    const kept = largest(bytes(diff), (n) => fits({ ...bare, diff: headBytes(diff, n) }));
    if (kept !== null && kept > 0) return as({ ...bare, diff: headBytes(diff, kept) });
  }
  const tail = (result: PhaseJobResult, n: number): PhaseJobResult => ({ ...result, output: tailBytes(bare.output, n) });
  const floor = Math.min(KEPT_OUTPUT_BYTES, bytes(bare.output));
  if (fits(tail(bare, floor))) return as(tail(bare, largest(bytes(bare.output), (n) => fits(tail(bare, n))) ?? floor));
  const some = (n: number): PhaseJobResult => tail({ ...bare, violations: bare.violations.slice(0, n) }, floor);
  const paths = largest(bare.violations.length, (n) => fits(some(n)));
  if (paths !== null) return as(some(paths));
  let least = some(0);
  for (const max of SHORT_GATE_NAMES) {
    least = { ...least, gates: least.gates.map(({ name, status }) => ({ name: clip(name, max) ?? '', status })) };
    if (fits(least)) return as(least);
  }
  return as(tail(least, largest(floor, (n) => fits(tail(least, n))) ?? 0));
}
