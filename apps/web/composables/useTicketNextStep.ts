import { ref } from 'vue'
import { apiPath } from '~/lib/api-path'
import { ticketNextStep } from '~/lib/ticket-next-step'
import type { TicketNextStep, TicketNextStepInput } from '~/lib/ticket-next-step'
import type { TicketFleetJobDto } from '~/lib/fleet-types'

type ReadAccess = { runs: boolean; threads: boolean }

export function useTicketNextStep(slug: string, ticketRef: string) {
  const step = ref<TicketNextStep | null>(null)
  let latestLoad = 0
  const { $api } = useApi()

  async function load(links: TicketNextStepInput['links'], can: ReadAccess): Promise<void> {
    const loadId = ++latestLoad
    step.value = null
    try {
      const [runAnswer, threadAnswer] = await Promise.all([
        can.runs
          ? $api.get<unknown>(apiPath`/projects/${slug}/tickets/${ticketRef}/fleet-jobs`)
          : Promise.resolve([]),
        can.threads
          ? $api.get<unknown>(apiPath`/projects/${slug}/threads`, { query: { ticket: ticketRef, size: '20' } })
          : Promise.resolve(null),
      ])
      if (loadId !== latestLoad) return
      if (!Array.isArray(runAnswer)) return
      const runRows = runAnswer as TicketFleetJobDto[]
      let thread: TicketNextStepInput['thread'] = null
      if (can.threads) {
        if (threadAnswer === null || typeof threadAnswer !== 'object' || !Array.isArray((threadAnswer as { items?: unknown }).items)) return
        const live = (threadAnswer as { items: Array<{ id: string; status: string }> }).items.find(item => item.status !== 'ARCHIVED')
        thread = live ? { id: live.id, status: live.status } : null
      }
      step.value = ticketNextStep({ runs: runRows, links, thread })
    }
    catch {
      if (loadId === latestLoad) step.value = null
    }
  }

  return { step, load }
}
