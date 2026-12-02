import { ApiProperty } from '@nestjs/swagger';
import { IsString, Length } from 'class-validator';

export class PreviewScheduleDto {
  @ApiProperty({ description: 'Five-field cron, for example "0 9 * * 1-5"; consecutive fires at least 15 minutes apart' })
  @IsString() @Length(9, 100) declare cron: string;
  @ApiProperty({ description: 'IANA timezone the cron is read in, for example Asia/Singapore' })
  @IsString() @Length(1, 64) declare timezone: string;
}

export class SchedulePreviewDto {
  @ApiProperty() declare cron: string;
  @ApiProperty() declare timezone: string;
  @ApiProperty({ type: [String], description: 'The next three scheduled fire times as ISO-8601 timestamps' })
  declare nextFires: string[];
}
