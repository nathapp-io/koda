export const FLEET_PR_COMMAND_REPOSITORY = Symbol('FLEET_PR_COMMAND_REPOSITORY');

export type PrCommandOutcome =
  | 'dispatched'
  | 'refused:not_enabled' | 'refused:not_allowed' | 'refused:not_open' | 'refused:fork'
  | 'refused:busy' | 'refused:already_running' | 'refused:budget_paused'
  | 'failed:forge_lookup' | 'failed:dispatch';

export interface FleetPrCommandRecord {
  id: string;
  repoId: string;
  prNumber: number;
  commentId: string;
  command: string;
  authorLogin: string;
  outcome: PrCommandOutcome | null;
  jobId: string | null;
  createdAt: Date;
}

export interface InsertPrCommand {
  repoId: string;
  prNumber: number;
  commentId: string;
  command: string;
  authorLogin: string;
}

export interface SettlePrCommand {
  outcome: PrCommandOutcome;
  jobId?: string;
}

export interface IFleetPrCommandRepository {
  /** Inserts one command per (repoId, commentId); null means the delivery was already accepted. */
  insertCommand(command: InsertPrCommand): Promise<FleetPrCommandRecord | null>;
  settle(id: string, result: SettlePrCommand): Promise<void>;
}
