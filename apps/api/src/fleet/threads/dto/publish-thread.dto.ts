import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';

export class PublishThreadDto {
  @ApiPropertyOptional({ type: Boolean, description: 'Open a draft pull request for the published changes' })
  @IsOptional()
  @IsBoolean()
  openPr?: boolean;
}
