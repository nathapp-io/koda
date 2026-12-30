import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsOptional, ValidateIf, ValidateNested } from 'class-validator';
import { NOTIFICATION_CATEGORIES, NotificationCategory } from '../notification.types';

/**
 * operator-telegram US-005: a supplied optional field is validated, and only an absent one is skipped:
 * `IsOptional` would also let an explicit `null` through, which the service reads as a supplied value
 * and the non-nullable preference column cannot store.
 */
const supplied = (_object: unknown, value: unknown): boolean => value !== undefined;

/** S4b §3.1: one category's optional in-app, email and telegram switches (telegram: operator-telegram US-005). */
export class NotificationPreferenceItemDto {
  @ApiProperty({ enum: NOTIFICATION_CATEGORIES })
  @IsIn(NOTIFICATION_CATEGORIES)
  category: NotificationCategory;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  inApp?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  email?: boolean;

  @ApiPropertyOptional()
  @ValidateIf(supplied)
  @IsBoolean({ message: 'common.validation.isBoolean' })
  telegram?: boolean;
}

/** S4b §3.1: PUT body. Either field may be omitted; only supplied fields are written. */
export class NotificationPreferencesDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  emailEnabled?: boolean;

  @ApiPropertyOptional({ type: [NotificationPreferenceItemDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(NOTIFICATION_CATEGORIES.length)
  @ValidateNested({ each: true })
  @Type(() => NotificationPreferenceItemDto)
  items?: NotificationPreferenceItemDto[];
}

export class NotificationPreferenceViewItemDto {
  @ApiProperty({ enum: NOTIFICATION_CATEGORIES })
  category: NotificationCategory;

  @ApiProperty()
  inApp: boolean;

  @ApiProperty()
  email: boolean;

  @ApiProperty()
  telegram: boolean;
}

export class NotificationPreferencesViewDto {
  @ApiProperty()
  emailAvailable: boolean;

  @ApiProperty()
  emailEnabled: boolean;

  @ApiProperty()
  telegramConnected: boolean;

  @ApiProperty({ type: [NotificationPreferenceViewItemDto] })
  items: NotificationPreferenceViewItemDto[];
}
