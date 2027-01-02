import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, Matches, MaxLength, MinLength, Validate, ValidateIf } from 'class-validator';
import { KodaPageQuery } from '../../common/dto/koda-page.query';
import { StorableTextConstraint } from '../../common/validation/storable-text.validator';
import type { ReminderRepeat, ReminderState } from '../domain/reminder.domain';

const REPEATS = ['none', 'monthly', 'quarterly'] as const;

export class ReminderProjectDto {
  @ApiProperty() declare id: string;
  @ApiProperty() declare slug: string;
}

export class ReminderDto {
  @ApiProperty() declare id: string;
  @ApiProperty() declare text: string;
  @ApiProperty({ format: 'date' }) declare date: string;
  @ApiProperty({ example: '09:00' }) declare time: string;
  @ApiProperty() declare timezone: string;
  @ApiProperty({ enum: REPEATS }) declare repeat: ReminderRepeat;
  @ApiProperty({ type: ReminderProjectDto, nullable: true }) declare project: ReminderProjectDto | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) declare nextAt: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) declare dueAt: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) declare doneAt: string | null;
}

export class ReminderListQuery extends KodaPageQuery {
  @ApiPropertyOptional({ enum: ['open', 'done'], default: 'open' })
  @IsOptional()
  @IsIn(['open', 'done'], { message: 'reminders.validation.state' })
  state: ReminderState = 'open';
}

export class ReminderPageDto {
  @ApiProperty({ type: [ReminderDto] }) declare records: ReminderDto[];
  @ApiProperty() declare total: number;
  @ApiProperty() declare current: number;
  @ApiProperty() declare size: number;
  @ApiProperty() declare hasNext: boolean;
  @ApiProperty() declare hasPrev: boolean;
}

export class CreateReminderDto {
  @ApiProperty({ minLength: 1, maxLength: 500 })
  @Transform(({ value }: { value: unknown }) => typeof value === 'string' ? value.trim() : value)
  @IsString({ message: 'common.validation.isString' })
  @MinLength(1, { message: 'common.validation.minLength|{"min":1}' })
  @MaxLength(500, { message: 'common.validation.maxLength|{"max":500}' })
  @Validate(StorableTextConstraint, { message: 'common.validation.storableText' })
  text!: string;

  @ApiProperty({ format: 'date' })
  @IsString({ message: 'common.validation.isString' })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'reminders.validation.date' })
  date!: string;

  @ApiPropertyOptional({ default: '09:00' })
  @ValidateIf((_body, value) => value !== undefined)
  @IsString({ message: 'common.validation.isString' })
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'reminders.validation.time' })
  time?: string;

  @ApiProperty()
  @IsString({ message: 'common.validation.isString' })
  @MinLength(1, { message: 'common.validation.minLength|{"min":1}' })
  timezone!: string;

  @ApiPropertyOptional({ enum: REPEATS, default: 'none' })
  @ValidateIf((_body, value) => value !== undefined)
  @IsIn(REPEATS, { message: 'reminders.validation.repeat' })
  repeat?: ReminderRepeat;

  @ApiPropertyOptional({ nullable: true, type: String })
  @IsOptional()
  @IsString({ message: 'common.validation.isString' })
  @MinLength(1, { message: 'common.validation.minLength|{"min":1}' })
  @Validate(StorableTextConstraint, { message: 'common.validation.storableText' })
  projectId?: string | null;
}

/** Null is not an omitted schedule/text field; projectId alone may explicitly be null. */
export class UpdateReminderDto extends PartialType(CreateReminderDto, { skipNullProperties: false }) {}
