import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';

/**
 * The body of `PATCH /fleet/repos/:id/ci-rerun`. The field is required, so a body that omits it
 * (or sends a non-boolean) is a 400 and never reaches the service.
 */
export class UpdateCiRerunDto {
  @ApiProperty({ description: 'Allow koda to rerun the timed-out CI runs of this repository\'s pull requests' })
  @IsBoolean() declare enabled: boolean;
}
