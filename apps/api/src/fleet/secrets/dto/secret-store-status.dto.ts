import { ApiProperty } from '@nestjs/swagger';
import { SECRET_LEVELS, type SecretLevel } from '../../../config/secret-stores.config';

/** One configured store. Its address, mount, namespace and token file are not properties here. */
export class SecretStoreHealthDto {
  @ApiProperty({ description: 'The id the configuration gives the store' }) declare id: string;
  @ApiProperty({ description: 'The adapter behind the store' }) declare kind: string;
  @ApiProperty() declare reachable: boolean;
  @ApiProperty() declare locked: boolean;
}

export class SecretLevelBindingDto {
  @ApiProperty({ enum: SECRET_LEVELS }) declare level: SecretLevel;
  @ApiProperty({ type: String, nullable: true, description: 'Null when the level is not bound' })
  declare storeId: string | null;
  @ApiProperty({ description: 'Secrets of this level not yet on its bound store; 0 when unbound' })
  declare offBoundStore: number;
}

export class SecretStoreStatusDto {
  @ApiProperty({ type: [SecretStoreHealthDto], description: 'Ordered by id' })
  declare stores: SecretStoreHealthDto[];
  @ApiProperty({ type: [SecretLevelBindingDto], description: 'Every level, in the order LOW, STANDARD, HIGH' })
  declare bindings: SecretLevelBindingDto[];
}
