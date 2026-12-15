import { ACP_EFFORT_RE, ACP_MODEL_ID_RE, ACP_OFFER_LIMITS } from '@nathapp/fleet-protocol';

/** Matches the API's bound on models in one ACP agent offer. */
export const MAX_OFFERED_MODELS = 32;

/** Cursor's bare names and the exact ids for each unambiguous reasoning choice. */
export interface CursorVariantTable {
  /** Bare names offered as models, in Cursor's first-offered order (at most MAX_OFFERED_MODELS). */
  readonly models: readonly string[];
  /** Bare name -> effort -> exact Cursor id; only bare names with two or more ids. */
  readonly exact: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

interface OfferedId {
  readonly id: string;
  readonly bare: string;
  readonly reasoning: string | undefined;
}

function parseId(id: string): OfferedId {
  const match = /^(.*?)\[([^\]]*)\]$/.exec(id);
  const bare = match?.[1] ?? id;
  const settings = match?.[2];
  let reasoning: string | undefined;
  if (settings !== undefined) {
    for (const pair of settings.split(',')) {
      const separator = pair.indexOf('=');
      if (separator < 0 || pair.slice(0, separator) !== 'reasoning') continue;
      reasoning = pair.slice(separator + 1);
      break;
    }
  }
  return { id, bare, reasoning };
}

/** Normalize Cursor settings-bearing model ids while retaining only unambiguous reasoning choices. */
export function cursorModelVariants(ids: readonly string[]): CursorVariantTable {
  const groups = new Map<string, OfferedId[]>();
  const seenIds = new Set<string>();
  for (const id of ids) {
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const parsed = parseId(id);
    if (parsed.bare.length === 0 || parsed.bare.includes('[') || parsed.bare.includes(']') || !ACP_MODEL_ID_RE.test(parsed.bare)) continue;
    const group = groups.get(parsed.bare);
    if (group === undefined) groups.set(parsed.bare, [parsed]);
    else group.push(parsed);
  }

  const models: string[] = [];
  const exact = new Map<string, ReadonlyMap<string, string>>();
  for (const [bare, group] of groups) {
    if (group.length === 1) {
      models.push(bare);
      continue;
    }

    const counts = new Map<string, number>();
    for (const variant of group) {
      if (variant.reasoning !== undefined && ACP_EFFORT_RE.test(variant.reasoning)) {
        counts.set(variant.reasoning, (counts.get(variant.reasoning) ?? 0) + 1);
      }
    }
    const choices = new Map<string, string>();
    for (const variant of group) {
      const effort = variant.reasoning;
      if (effort !== undefined && counts.get(effort) === 1 && !choices.has(effort) && ACP_EFFORT_RE.test(effort)) {
        choices.set(effort, variant.id);
        if (choices.size === ACP_OFFER_LIMITS.maxEfforts) break;
      }
    }
    if (choices.size > 0) {
      models.push(bare);
      exact.set(bare, choices);
    }
  }

  const boundedModels = models.slice(0, MAX_OFFERED_MODELS);
  const boundedSet = new Set(boundedModels);
  for (const bare of exact.keys()) if (!boundedSet.has(bare)) exact.delete(bare);
  return { models: boundedModels, exact };
}
