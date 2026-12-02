import { IsString, IsOptional, IsEnum, MinLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { Priority, TicketStatus, TicketType } from '../../common/enums';

export class UpdateTicketDto {
  @ApiProperty({
    description: 'Ticket title',
    example: 'Updated ticket title',
    minLength: 1,
    required: false,
  })
  @IsOptional()
  @IsString({ message: 'common.validation.isString' })
  @MinLength(1, { message: 'common.validation.required' })
  title?: string;

  @ApiProperty({
    description: 'Ticket description',
    example: 'Updated description',
    required: false,
  })
  @IsOptional()
  @IsString({ message: 'common.validation.isString' })
  description?: string;

  @ApiProperty({
    description: 'Ticket priority',
    enum: Priority,
    example: 'HIGH',
    required: false,
  })
  @IsOptional()
  @IsEnum(Priority, { message: 'common.validation.isEnum' })
  priority?: Priority;

  @ApiProperty({
    description: 'Ticket type',
    enum: TicketType,
    example: 'BUG',
    required: false,
  })
  @IsOptional()
  @IsEnum(TicketType, { message: 'common.validation.isEnum' })
  type?: TicketType;

  @ApiProperty({
    description: 'Ticket status',
    enum: TicketStatus,
    example: 'IN_PROGRESS',
    required: false,
  })
  @IsOptional()
  @IsEnum(TicketStatus, { message: 'common.validation.isEnum' })
  status?: TicketStatus;
}
