/**
 * missions-attention US-006: the outbox event that asks for a checkpoint's comment on the mission's pull request.
 * No Nest imports here, so the mission engine and the subscriber share one name, payload and parser without a
 * module cycle.
 */
export const FLEET_MISSION_CHECKPOINT = 'fleet_mission_checkpoint';

/** The ids the handler reads the mission, its checkpoint and the repository through. `eventId` is the checkpoint's. */
export interface MissionCheckpointPayload {
  checkpointId: string;
  missionId: string;
  projectId: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/** Answers the ids of a checkpoint event, and null for anything else. */
export function parseMissionCheckpointPayload(raw: unknown): MissionCheckpointPayload | null {
  if (!isObject(raw)) return null;
  const { checkpointId, missionId, projectId } = raw;
  if (!isText(checkpointId) || !isText(missionId) || !isText(projectId)) return null;
  return { checkpointId, missionId, projectId };
}
