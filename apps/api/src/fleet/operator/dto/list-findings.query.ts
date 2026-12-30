import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString } from 'class-validator';
import { KodaPageQuery } from '../../../common/dto/koda-page.query';
import { FINDING_STATES, type FindingState } from '../domain/operator.domain';

/** US-004: a page of findings — `KodaPageQuery` plus the state and an optional project. */
export class ListFindingsQuery extends KodaPageQuery {
  @ApiPropertyOptional({ enum: FINDING_STATES, default: 'open', description: 'open (the default) or closed' })
  @IsOptional()
  @IsIn(FINDING_STATES, { message: 'common.validation.isIn' })
  state: FindingState = 'open';

  @ApiPropertyOptional({ description: 'Only the findings of this project; a finding without a project is left out' })
  @IsOptional()
  @IsString({ message: 'common.validation.isString' })
  projectId?: string;
}
