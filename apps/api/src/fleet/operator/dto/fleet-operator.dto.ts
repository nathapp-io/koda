import { ApiProperty } from '@nestjs/swagger';
import { AttentionItemDto } from '../../dashboard/dto/fleet-dashboard.dto';
import { ATTENTION_KINDS, SEVERITIES, type AttentionKind, type Severity } from '../../dashboard/dashboard.types';
import {
  CHECK_OUTCOMES,
  CLOSE_REASONS,
  type CheckOutcome,
  type CloseReason,
  type OperatorCheckRecord,
  type OperatorFindingProject,
  type OperatorFindingRecord,
} from '../domain/operator.domain';
import { OperatorActionSwitchDto } from './operator-action.dto';

const DATE = { format: 'date-time' } as const;
const NULLABLE_DATE = { type: String, format: 'date-time', nullable: true } as const;

/** One of the operator's checks, with how many of its findings are open. */
export class OperatorCheckDto {
  @ApiProperty({ enum: ATTENTION_KINDS, description: 'The check, which is the attention kind it watches' }) declare id: AttentionKind;
  @ApiProperty({ description: 'A check that never ran is on' }) declare enabled: boolean;
  @ApiProperty(NULLABLE_DATE) declare lastRunAt: string | null;
  @ApiProperty({ type: String, enum: CHECK_OUTCOMES, nullable: true }) declare lastOutcome: CheckOutcome | null;
  @ApiProperty({ description: 'Findings of this check that are open' }) declare openFindings: number;

  /** A check without a row is on and has never run. */
  static from(id: AttentionKind, row: OperatorCheckRecord | undefined, openFindings: number): OperatorCheckDto {
    return Object.assign(new OperatorCheckDto(), {
      id,
      enabled: row ? row.enabled : true,
      lastRunAt: row && row.lastRunAt ? row.lastRunAt.toISOString() : null,
      lastOutcome: row ? row.lastOutcome : null,
      openFindings,
    });
  }
}

/** A project that has a stored finding. */
export class OperatorProjectDto {
  @ApiProperty() declare id: string;
  @ApiProperty() declare slug: string;

  static from(project: OperatorFindingProject): OperatorProjectDto {
    return Object.assign(new OperatorProjectDto(), { id: project.id, slug: project.slug });
  }
}

/** `GET /fleet/operator`: every check, every action's switch and the projects that have a finding. */
export class OperatorOverviewDto {
  @ApiProperty({ ...DATE, description: "The server's time of the answer" }) declare generatedAt: string;
  @ApiProperty({ type: [OperatorCheckDto], description: 'Every check, in the order of `OPERATOR_CHECK_IDS`' }) declare checks: OperatorCheckDto[];
  @ApiProperty({ type: [OperatorActionSwitchDto], description: "Each action's switch, in the order of `OPERATOR_ACTION_KINDS`" })
  declare actions: OperatorActionSwitchDto[];
  @ApiProperty({ type: [OperatorProjectDto], description: 'Each project that has a stored finding, by slug' }) declare projects: OperatorProjectDto[];
}

/** One attention item over time. */
export class OperatorFindingDto {
  @ApiProperty() declare id: string;
  @ApiProperty({ enum: ATTENTION_KINDS }) declare checkId: AttentionKind;
  @ApiProperty({ enum: SEVERITIES }) declare severity: Severity;
  @ApiProperty(DATE) declare openedAt: string;
  @ApiProperty(DATE) declare lastSeenAt: string;
  @ApiProperty(NULLABLE_DATE) declare closedAt: string | null;
  @ApiProperty({ type: String, enum: CLOSE_REASONS, nullable: true }) declare closeReason: CloseReason | null;
  @ApiProperty({
    type: AttentionItemDto,
    description: "The attention item as the check last answered it; its projectSlug is the project's slug of today",
  })
  declare item: AttentionItemDto;

  static from(finding: OperatorFindingRecord): OperatorFindingDto {
    return Object.assign(new OperatorFindingDto(), {
      id: finding.id,
      checkId: finding.checkId,
      severity: finding.severity,
      openedAt: finding.openedAt.toISOString(),
      lastSeenAt: finding.lastSeenAt.toISOString(),
      closedAt: finding.closedAt ? finding.closedAt.toISOString() : null,
      closeReason: finding.closeReason,
      // The evidence carries the slug of the day the check last answered; the project's slug of
      // today is the finding's project, and none for a finding without one.
      item: Object.assign(new AttentionItemDto(), { ...finding.evidence, projectSlug: finding.projectSlug }),
    });
  }
}

/** `GET /fleet/operator/findings`: a page of findings, the six fields `toPageResult` sends. */
export class OperatorFindingPageDto {
  @ApiProperty({ type: () => [OperatorFindingDto] }) declare records: OperatorFindingDto[];
  @ApiProperty() declare total: number;
  @ApiProperty() declare current: number;
  @ApiProperty() declare size: number;
  @ApiProperty() declare hasNext: boolean;
  @ApiProperty() declare hasPrev: boolean;
}
