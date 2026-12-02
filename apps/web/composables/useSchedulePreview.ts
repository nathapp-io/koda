import { apiPath } from '~/lib/api-path'

export interface SchedulePreviewDto {
  cron: string
  timezone: string
  nextFires: string[]
}

/** API-computed next fires for a schedule being edited; cron parsing remains server-owned. */
export function useSchedulePreview(slug: string) {
  const { $api } = useApi()

  async function preview(cron: string, timezone: string): Promise<string[]> {
    const answer = await $api.post<SchedulePreviewDto>(apiPath`/projects/${slug}/fleet/schedules/preview`, { cron, timezone })
    return answer.nextFires
  }

  return { preview }
}
