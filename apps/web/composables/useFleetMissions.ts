import { apiPath } from '~/lib/api-path'
import { isPendingMissionWrite } from '~/lib/fleet-missions'
import type { MissionDetailDto, MissionDto, MissionItemDto, MissionPage } from '~/lib/fleet-missions'
import type { ApprovalRequestSummary } from '~/lib/approval-requests'

/**
 * What a mission write answered: either the saved row, or the approval request the gated route opened
 * instead (HTTP 202, `ApprovalPendingFilter`). The page hands a pending request to the approval UI.
 */
export type MissionWrite<T> = { kind: 'done'; value: T } | { kind: 'pending'; request: ApprovalRequestSummary }

export function useFleetMissions(slug: string) {
  const { $api } = useApi()
  const root = apiPath`/projects/${slug}/fleet/missions`
  const item = (missionId: string): string => `${root}/${encodeURIComponent(missionId)}`
  const itemPath = (missionId: string, itemId: string): string => `${item(missionId)}/items/${encodeURIComponent(itemId)}`

  const list = (page: number): Promise<MissionPage> =>
    $api.get<MissionPage>(`${root}?current=${encodeURIComponent(String(page))}&size=20`)
  const get = (missionId: string): Promise<MissionDetailDto> => $api.get<MissionDetailDto>(item(missionId))

  async function write<T>(request: Promise<T | ApprovalRequestSummary>): Promise<MissionWrite<T>> {
    const data = await request
    return isPendingMissionWrite(data) ? { kind: 'pending', request: data } : { kind: 'done', value: data }
  }

  const pause = (missionId: string): Promise<MissionWrite<MissionDto>> =>
    write<MissionDto>($api.post<MissionDto | ApprovalRequestSummary>(`${item(missionId)}/pause`))
  const resume = (missionId: string): Promise<MissionWrite<MissionDto>> =>
    write<MissionDto>($api.post<MissionDto | ApprovalRequestSummary>(`${item(missionId)}/resume`))
  const stop = (missionId: string): Promise<MissionWrite<MissionDto>> =>
    write<MissionDto>($api.post<MissionDto | ApprovalRequestSummary>(`${item(missionId)}/stop`))
  const answer = (missionId: string, itemId: string, answer: string): Promise<MissionWrite<MissionItemDto>> =>
    write<MissionItemDto>($api.post<MissionItemDto | ApprovalRequestSummary>(`${itemPath(missionId, itemId)}/answer`, { answer }))

  return { list, get, pause, resume, stop, answer }
}
