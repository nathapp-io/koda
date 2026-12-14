import { ref } from 'vue'
import { extractErrorStatus } from '~/composables/useApi'
import { apiPath } from '~/lib/api-path'
import { ticketWorkAction, type TicketDiscussion } from '~/lib/ticket-next-step'
import type { TicketNextStep, TicketNextStepInput } from '~/lib/ticket-next-step'
import type { TicketFleetJobDto } from '~/lib/fleet-types'

type ReadAccess = { runs: boolean; threads: boolean }

function lostAccess(result: PromiseSettledResult<unknown>): boolean {
  if (result.status !== 'rejected') return false
  const status = extractErrorStatus(result.reason)
  return status === 401 || status === 403 || status === 404
}

export function useTicketNextStep(slug: string, ticketRef: string) {
  const step = ref<TicketNextStep | null>(null)
  const runs = ref<TicketFleetJobDto[]>([])
  const threads = ref<TicketDiscussion[]>([])
  const failed = ref(false)
  const loading = ref(false)
  let latestLoad = 0
  const { $api } = useApi()

  async function load(links: TicketNextStepInput['links'], can: ReadAccess): Promise<void> {
    const loadId = ++latestLoad
    step.value = null
    loading.value = true
    if (!can.runs) runs.value = []
    if (!can.threads) threads.value = []
    const [jobs, discussions] = await Promise.allSettled([
      can.runs
        ? $api.get<TicketFleetJobDto[]>(apiPath`/projects/${slug}/tickets/${ticketRef}/fleet-jobs`)
        : Promise.resolve([]),
      can.threads
        ? $api.get<{ items: TicketDiscussion[]; threadsEnabled?: boolean }>(apiPath`/projects/${slug}/threads`, { query: { ticket: ticketRef, size: '20' } })
        : Promise.resolve({ items: [], threadsEnabled: true }),
    ])
    if (loadId !== latestLoad) return
    loading.value = false
    const rows = jobs.status === 'fulfilled' ? jobs.value : null
    const items = discussions.status === 'fulfilled' ? discussions.value?.items : null
    if (lostAccess(jobs)) runs.value = []
    if (lostAccess(discussions)) threads.value = []
    if (Array.isArray(rows)) runs.value = rows
    if (Array.isArray(items)) threads.value = items
    failed.value = !Array.isArray(rows) || !Array.isArray(items)
    if (failed.value) return
    let action = ticketWorkAction(runs.value, links, threads.value)
    // Recent discussions are a preview. An older plan can still belong to a live thread.
    const id = action?.kind === 'implement' ? action.plan.threadId : null
    if (action?.kind === 'implement' && can.threads && id && !threads.value.some(t => t.id === id)) {
      loading.value = true
      try {
        const origin = await $api.get<TicketDiscussion & { ticket?: { ref: string } | null }>(apiPath`/projects/${slug}/threads/${id}`)
        if (loadId !== latestLoad) return
        if (origin.id === id && origin.ticket?.ref === ticketRef && origin.status !== 'ARCHIVED') {
          action = { ...action, threadId: id }
        }
      } catch (error) {
        if (loadId !== latestLoad) return
        if (extractErrorStatus(error) !== 404) {
          failed.value = true
          return
        }
      } finally {
        if (loadId === latestLoad) loading.value = false
      }
    }
    if (discussions.status === 'fulfilled' && discussions.value.threadsEnabled === false) {
      if (action?.kind === 'writeSpec') return
      if ((action?.kind === 'plan' || action?.kind === 'implement') && action.threadId) {
        action = { kind: 'openThread', threadId: action.threadId }
      }
    }
    step.value = action
  }

  return { step, runs, threads, failed, loading, load }
}
