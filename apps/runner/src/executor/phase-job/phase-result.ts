import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AGENT_RESULT_LIMITS, PHASE_RESULT_LIMITS, type PhaseJobResult, type SnapshotEventPayload } from '@nathapp/fleet-protocol';
import type { JobRow } from '../../journal/types';
import { SYNC_LIMITS } from '../../sync/batch';
import type { Verdict } from '../../verdict/run-verdict';
import { formatCost } from '../../watcher/status-snapshot';
import { apiSafeText, readAgentResult } from '../agent-job/agent-result';
import { tailBytes } from '../config-job/result-fit';
import type { Git } from '../git';
import type { JobExecutor } from '../job-executor';
import { VIOLATIONS_FILE, hasGateStep } from './gate-step';
import { readGateVerdict } from './gates';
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
      .map((path) => apiSafeText(path).slice(0, PHASE_RESULT_LIMITS.maxViolationPathChars));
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
  const state = await readPhaseState(input.jobDir);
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

/**
 * The server refuses a whole sync over one event that is too big. The diff is cut first, then the agent's output, of
 * which the end is kept (the report block), then violation paths.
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
  const tail = (n: number): PhaseJobResult => ({ ...bare, output: tailBytes(bare.output, n) });
  const output = largest(bytes(bare.output), (n) => fits(tail(n)));
  if (output !== null) return as(tail(output));
  const some = (n: number): PhaseJobResult => ({ ...tail(0), violations: bare.violations.slice(0, n) });
  return as(some(largest(bare.violations.length, (n) => fits(some(n))) ?? 0));
}

export interface PhaseFinishInput {
  readonly row: JobRow;
  readonly executor: Pick<JobExecutor, 'readPhaseReport' | 'pushPhase'>;
  /** Ends what is left of the job; false when something would not end. */
  readonly sweep: () => Promise<boolean>;
  readonly sweepFailure: () => string | undefined;
  readonly isCancelled: () => boolean;
  readonly isHalted: () => boolean;
  /** Journals the pushed commit, before anything else happens to the job. */
  readonly onPushed: (sha: string) => void;
}

export interface PhaseFinish {
  readonly verdict: Verdict;
  readonly result?: PhaseJobResult;
}

const failed = (reason: string): Verdict => ({ state: 'FAILED', reason });
const CANCELLED: PhaseFinish = { verdict: { state: 'CANCELLED', reason: null } };

/**
 * How a phase whose agent completed ends: every process of the job ended, the result read, and the commit pushed. A
 * row that holds a pushed sha is not pushed again, and no cancel undoes it. Null when halted: report nothing.
 */
export async function finishPhase(input: PhaseFinishInput): Promise<PhaseFinish | null> {
  const { row, executor, isHalted, onPushed } = input;
  const pushed = row.resultSha !== null;
  const cancelled = (): boolean => !pushed && input.isCancelled();
  const ended = await input.sweep();
  if (isHalted()) return null;
  if (!ended) return { verdict: failed(input.sweepFailure() ?? 'leftover processes: check failed') };
  if (cancelled()) return CANCELLED;
  const report = await executor.readPhaseReport(row);
  if (isHalted()) return null;
  if (cancelled()) return CANCELLED;
  if (report.kind === 'failed') return { verdict: failed(report.reason) };
  const { result, unavailable } = report;
  const verdict: Verdict = unavailable === null ? { state: 'COMPLETED', reason: null } : failed(`gates unavailable: ${unavailable}`);
  // Missions §4 step 5: a phase that changed a protected path pushes nothing.
  if (pushed || result.outcome === 'protected_paths') return { verdict, result };
  const push = await executor.pushPhase(row, { isCancelled: input.isCancelled, isHalted });
  if (push.kind === 'halted') return null;
  if (push.kind === 'cancelled') return CANCELLED;
  if (push.kind === 'failed') return isHalted() ? null : { verdict: failed(push.reason), result };
  // After a halt the journal may be closed; the next daemon finds the remote already at the commit.
  if (isHalted()) return null;
  onPushed(push.sha);
  return { verdict, result };
}
