import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';

/**
 * account-2fa US-007 — the instance security setting's body and answer.
 *
 * `requireTwoFactor` is required and strictly boolean: an operator turning enforcement on must say so
 * explicitly, and a truthy string is a client bug the route answers 400 for rather than reading as
 * `true`. The same DTO validates twice — once in the global pipe, once inside the approval command,
 * which has no HTTP pipe — so both paths refuse the same bodies.
 */
export class UpdateInstanceSecurityDto {
  @ApiProperty({ description: 'Whether every account must use a second factor', type: Boolean })
  @IsBoolean()
  requireTwoFactor!: boolean;
}

/** The setting as both routes answer it. */
export class InstanceSecuritySettingDto {
  @ApiProperty({ description: 'Whether every account must use a second factor' })
  requireTwoFactor!: boolean;

  static from(requireTwoFactor: boolean): InstanceSecuritySettingDto {
    return { requireTwoFactor };
  }
}
