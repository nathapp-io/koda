import type { AttentionItem, AttentionKind } from '../dashboard/dashboard.types';

export interface FindingPlan {
  /** Every item of this check: a new finding, or a refresh of the open one with that key. */
  seen: AttentionItem[];
  /** How many of `seen` have no open finding yet. */
  opened: number;
  /** Ids of open findings whose condition is over. Always empty for a partial check. */
  close: string[];
}

/**
 * US-002: what one check's run opens, refreshes and closes. Pure: the caller reads the open findings
 * and writes what the plan answers. Items of another kind are ignored — a check owns one kind, and
 * the dashboard answers the global scope's items for every kind at once.
 */
export function planFindings(input: {
  checkId: AttentionKind;
  items: readonly AttentionItem[];
  open: ReadonlyArray<{ id: string; key: string }>;
  partial: boolean;
}): FindingPlan {
  const seen = input.items.filter((item) => item.kind === input.checkId);
  const openKeys = new Set(input.open.map((finding) => finding.key));
  const seenKeys = new Set(seen.map((item) => item.key));
  return {
    seen,
    opened: seen.filter((item) => !openKeys.has(item.key)).length,
    // A partial check proves nothing about what it did not see: its open findings wait for a full run.
    close: input.partial ? [] : input.open.filter((finding) => !seenKeys.has(finding.key)).map((finding) => finding.id),
  };
}
