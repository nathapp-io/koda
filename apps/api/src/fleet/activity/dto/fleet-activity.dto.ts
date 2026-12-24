import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { jobFeatureFor } from '../../common/readable-thread';
import type { FleetActivityRecord } from '../domain/fleet-activity.domain';

/** #760: a dispatched THREAD job is stored with a feature that holds its thread's id. The feed has no thread to check it against, so nobody is answered it. */
function payloadOf(stored: unknown): Record<string, unknown> {
  const payload = (stored ?? {}) as Record<string, unknown>;
  const { command, feature } = payload;
  return typeof command === 'string' && typeof feature === 'string'
    ? { ...payload, feature: jobFeatureFor({ command, feature }, false) } : payload;
}

export class FleetActivityDto {
  @ApiProperty() declare id: string;
  @ApiProperty({ enum: ['USER', 'AGENT', 'RUNNER', 'SYSTEM'] }) declare actorType: 'USER' | 'AGENT' | 'RUNNER' | 'SYSTEM';
  @ApiProperty() declare actorId: string;
  @ApiProperty() declare action: string;
  @ApiProperty() declare entityType: string;
  @ApiProperty() declare entityId: string;
  @ApiPropertyOptional({ nullable: true, type: String }) declare jobId: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) declare projectId: string | null;
  @ApiPropertyOptional({ nullable: true, type: String }) declare responsibleUserId: string | null;
  @ApiProperty({ type: Object }) declare payload: Record<string, unknown>;
  @ApiProperty() declare createdAt: string;

  static from(r: FleetActivityRecord): FleetActivityDto {
    return Object.assign(new FleetActivityDto(), {
      id: r.id,
      actorType: r.actorType as FleetActivityDto['actorType'],
      actorId: r.actorId,
      action: r.action,
      entityType: r.entityType,
      entityId: r.entityId,
      jobId: r.jobId,
      projectId: r.projectId,
      responsibleUserId: r.responsibleUserId,
      payload: payloadOf(r.payload),
      createdAt: r.createdAt.toISOString(),
    });
  }
}
