import { ApiProperty } from '@nestjs/swagger';

export class RevokeOtherSessionsResponseDto {
  @ApiProperty({ description: 'Number of other live sessions revoked' })
  revoked!: number;
}

export class SessionDto {
  @ApiProperty()
  id!: string;

  @ApiProperty({ nullable: true })
  userAgent!: string | null;

  @ApiProperty({ nullable: true })
  ip!: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ format: 'date-time' })
  lastActiveAt!: string;

  @ApiProperty()
  current!: boolean;
}
