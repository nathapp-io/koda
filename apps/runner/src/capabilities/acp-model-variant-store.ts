import type { ThreadAcpModelEfforts, ThreadAgent } from '@nathapp/fleet-protocol';
import type { CursorVariantTable } from './acp-model-variants';

/**
 * What a requested (model, effort) pair resolves to at session open: the exact id to pass as the model, a bare name
 * with no keyed variants (`unlisted`, opened as today), or a keyed model whose effort is missing or not offered.
 */
export type VariantResolution =
  | { readonly kind: 'exact'; readonly id: string }
  | { readonly kind: 'unlisted' }
  | { readonly kind: 'refused' };

/**
 * The runner's in-memory (bare name, effort) to exact-id table per agent. nax-agent-acp's `resolveModelValue` refuses
 * a bare name that matches several ids, so the exact id a probe discovered is the only one a Cursor session can open.
 *
 * The store is never persisted and never ages its entries: the first probe after a restart runs before the first
 * report, and a stale table is harmless, because placement admits a keyed pair only against a confirmed offer.
 */
export interface AcpModelVariantStore {
  /** Replace the agent's table with the one the probe just built (an unkeyed table clears the old keyed models). */
  set(agent: ThreadAgent, table: CursorVariantTable): void;
  /** Forget the agent's table: the agent is not launchable or not logged in. */
  clear(agent: ThreadAgent): void;
  /** The wire map: agent -> bare name -> efforts in offer order; agents with no keyed model omitted. */
  efforts(): ThreadAcpModelEfforts;
  resolve(agent: ThreadAgent, model: string | undefined, effort: string | undefined): VariantResolution;
}

export function createAcpModelVariantStore(): AcpModelVariantStore {
  const tables = new Map<ThreadAgent, CursorVariantTable>();

  return {
    set(agent, table) {
      tables.set(agent, table);
    },

    clear(agent) {
      tables.delete(agent);
    },

    efforts() {
      const reported: ThreadAcpModelEfforts = {};
      for (const [agent, table] of tables) {
        const models: Record<string, string[]> = {};
        for (const [bare, choices] of table.exact) models[bare] = [...choices.keys()];
        // An agent whose table keys no model reports nothing: there is no pair a session could open.
        if (Object.keys(models).length > 0) reported[agent] = models;
      }
      return reported;
    },

    resolve(agent, model, effort) {
      if (model === undefined) return { kind: 'unlisted' };
      const choices = tables.get(agent)?.exact.get(model);
      if (choices === undefined) return { kind: 'unlisted' };
      if (effort === undefined) return { kind: 'refused' };
      const id = choices.get(effort);
      if (id === undefined) return { kind: 'refused' };
      return { kind: 'exact', id };
    },
  };
}
