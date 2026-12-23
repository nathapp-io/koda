import { ApiProperty } from '@nestjs/swagger';
import { ValidationAppException } from '@nathapp/nestjs-common';
import { IsInt, Max, Min } from 'class-validator';

/** A version number is a positive 32-bit integer. */
export const MAX_VERSION = 2_147_483_647;

export class ApproveMockDto {
  @ApiProperty({ type: 'integer', minimum: 1, maximum: MAX_VERSION, description: 'The version of the mock to approve' })
  @IsInt({ message: 'common.validation.isInt' })
  @Min(1, { message: 'common.validation.min|{"min":1}' })
  @Max(MAX_VERSION, { message: `common.validation.max|{"max":${MAX_VERSION}}` })
  version: number;
}

/** The `version` query of a withdrawal: the version the caller expects to withdraw, when they name one. */
export function parseExpectedVersion(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'string' && /^[1-9][0-9]{0,9}$/.test(raw) && Number(raw) <= MAX_VERSION) return Number(raw);
  throw new ValidationAppException({ reason: 'version' }, 'mocks.input');
}
