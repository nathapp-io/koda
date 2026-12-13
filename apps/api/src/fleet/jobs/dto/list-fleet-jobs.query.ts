import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { KodaPageQuery } from '../../../common/dto/koda-page.query';
import { FleetJobState } from '../../../common/enums';
import { RUN_GROUPS, RUN_LINKS } from '../domain/fleet-job.domain';

export class ListFleetJobsQuery extends KodaPageQuery {
  @ApiPropertyOptional({ enum: [...RUN_GROUPS], description: 'Active jobs or jobs with failures, escalations or pending fleet approvals' })
  @IsOptional() @IsIn(RUN_GROUPS) group?: typeof RUN_GROUPS[number];
  @ApiPropertyOptional({ enum: [...RUN_LINKS], description: 'Jobs linked to a schedule, thread or ticket' })
  @IsOptional() @IsIn(RUN_LINKS) linked?: typeof RUN_LINKS[number];
  @ApiPropertyOptional({ enum: Object.values(FleetJobState) }) @IsOptional() @IsIn(Object.values(FleetJobState)) state?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(64) repoId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(64) runnerId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(64) requestedById?: string;
  @ApiPropertyOptional({ description: 'nax feature name (plan D10)' }) @IsOptional() @IsString() @MaxLength(128) feature?: string;
  @ApiPropertyOptional({ description: 'Only jobs dispatched by this schedule (S1b §3.4)' }) @IsOptional() @IsString() @MaxLength(64) scheduleId?: string;
}
