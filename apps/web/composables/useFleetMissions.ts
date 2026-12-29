import { apiPath } from '~/lib/api-path'
import { isPendingMissionWrite } from '~/lib/fleet-missions'
import type { MissionDetailDto, MissionDto, MissionItemDto, MissionLimitsResult, MissionPage } from '~/lib/fleet-missions'
import type { MissionLimitsBody } from '~/lib/mission-limits'
import type { MissionPlanFiles, MissionStartBody } from '~/lib/mission-start'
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

  const list = (page: number, threadId?: string): Promise<MissionPage> => {
    const query = `?current=${encodeURIComponent(String(page))}&size=20${threadId === undefined ? '' : `&threadId=${encodeURIComponent(threadId)}`}`
    return $api.get<MissionPage>(`${root}${query}`)
  }
  const get = (missionId: string): Promise<MissionDetailDto> => $api.get<MissionDetailDto>(item(missionId))
  /** The Markdown plan files of one repository's default branch (missions-from-web US-001's read). */
  const planFiles = (repoId: string): Promise<MissionPlanFiles> =>
    $api.get<MissionPlanFiles>(`${root}/plan-files?repoId=${encodeURIComponent(repoId)}`)

  async function write<T>(request: Promise<T | ApprovalRequestSummary>): Promise<MissionWrite<T>> {
    const data = await request
    return isPendingMissionWrite(data) ? { kind: 'pending', request: data } : { kind: 'done', value: data }
  }

  /** Starts a mission; the gated route answers the mission, or the approval request of its start. */
  const start = (body: MissionStartBody): Promise<MissionWrite<MissionDto>> =>
    write<MissionDto>($api.post<MissionDto | ApprovalRequestSummary>(root, { ...body }))
  const pause = (missionId: string): Promise<MissionWrite<MissionDto>> =>
    write<MissionDto>($api.post<MissionDto | ApprovalRequestSummary>(`${item(missionId)}/pause`))
  const resume = (missionId: string): Promise<MissionWrite<MissionDto>> =>
    write<MissionDto>($api.post<MissionDto | ApprovalRequestSummary>(`${item(missionId)}/resume`))
  const stop = (missionId: string): Promise<MissionWrite<MissionDto>> =>
    write<MissionDto>($api.post<MissionDto | ApprovalRequestSummary>(`${item(missionId)}/stop`))
  const answer = (missionId: string, itemId: string, answer: string): Promise<MissionWrite<MissionItemDto>> =>
    write<MissionItemDto>($api.post<MissionItemDto | ApprovalRequestSummary>(`${itemPath(missionId, itemId)}/answer`, { answer }))
  const changeLimits = (missionId: string, body: MissionLimitsBody): Promise<MissionWrite<MissionLimitsResult>> =>
    write<MissionLimitsResult>($api.post<MissionLimitsResult | ApprovalRequestSummary>(`${item(missionId)}/limits`, { ...body }))

  return { list, get, planFiles, start, pause, resume, stop, answer, changeLimits }
}
