import { heartbeatStatus, type HeartbeatRecord } from '../heartbeats/domain/heartbeat.domain';
import type { AttentionItem } from './dashboard.types';

/**
 * US-004: one item for each heartbeat whose state is `late` or `failed`. Both states share the key
 * `<kind>:<id>`, so a failed heartbeat that goes late stays the one finding it already was. A heartbeat
 * belongs to no project: the rules add these items in the global scope only, and at most
 * `HEARTBEATS_MAX` exist, so the kind is never partial.
 */
export function heartbeatItems(heartbeats: readonly HeartbeatRecord[], now: Date): AttentionItem[] {
  return heartbeats.flatMap((heartbeat): AttentionItem[] => {
    const { state, since } = heartbeatStatus(heartbeat, now);
    if (state !== 'late' && state !== 'failed') return [];
    return [{
      key: `heartbeat_late:${heartbeat.id}`,
      kind: 'heartbeat_late',
      severity: 'error',
      subjectType: 'heartbeat',
      subjectId: heartbeat.id,
      subjectName: heartbeat.name,
      projectSlug: null,
      since: since === null ? null : since.toISOString(),
      heartbeat: state,
      lastPingAt: heartbeat.lastPingAt === null ? null : heartbeat.lastPingAt.toISOString(),
    }];
  });
}
