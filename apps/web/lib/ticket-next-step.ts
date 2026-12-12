import { isActiveJobState } from '~/lib/fleet-jobs'
import type { TicketFleetJobDto } from '~/lib/fleet-types'
import { ticketThreadStartLink } from '~/lib/ticket-thread-start'

export type TicketNextStep =
  | { kind: 'review'; repoId: string; prNumber: number }
  | { kind: 'implement'; plan: TicketFleetJobDto; threadId: string | null }
  | { kind: 'openThread'; threadId: string }
  | { kind: 'writeSpec' }

export interface TicketNextStepInput {
  runs: readonly TicketFleetJobDto[]
  links: ReadonlyArray<{ url: string; prState?: string | null; prNumber?: number | null }>
  thread: { id: string; status: string } | null
}

const newestFirst = <T extends { queuedAt: string }>(jobs: readonly T[]): T[] =>
  [...jobs].sort((a, b) => Date.parse(b.queuedAt) - Date.parse(a.queuedAt))

export function ticketNextStep(input: TicketNextStepInput): TicketNextStep | null {
  if (input.runs.some(job => isActiveJobState(job.state))) return null

  const newestRunWithPr = newestFirst(input.runs.filter(job => job.command === 'RUN' && job.state === 'COMPLETED'))
    .flatMap((job) => {
      const pr = job.resultPrUrl
        ? input.links.find(link => link.url === job.resultPrUrl && link.prNumber != null)
        : undefined
      return pr ? [{ job, pr }] : []
    })[0]
  if (newestRunWithPr) {
    const { job, pr } = newestRunWithPr
    const prNumber = pr.prNumber
    if (prNumber != null && (pr.prState === 'open' || pr.prState === 'draft' || pr.prState == null)) {
      return { kind: 'review', repoId: job.repoId, prNumber }
    }
    if (pr.prState === 'merged') return null
    // A closed PR (and unknown states) allow the selector to consider the PLAN/thread below.
  }

  const newestPlan = newestFirst(input.runs.filter(job => job.command === 'PLAN' && job.state === 'COMPLETED'))[0]
  if (newestPlan) {
    const completedRunAfterPlan = input.runs.some(job =>
      job.command === 'RUN' && job.state === 'COMPLETED' && Date.parse(job.queuedAt) > Date.parse(newestPlan.queuedAt),
    )
    if (!completedRunAfterPlan) {
      const liveThread = input.thread?.status !== 'ARCHIVED' ? input.thread : null
      return {
        kind: 'implement',
        plan: newestPlan,
        threadId: newestPlan.threadId !== null && newestPlan.threadId === liveThread?.id ? newestPlan.threadId : null,
      }
    }
  }

  if (input.thread && input.thread.status !== 'ARCHIVED') return { kind: 'openThread', threadId: input.thread.id }
  return { kind: 'writeSpec' }
}

export function ticketNextStepHref(step: TicketNextStep, slug: string, ticketRef: string): { path: string; query?: Record<string, string> } {
  switch (step.kind) {
    case 'review':
      return {
        path: `/${slug}/fleet/dispatch`,
        query: { command: 'REVIEW', repoId: step.repoId, prNumber: String(step.prNumber) },
      }
    case 'implement':
      if (step.threadId !== null) return { path: `/${slug}/threads/${step.threadId}` }
      return {
        path: `/${slug}/fleet/dispatch`,
        query: {
          command: 'RUN',
          repoId: step.plan.repoId,
          feature: step.plan.feature,
          ...(step.plan.resultBranch !== null ? { ref: step.plan.resultBranch } : {}),
          tickets: ticketRef,
        },
      }
    case 'openThread':
      return { path: `/${slug}/threads/${step.threadId}` }
    case 'writeSpec':
      return ticketThreadStartLink(slug, ticketRef)
  }
}

export function ticketFixHref(step: Extract<TicketNextStep, { kind: 'review' }>, slug: string): { path: string; query: Record<string, string> } {
  return {
    path: `/${slug}/fleet/dispatch`,
    query: { command: 'FIX', repoId: step.repoId, prNumber: String(step.prNumber) },
  }
}
