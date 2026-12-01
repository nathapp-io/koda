import { ApiProperty } from '@nestjs/swagger';

export const PROVIDER_KEY_STATUSES = ['available', 'missing', 'vault_off'] as const;
export type ProviderKeyStatus = (typeof PROVIDER_KEY_STATUSES)[number];

/** A deliberately minimal, secret-free status for one project's search provider key. */
export class ProviderKeyStatusDto {
  @ApiProperty({ enum: PROVIDER_KEY_STATUSES })
  declare status: ProviderKeyStatus;
}
