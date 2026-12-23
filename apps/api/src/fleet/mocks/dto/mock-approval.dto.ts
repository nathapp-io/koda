import { ApiProperty } from '@nestjs/swagger';
import { IsInt, Max, Min } from 'class-validator';

/** A version number is a positive 32-bit integer. */
const MAX_VERSION = 2_147_483_647;

export class ApproveMockDto {
  @ApiProperty({ type: 'integer', minimum: 1, maximum: MAX_VERSION, description: 'The version of the mock to approve' })
  @IsInt({ message: 'common.validation.isInt' })
  @Min(1, { message: 'common.validation.min|{"min":1}' })
  @Max(MAX_VERSION, { message: `common.validation.max|{"max":${MAX_VERSION}}` })
  version: number;
}
