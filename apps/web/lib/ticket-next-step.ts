import { isActiveJobState } from '~/lib/fleet-jobs'
import type { TicketFleetJobDto } from '~/lib/fleet-types'
import { ticketThreadStartLink } from '~/lib/ticket-thread-start'
import type { ThreadWorktreeDto } from '~/lib/thread-types'

export type TicketNextStep =
  | { kind: 'progress' | 'inspect' | 'result'; jobId: string }
  | { kind: 'plan'; threadId: string }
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

const isOwnCompletedPlan = (job: TicketFleetJobDto): boolean => job.command === 'PLAN' && job.state === 'COMPLETED' && !job.flowId

/**
 * US-007: the ticket's finished plan that a dispatch can follow — the newest completed `PLAN` by
 * `queuedAt`, or null when there is none or when a completed `RUN` was queued after it. #849: a flow's own plan never
 * counts, because the flow dispatches the run that follows it.
 */
export function readyPlan(runs: readonly TicketFleetJobDto[]): TicketFleetJobDto | null {
  const plan = newestFirst(runs.filter(isOwnCompletedPlan))[0]
  if (!plan) return null
  const completedRunAfterPlan = runs.some(job =>
    job.command === 'RUN' && job.state === 'COMPLETED' && Date.parse(job.queuedAt) > Date.parse(plan.queuedAt),
  )
  return completedRunAfterPlan ? null : plan
}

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

  const newestPlan = readyPlan(input.runs)
  if (newestPlan) {
    const liveThread = input.thread?.status !== 'ARCHIVED' ? input.thread : null
    return {
      kind: 'implement',
      plan: newestPlan,
      threadId: newestPlan.threadId !== null && newestPlan.threadId === liveThread?.id ? newestPlan.threadId : null,
    }
  }

  if (input.thread && input.thread.status !== 'ARCHIVED') return { kind: 'openThread', threadId: input.thread.id }
  return { kind: 'writeSpec' }
}

export function ticketNextStepHref(step: TicketNextStep, slug: string, ticketRef: string): { path: string; query?: Record<string, string> } {
  switch (step.kind) {
    case 'progress':
    case 'inspect':
    case 'result':
      return { path: `/${slug}/fleet/jobs/${step.jobId}` }
    case 'plan':
      return { path: `/${slug}/threads/${step.threadId}` }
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

export type TicketDiscussion = {
  id: string
  status: string
  title?: string
  /** thread-grow-in-place US-015: the thread's worktrees, oldest first (the API list answer carries them). */
  worktrees?: Array<Pick<ThreadWorktreeDto, 'specPublished'>>
}

/**
 * thread-grow-in-place US-015: the published spec belongs to a worktree, so a linked thread offers the plan step — and
 * shows the published label on the ticket page — once its first worktree has published one.
 */
export function ticketThreadSpecPublished(thread: TicketDiscussion | null): boolean {
  return thread?.worktrees?.[0]?.specPublished === true
}

/**
 * The work action that may be the main button in this status. Once a fix waits for a person, the decision on it leads,
 * and a finished ticket needs nothing: only a job that still runs, or an open PR of a fix in review, comes before that.
 */
export function stepForStatus(status: string, step: TicketNextStep | null): TicketNextStep | null {
  if (step === null || step.kind === 'progress') return step
  if (status === 'VERIFY_FIX') return step.kind === 'review' ? step : null
  return status === 'CLOSED' || status === 'REJECTED' ? null : step
}

/** Include read-only destinations even when there is no new work to dispatch. */
export function ticketWorkAction(runs: TicketFleetJobDto[], links: TicketNextStepInput['links'], threads: TicketDiscussion[]): TicketNextStep | null {
  const ordered = newestFirst(runs)
  const active = ordered.find(job => isActiveJobState(job.state))
  if (active) return { kind: 'progress', jobId: active.id }
  const latest = ordered[0]
  if (latest && ['FAILED', 'CRASHED', 'ESCALATED'].includes(latest.state)) return { kind: 'inspect', jobId: latest.id }

  const live = threads.filter(item => item.status !== 'ARCHIVED')
  const plan = ordered.find(isOwnCompletedPlan)
  const thread = live.find(item => item.id === plan?.threadId) ?? live[0] ?? null
  // An old merged PR must not hide a newer plan for a follow-up.
  const current = plan ? ordered.filter(job => Date.parse(job.queuedAt) >= Date.parse(plan.queuedAt)) : ordered
  const step = ticketNextStep({ runs: current, links, thread })
  if (step?.kind === 'review' || step?.kind === 'implement') return step
  if (latest?.state === 'COMPLETED' && latest.command === 'RUN') return { kind: 'result', jobId: latest.id }
  if (step?.kind === 'openThread' && ticketThreadSpecPublished(thread) && !plan) return { kind: 'plan', threadId: thread.id }
  return step
}
