import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';

/**
 * The body of `PATCH /fleet/repos/:id/mission-merge`. The field is required, so a body that omits it
 * (or sends a non-boolean) is a 400 and never reaches the service.
 */
export class UpdateMissionMergeDto {
  @ApiProperty({ description: 'Allow koda to merge a mission\'s checkpoint when the mission\'s other gates are met' })
  @IsBoolean() declare enabled: boolean;
}
