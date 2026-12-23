import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';

/** Body of the PIN rule for passkey sign-in. Strictly boolean, like the two-factor setting beside it. */
export class UpdateInstancePasskeysDto {
  @ApiProperty({ description: 'Whether a passkey sign-in must verify the person (PIN, biometrics or device password)', type: Boolean })
  @IsBoolean()
  requirePasskeyVerification!: boolean;
}

/** The rule as both routes answer it. */
export class InstancePasskeysDto {
  @ApiProperty({ description: 'Whether a passkey sign-in must verify the person (PIN, biometrics or device password)' })
  requirePasskeyVerification!: boolean;

  static from(requirePasskeyVerification: boolean): InstancePasskeysDto {
    return { requirePasskeyVerification };
  }
}
