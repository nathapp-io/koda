import { ApiProperty } from '@nestjs/swagger';
import { SECRET_LEVELS, type SecretLevel } from '../../../config/secret-stores.config';
import { SECRET_DELIVERIES, SECRET_SCOPES, type Secret, type SecretDelivery, type SecretScope } from '../secret.domain';

/** One secret as metadata. Neither the value nor its store key is a property here. */
export class SecretDto {
  @ApiProperty() declare id: string;
  @ApiProperty({ enum: SECRET_SCOPES }) declare scope: SecretScope;
  @ApiProperty({ type: String, nullable: true }) declare projectId: string | null;
  @ApiProperty({ type: String, nullable: true }) declare repoId: string | null;
  @ApiProperty() declare name: string;
  @ApiProperty({ enum: SECRET_LEVELS }) declare level: SecretLevel;
  @ApiProperty({ enum: SECRET_DELIVERIES, isArray: true }) declare deliveries: SecretDelivery[];
  @ApiProperty({ description: 'Counts the values the secret has had' }) declare version: number;
  @ApiProperty({ description: 'The store that holds the current value' }) declare storeId: string;
  @ApiProperty() declare disabled: boolean;
  @ApiProperty() declare createdById: string;
  @ApiProperty() declare updatedById: string;
  @ApiProperty({ description: 'ISO 8601' }) declare createdAt: string;
  @ApiProperty({ description: 'ISO 8601' }) declare updatedAt: string;

  static from(secret: Secret): SecretDto {
    return Object.assign(new SecretDto(), {
      id: secret.id,
      scope: secret.scope,
      projectId: secret.projectId,
      repoId: secret.repoId,
      name: secret.name,
      level: secret.level,
      deliveries: [...secret.deliveries],
      version: secret.version,
      storeId: secret.storeId,
      disabled: secret.disabledAt !== null,
      createdById: secret.createdById,
      updatedById: secret.updatedById,
      createdAt: secret.createdAt.toISOString(),
      updatedAt: secret.updatedAt.toISOString(),
    });
  }
}
