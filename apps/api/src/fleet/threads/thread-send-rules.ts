import { Prisma } from '../../generated/prisma/client';
import { FleetJobState } from '../../common/enums';
import type { BudgetPolicyRecord } from '../budgets/domain/budget.domain';

/**
 * One refusal per applicable send check; the first that applies answers (US-005 order). thread-steer US-002 adds
 * `inputQueueFull`, which only the detail DTO answers — `sendRefusal` never returns it, and a send that would add a
 * sixth queued message raises it from the steer rule instead.
 */
export type ThreadSendRefusal = 'disabled' | 'archived' | 'costCap' | 'budgetPaused' | 'runnerOffline' | 'runnerOutdated' | 'closing' | 'turnRunning' | 'inputQueueFull';

/** A runner hosts a thread session only from this protocol version (S5a). */
export const THREAD_MIN_PROTOCOL_VERSION = 4;

/** thread-steer US-002: a message a turn is in flight on — the turn has not finished with it yet. */
export const THREAD_OPEN_MESSAGE_STATUSES: readonly string[] = ['pending', 'streaming'];

/**
 * thread-steer US-002: a message the thread holds for a later turn — `steering` (handed to the running turn, not yet
 * taken) or `waiting` (will start the next turn). A send never overtakes one of these.
 */
export const THREAD_QUEUED_INPUT_STATUSES: readonly string[] = ['steering', 'waiting'];

/** thread-steer US-002: how many queued input messages a thread may hold before a send is refused 409. */
export const THREAD_QUEUED_INPUT_LIMIT = 5;

/** The facts a send is judged on, read under the thread and job locks. */
export interface ThreadSendState {
  threadsEnabled?: boolean;
  status: string;
  costUsd: Prisma.Decimal | string | number;
  /** The API-price estimate of an agent that reports tokens but no cost; it counts toward the cap like cost. */
  estimatedCostUsd?: Prisma.Decimal | string | number | null;
  maxCostUsd: Prisma.Decimal | string | number;
  /** The policy that pauses a job scope of this thread (S1b §2.3), or null. */
  pausedPolicy?: Pick<BudgetPolicyRecord, 'id'> | null;
  /** The pinned runner, or null while the thread has none. */
  runner?: { online: boolean; protocolVersion: number } | null;
  /** The thread's current THREAD job, or null. `closeRequested`: a THREAD_CLOSE is queued at its epoch. */
  job?: { state: string; closeRequested: boolean } | null;
  /** A message of this thread is pending or streaming. */
  turnInFlight?: boolean;
}

/**
 * What a thread has spent against its cap: the cost its agent reported plus, for an agent that reports tokens but
 * no cost, the API-price estimate. The owner ruled (2026-12-10) that the estimate counts toward the cap, so an
 * unpriced agent cannot run past it. Analytics, budgets and cost events still count real cost only.
 */
export function cappedSpendUsd(
  costUsd: Prisma.Decimal | string | number,
  estimatedCostUsd: Prisma.Decimal | string | number | null | undefined,
): Prisma.Decimal {
  const cost = new Prisma.Decimal(costUsd);
  return estimatedCostUsd === null || estimatedCostUsd === undefined ? cost : cost.plus(estimatedCostUsd);
}

/** The first send refusal that applies, or null when the send may proceed. Pure: writes nothing. */
export function sendRefusal(state: ThreadSendState): ThreadSendRefusal | null {
  if (state.threadsEnabled === false) return 'disabled';
  if (state.status === 'ARCHIVED') return 'archived';
  if (cappedSpendUsd(state.costUsd, state.estimatedCostUsd).gte(state.maxCostUsd)) return 'costCap';
  if (state.pausedPolicy) return 'budgetPaused';
  if (state.runner && !state.runner.online) return 'runnerOffline';
  if (state.runner && state.runner.protocolVersion < THREAD_MIN_PROTOCOL_VERSION) return 'runnerOutdated';
  if (state.job?.state === FleetJobState.UPLOADING) return 'closing';
  if (state.job?.state === FleetJobState.RUNNING && state.job.closeRequested) return 'closing';
  if (state.turnInFlight || state.job?.state === FleetJobState.QUEUED || state.job?.state === FleetJobState.ASSIGNED) return 'turnRunning';
  return null;
}

/**
 * thread-steer US-002: everything the steer rule reads, once every earlier refusal and check has passed and the
 * thread has either a turn in flight or queued input a new send must not overtake.
 */
export interface ThreadSteerState {
  /** The thread backend's kind: only a `native` turn can be steered. */
  backendKind: string;
  /** The send carries images, which a steered turn cannot take. */
  hasImages: boolean;
  /** A `pending` or `streaming` message exists, so a turn is really running. */
  openTurn: boolean;
  /** The thread's current job, or null while it has none. */
  job: { state: string; hasRunner: boolean; closeRequested: boolean } | null;
  /** The job's runner advertised `threadSteer`. */
  runnerSteers: boolean;
  /** A `waiting` message already exists, so a steer would overtake it. */
  hasWaiting: boolean;
}

/** Whether this send steers the turn that is running, rather than waiting for the next one (thread-steer US-002). */
export function steersRunningTurn(state: ThreadSteerState): boolean {
  return state.openTurn
    && state.backendKind === 'native'
    && !state.hasImages
    && state.job?.state === FleetJobState.RUNNING
    && state.job.hasRunner
    && !state.job.closeRequested
    && state.runnerSteers
    && !state.hasWaiting;
}
