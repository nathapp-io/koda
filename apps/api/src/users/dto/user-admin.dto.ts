import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { UserAdminRecord } from '../domain/user-admin.domain';

export class UserAdminDto {
  @ApiProperty() declare id: string;
  @ApiProperty() declare email: string;
  @ApiPropertyOptional({ nullable: true, type: String }) declare name: string | null;
  @ApiProperty() declare disabled: boolean;
  @ApiProperty() declare twoFactorEnabled: boolean;
  @ApiProperty() declare passkeyCount: number;
  @ApiProperty() declare createdAt: Date;
  @ApiProperty() declare updatedAt: Date;

  static from(r: UserAdminRecord): UserAdminDto {
    return {
      id: r.id, email: r.email, name: r.name,
      disabled: r.disabled, twoFactorEnabled: r.twoFactorEnabled, passkeyCount: r.passkeyCount, createdAt: r.createdAt, updatedAt: r.updatedAt,
    };
  }
}
