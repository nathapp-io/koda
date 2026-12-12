import { useRoleBindings } from '~/composables/useRoleBindings'
import { extractApiError } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'
import { pendingApproval } from '~/lib/approval-requests'
import type { ApprovalRequestSummary } from '~/lib/approval-requests'

export interface AgentGrant { projectId: string; roleKey: string }
export type GrantResult =
  | { projectId: string; kind: 'bound' }
  | { projectId: string; kind: 'pending' }
  | { projectId: string; kind: 'failed'; message: string }
export type CreateAgentOutcome =
  | { kind: 'created'; apiKey: string; agent: { id: string; slug: string; name: string }; grants: GrantResult[] }
  | { kind: 'pending'; request: ApprovalRequestSummary }

export const DEFAULT_AGENT_PROJECT_ROLE = 'developer'

interface CreatedAgent {
  apiKey?: unknown
  agent?: { id?: unknown; slug?: unknown; name?: unknown }
}

const BINDING_APPROVAL_KEYS = ['role.binding.manage', 'role.binding.global', 'role.binding.owner'] as const

export function useCreateAgent(): {
  create(input: { name: string; slug: string; grants: AgentGrant[] }): Promise<CreateAgentOutcome>
} {
  const { $api } = useApi()
  const roleBindings = useRoleBindings()

  async function create(input: { name: string; slug: string; grants: AgentGrant[] }): Promise<CreateAgentOutcome> {
    const result: unknown = await $api.post<unknown>(apiPath`/agents`, { name: input.name, slug: input.slug })
    if (pendingApproval(result, 'agent.create')) return { kind: 'pending', request: result }

    if (result === null || typeof result !== 'object') throw new Error('Unexpected answer to POST /agents')
    const created = result as CreatedAgent
    const agent = created.agent
    if (
      typeof created.apiKey !== 'string'
      || agent === undefined
      || typeof agent.id !== 'string'
      || typeof agent.slug !== 'string'
      || typeof agent.name !== 'string'
    ) throw new Error('Unexpected answer to POST /agents')

    const grants: GrantResult[] = []
    for (const grant of input.grants) {
      try {
        const answer: unknown = await roleBindings.create({
          principalType: 'AGENT',
          principalId: agent.id,
          roleKey: grant.roleKey,
          projectId: grant.projectId,
        })
        grants.push({
          projectId: grant.projectId,
          kind: BINDING_APPROVAL_KEYS.some((key) => pendingApproval(answer, key)) ? 'pending' : 'bound',
        })
      }
      catch (error: unknown) {
        grants.push({ projectId: grant.projectId, kind: 'failed', message: extractApiError(error) })
      }
    }

    return {
      kind: 'created',
      apiKey: created.apiKey,
      agent: { id: agent.id, slug: agent.slug, name: agent.name },
      grants,
    }
  }

  return { create }
}
