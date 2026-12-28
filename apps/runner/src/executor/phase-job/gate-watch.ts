import { sanitizeDiagnostic } from '../../diagnostics';
import { errorMessage } from '../../errors';
import type { JobRow } from '../../journal/types';
import { readAgentResult } from '../agent-job/agent-result';
import type { JobExecutor, SpawnHandle, SpawnOptions } from '../job-executor';
import { PhaseStepError } from './phase-step-error';
import { GATE_TIMEOUT_MS } from './gates';
import type { LeftoverOutcome } from './leftover-processes';

export interface GateWatchContext {
  readonly executor: JobExecutor;
  /** Cancelled or halted. */
  readonly isStopped: () => boolean;
  readonly isHalted: () => boolean;
  readonly spawnOptions: () => SpawnOptions;
  readonly warn: (message: string) => void;
  readonly nowMs: () => number;
}

/** The job's group is not passed on when a live process that is not the job's now holds its number. */
async function endJobProcesses(executor: JobExecutor, row: JobRow): Promise<LeftoverOutcome> {
  const taken = row.pgid !== null && executor.isAlive(row.pgid) && await executor.processIdentity(row) !== 'ours';
  return executor.endLeftovers(taken ? { ...row, pgid: null } : row);
}

/** What one JobRun knows about the steps between a PHASE's agent and the end of its gates. */
export class GateWatch {
  /** Why the job fails whatever its agent answered. */
  failure: string | undefined;
  private handle: SpawnHandle | null = null;
  private startedAtMs: number | null = null;
  private timedOut = false;

  constructor(private readonly ctx: GateWatchContext) {}

  /** This daemon started the gate process, so its pid needs no identity probe. */
  get spawned(): boolean {
    return this.handle !== null;
  }

  /** A restarted daemon counts the time limit from the start the earlier one recorded. */
  async adopt(row: JobRow): Promise<void> {
    const { executor } = this.ctx;
    if (row.command === 'PHASE' && await executor.hasGateStep(row)) this.startedAtMs = await executor.gateStartedAt(row);
  }

  /** True once, when the running gates have had their time. */
  expired(limitMs = GATE_TIMEOUT_MS): boolean {
    if (this.timedOut || this.startedAtMs === null || this.ctx.nowMs() - this.startedAtMs < limitMs) return false;
    this.timedOut = true;
    this.ctx.warn('gates timed out');
    return true;
  }

  /**
   * Missions §4 step 4, for a PHASE only: what nax registered, then the job's group and whatever still works in the
   * clone. False when something would not end.
   */
  async sweep(row: JobRow): Promise<boolean> {
    if (row.command !== 'PHASE') return true;
    const { executor, warn } = this.ctx;
    await executor.reap(row, new Date(row.createdAt)).catch((error: unknown) => warn(`reap failed: ${sanitizeDiagnostic(errorMessage(error))}`));
    const ended = await endJobProcesses(executor, row);
    if (!ended.ok) this.failure = ended.reason;
    return ended.ok;
  }

  /**
   * Called when the job's process has ended. After the agent: end its leftovers, then start the gates and answer
   * their process. After the gates: record how they ended and end what they left. Null: nothing more to watch.
   */
  async next(row: JobRow): Promise<SpawnHandle | null> {
    const { executor, isStopped, isHalted } = this.ctx;
    if (row.command !== 'PHASE' || isHalted()) return null;
    if (await executor.hasGateStep(row)) {
      await executor.recordGateExit(row, { exitCode: await this.handle?.exited ?? null, timedOut: this.timedOut });
      // `nax gates run` passes no signal on to its commands, so a cancel or the time limit leaves them running.
      if (!isHalted()) await this.sweep(row);
      return null;
    }
    if (!await this.sweep(row) || isStopped()) return null;
    const agent = await readAgentResult(row.jobDir);
    if (!agent.ok || agent.result.status !== 'completed' || isStopped()) return null;
    try {
      const step = await executor.spawnGateStep(row, this.ctx.spawnOptions());
      if (step.kind === 'violations') {
        this.ctx.warn(`the phase changed ${step.paths.length} protected path(s); no gates run`);
        return null;
      }
      this.handle = step.handle;
      this.startedAtMs = this.ctx.nowMs();
      return step.handle;
    } catch (error) {
      if (error instanceof PhaseStepError) this.failure = error.message;
      else if (!isStopped()) this.failure = `gates failed to start: ${sanitizeDiagnostic(errorMessage(error))}`;
      return null;
    }
  }
}
