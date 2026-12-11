import { apiPath } from '~/lib/api-path'
import { pendingApproval } from '~/lib/approval-requests'
import type { ApprovalRequestSummary } from '~/lib/approval-requests'

export interface CreateProjectInput { name: string; slug: string; key: string; description?: string }
export type CreateProjectOutcome =
  | { kind: 'created'; project: { id: string; slug: string; name: string } }
  | { kind: 'pending'; request: ApprovalRequestSummary }

interface CreatedProject { id?: unknown; slug?: unknown; name?: unknown }

export function useCreateProject(): { create(input: CreateProjectInput): Promise<CreateProjectOutcome> } {
  const { $api } = useApi()

  async function create(input: CreateProjectInput): Promise<CreateProjectOutcome> {
    const description = input.description?.trim()
    const body = {
      name: input.name.trim(),
      slug: input.slug,
      key: input.key,
      ...(description ? { description } : {}),
    }
    const result: unknown = await $api.post<unknown>(apiPath`/projects`, body)
    if (pendingApproval(result, 'project.create')) return { kind: 'pending', request: result }
    if (result !== null && typeof result === 'object') {
      const project = result as CreatedProject
      if (typeof project.id === 'string' && typeof project.slug === 'string' && typeof project.name === 'string') {
        return { kind: 'created', project: { id: project.id, slug: project.slug, name: project.name } }
      }
    }
    throw new Error('Unexpected answer to POST /projects')
  }

  return { create }
}
