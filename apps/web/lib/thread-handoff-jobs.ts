import { shallowRef } from 'vue'
import type { Ref } from 'vue'
import { apiPath } from '~/lib/api-path'
import type { FleetJobDto } from '~/lib/fleet-types'
import type { HandoffJobs } from '~/lib/thread-timeline'
import type { ThreadHandoff, ThreadHandoffJob } from '~/lib/thread-types'

export interface HandoffJobsDeps {
  api: { get: <T = unknown>(path: string) => Promise<T> }
  slug: string
}

export interface HandoffJobsController {
  jobs: Ref<HandoffJobs>
  sync: (handoff: ThreadHandoff | readonly ThreadHandoff[]) => Promise<void>
  refreshJob: (jobId: string) => Promise<void>
  isHandoffJob: (jobId: string) => boolean
}

/** Loads each worktree's latest PLAN and RUN, keyed by globally unique job id. */
export function createHandoffJobs(deps: HandoffJobsDeps): HandoffJobsController {
  const jobs = shallowRef<HandoffJobs>({ plan: null, run: null, byId: {} })
  let handoffs: readonly ThreadHandoff[] = []
  let current = new Map<string, ThreadHandoffJob>()
  const tickets = new Map<string, number>()
  let nextTicket = 0

  const setDetails = (byId: Record<string, FleetJobDto | null>): void => {
    // Preserve single-handoff consumers while all multi-worktree consumers use byId.
    const single = handoffs.length === 1 ? handoffs[0] : undefined
    jobs.value = {
      plan: single?.plan ? byId[single.plan.jobId] ?? null : null,
      run: single?.run ? byId[single.run.jobId] ?? null : null,
      byId,
    }
  }
  const isCurrent = (ticket: number, jobId: string): boolean =>
    tickets.get(jobId) === ticket && current.has(jobId)

  const fetchJob = async (jobId: string): Promise<void> => {
    const ticket = ++nextTicket
    tickets.set(jobId, ticket)
    try {
      const job = await deps.api.get<FleetJobDto>(apiPath`/projects/${deps.slug}/fleet/jobs/${jobId}`)
      if (isCurrent(ticket, jobId)) setDetails({ ...jobs.value.byId, [jobId]: job })
    } catch {
      if (isCurrent(ticket, jobId) && jobs.value.byId?.[jobId]?.id !== jobId) {
        setDetails({ ...jobs.value.byId, [jobId]: null })
      }
    }
  }

  const sync = async (next: ThreadHandoff | readonly ThreadHandoff[]): Promise<void> => {
    handoffs = 'plan' in next ? [next] : next
    current = new Map(handoffs.flatMap(handoff => [handoff.plan, handoff.run])
      .filter((entry): entry is ThreadHandoffJob => entry !== null).map(entry => [entry.jobId, entry]))
    // Evict removed jobs and request tickets. Late responses cannot reintroduce them.
    for (const id of tickets.keys()) if (!current.has(id)) tickets.delete(id)
    setDetails(Object.fromEntries([...current.keys()].map(id => [id, jobs.value.byId?.[id] ?? null])))
    await Promise.all([...current.values()].map(async entry => {
      const cached = jobs.value.byId?.[entry.jobId]
      if (cached?.id === entry.jobId && cached.state === entry.state) return
      await fetchJob(entry.jobId)
    }))
  }

  const isHandoffJob = (jobId: string): boolean => current.has(jobId)
  const refreshJob = async (jobId: string): Promise<void> => {
    if (isHandoffJob(jobId)) await fetchJob(jobId)
  }

  return { jobs, sync, refreshJob, isHandoffJob }
}
