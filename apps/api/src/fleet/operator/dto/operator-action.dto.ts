import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional, IsString } from 'class-validator';
import { KodaPageQuery } from '../../../common/dto/koda-page.query';
import {
  OPERATOR_ACTION_KINDS,
  OPERATOR_ACTION_OUTCOMES,
  type OperatorActionKind,
  type OperatorActionOutcome,
  type OperatorActionRecord,
  type OperatorActionSwitchRecord,
  type RestartRunnerEvidence,
  type StopJobEvidence,
} from '../domain/operator-action.domain';

const DATE = { format: 'date-time' } as const;
const NULLABLE_DATE = { type: String, format: 'date-time', nullable: true } as const;

/** US-011: one action's switch, as `GET /fleet/operator` answers it. */
export class OperatorActionSwitchDto {
  @ApiProperty({ enum: OPERATOR_ACTION_KINDS, description: 'The action, which is the switch id' }) declare id: OperatorActionKind;
  @ApiProperty({ description: 'A switch without a row is on' }) declare enabled: boolean;

  static from(record: OperatorActionSwitchRecord): OperatorActionSwitchDto {
    return Object.assign(new OperatorActionSwitchDto(), { id: record.id, enabled: record.enabled });
  }
}

/**
 * US-011: one stored action as the log answers it. It holds no user and no boot id: the evidence
 * is reduced to the silent time of a stop or the ignored cancels of a restart.
 */
export class OperatorActionDto {
  @ApiProperty() declare id: string;
  @ApiProperty({ enum: OPERATOR_ACTION_KINDS }) declare kind: OperatorActionKind;
  @ApiProperty({ enum: OPERATOR_ACTION_OUTCOMES }) declare outcome: OperatorActionOutcome;
  @ApiProperty() declare subjectId: string;
  @ApiProperty() declare subjectName: string;
  @ApiProperty({ type: String, nullable: true, description: "The slug of the action's project of today; null for a restart" })
  declare projectSlug: string | null;
  @ApiProperty(DATE) declare startedAt: string;
  @ApiProperty(NULLABLE_DATE) declare finishedAt: string | null;
  @ApiProperty({ type: Number, nullable: true, description: 'How long the job had been silent when the stop started; null for a restart' })
  declare silentSec: number | null;
  @ApiProperty({ type: Number, nullable: true, description: 'How many cancels the runner had ignored when the restart started; null for a stop' })
  declare ignoredCancels: number | null;

  static from(action: OperatorActionRecord): OperatorActionDto {
    return Object.assign(new OperatorActionDto(), {
      id: action.id,
      kind: action.kind,
      outcome: action.outcome,
      subjectId: action.subjectId,
      subjectName: action.subjectName,
      projectSlug: action.projectSlug,
      startedAt: action.startedAt.toISOString(),
      finishedAt: action.finishedAt ? action.finishedAt.toISOString() : null,
      silentSec: silentSecOf(action),
      ignoredCancels: ignoredCancelsOf(action),
    });
  }
}

/** `GET /fleet/operator/actions`: a page of actions, the six fields `toPageResult` sends. */
export class OperatorActionPageDto {
  @ApiProperty({ type: () => [OperatorActionDto] }) declare records: OperatorActionDto[];
  @ApiProperty() declare total: number;
  @ApiProperty() declare current: number;
  @ApiProperty() declare size: number;
  @ApiProperty() declare hasNext: boolean;
  @ApiProperty() declare hasPrev: boolean;
}

/** US-011: a page of actions — `KodaPageQuery` plus an optional project. */
export class ListOperatorActionsQuery extends KodaPageQuery {
  @ApiPropertyOptional({ description: "Only the actions of this project; a runner's action has no project and is left out" })
  @IsOptional()
  @IsString({ message: 'common.validation.isString' })
  projectId?: string;
}

/** US-011: the body of `PATCH /fleet/operator/actions/:id` — the switch of one action. */
export class UpdateOperatorActionDto {
  @ApiProperty({ description: 'Whether the operator runs this action' })
  @IsBoolean({ message: 'common.validation.isBoolean' })
  declare enabled: boolean;
}

/** The silent time a stop recorded; null for an action of another kind or evidence without it. */
function silentSecOf(action: OperatorActionRecord): number | null {
  if (action.kind !== 'stop_job') return null;
  const evidence = action.evidence as Partial<StopJobEvidence>;
  return typeof evidence.silentSec === 'number' ? evidence.silentSec : null;
}

/** The ignored cancels a restart recorded; null for an action of another kind or evidence without it. */
function ignoredCancelsOf(action: OperatorActionRecord): number | null {
  if (action.kind !== 'restart_runner') return null;
  const evidence = action.evidence as Partial<RestartRunnerEvidence>;
  return typeof evidence.ignoredCancels === 'number' ? evidence.ignoredCancels : null;
}
