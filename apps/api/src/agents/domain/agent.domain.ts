export const AGENT_REPOSITORY = Symbol('AGENT_REPOSITORY');

/**
 * Agent accounts US-002: the projects one account may act in, as the account rows read them.
 *
 * `projects` are the non-deleted projects where the agent holds a PROJECT-scope role binding with a
 * `projectId`; `allProjects` is a PROJECT-scope binding with a null `projectId`, which applies in every
 * project. GLOBAL-scope bindings (the baseline `agent` role) count for neither.
 */
export interface AgentProjectAccess {
  projects: { id: string; slug: string; name: string }[];
  allProjects: boolean;
}

/** The empty entry every listed agent without a binding answers. */
export function noProjectAccess(): AgentProjectAccess {
  return { projects: [], allProjects: false };
}

export interface AgentRoleDomain {
  id: string;
  agentId: string;
  role: string;
}

export interface AgentCapabilityDomain {
  id: string;
  agentId: string;
  capability: string;
}

export interface AgentDomain {
  id: string;
  name: string;
  slug: string;
  apiKeyHash: string;
  status: string;
  maxConcurrentTickets: number | null;
  createdAt: Date;
  updatedAt: Date;
  roles?: AgentRoleDomain[];
  capabilities?: AgentCapabilityDomain[];
}
