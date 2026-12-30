import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';

/** US-005: the body of `PATCH /fleet/operator/checks/:id` — the switch of one check. */
export class UpdateOperatorCheckDto {
  @ApiProperty({ description: 'Whether the operator runs this check' })
  @IsBoolean({ message: 'common.validation.isBoolean' })
  declare enabled: boolean;
}
