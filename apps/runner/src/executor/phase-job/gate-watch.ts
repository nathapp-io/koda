import { sanitizeDiagnostic } from '../../diagnostics';
import { errorMessage } from '../../errors';
import type { JobRow } from '../../journal/types';
import { readAgentResult } from '../agent-job/agent-result';
import type { JobExecutor, SpawnHandle, SpawnOptions } from '../job-executor';

export interface GateWatchContext {
  readonly executor: JobExecutor;
  /** Cancelled or halted. */
  readonly isStopped: () => boolean;
  readonly isHalted: () => boolean;
  readonly spawnOptions: SpawnOptions;
  readonly warn: (message: string) => void;
  readonly nowMs: () => number;
}

/** What one JobRun knows about the steps between a PHASE's agent and the end of its gates. */
export class GateWatch {
  /** Why the job fails whatever its agent answered. */
  failure: string | undefined;
  private handle: SpawnHandle | null = null;
  private startedAtMs: number | null = null;
  private timedOut = false;

  /** This daemon started the gate process, so its pid needs no identity probe. */
  get spawned(): boolean {
    return this.handle !== null;
  }

  /** A restarted daemon counts the time limit from the start the earlier one recorded. */
  async adopt(executor: JobExecutor, row: JobRow): Promise<void> {
    if (row.command === 'PHASE' && await executor.hasGateStep(row)) this.startedAtMs = await executor.gateStartedAt(row);
  }

  /** True once, when the running gates have had `limitMs`. */
  expired(nowMs: number, limitMs: number): boolean {
    if (this.timedOut || this.startedAtMs === null || nowMs - this.startedAtMs < limitMs) return false;
    this.timedOut = true;
    return true;
  }

  /**
   * Called when the job's process has ended. After the agent: end its leftovers, then start the gates and answer
   * their process. After the gates: record how they ended. Null means there is nothing more to watch.
   */
  async next(row: JobRow, ctx: GateWatchContext): Promise<SpawnHandle | null> {
    const { executor } = ctx;
    if (row.command !== 'PHASE') return null;
    if (await executor.hasGateStep(row)) {
      const exitCode = await this.handle?.exited ?? null;
      await executor.recordGateExit(row, { exitCode, timedOut: this.timedOut });
      return null;
    }
    // Missions §4 step 4: what nax registered first, then the group and whatever still works in the clone.
    await executor.reap(row, new Date(row.createdAt)).catch((error: unknown) => ctx.warn(`reap failed: ${sanitizeDiagnostic(errorMessage(error))}`));
    const ended = await executor.endLeftovers(row);
    if (!ended.ok) {
      this.failure = ended.reason;
      return null;
    }
    if (ctx.isStopped()) return null;
    const agent = await readAgentResult(row.jobDir);
    if (!agent.ok || agent.result.status !== 'completed' || ctx.isStopped()) return null;
    try {
      const step = await executor.spawnGateStep(row, ctx.spawnOptions);
      if (step.kind === 'violations') {
        ctx.warn(`the phase changed ${step.paths.length} protected path(s); no gates run`);
        return null;
      }
      this.handle = step.handle;
      this.startedAtMs = ctx.nowMs();
      return step.handle;
    } catch (error) {
      if (!ctx.isHalted()) this.failure = `gates failed to start: ${sanitizeDiagnostic(errorMessage(error))}`;
      return null;
    }
  }
}
