import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { KodaPageQuery } from '../../../common/dto/koda-page.query';
import { PLAN_THREAD_ID_MAX_CHARS } from '../mission-input';

export class ListMissionsQuery extends KodaPageQuery {
  @ApiPropertyOptional({ maxLength: PLAN_THREAD_ID_MAX_CHARS, description: 'Only the missions started from that thread' })
  @IsOptional()
  @IsString()
  @MaxLength(PLAN_THREAD_ID_MAX_CHARS)
  threadId?: string;
}
