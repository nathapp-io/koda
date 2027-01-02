import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsEnum, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { KodaPageQuery } from '../../common/dto/koda-page.query';
import { Priority, TicketStatus, TicketType } from '../../common/enums';
import { TICKET_ORDERS, type TicketOrder } from '../domain/ticket.domain';

// 'true'/'false' become booleans; anything else is left as-is so @IsBoolean rejects it.
const toBoolean = ({ value }: { value: unknown }) =>
  value === 'true' ? true : value === 'false' ? false : value;

export class ListTicketsQuery extends KodaPageQuery {
  @ApiPropertyOptional({ enum: TicketStatus })
  @IsOptional()
  @IsEnum(TicketStatus)
  status?: TicketStatus;

  @ApiPropertyOptional({ enum: TicketType })
  @IsOptional()
  @IsEnum(TicketType)
  type?: TicketType;

  @ApiPropertyOptional({ enum: Priority })
  @IsOptional()
  @IsEnum(Priority)
  priority?: Priority;

  @ApiPropertyOptional({ description: 'User id of the assignee, or "self" for the caller (user or agent)' })
  @IsOptional()
  @IsString()
  assignedTo?: string;

  @ApiPropertyOptional({ type: Boolean, description: 'Only tickets with no user or agent assignee' })
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  unassigned?: boolean;

  @ApiPropertyOptional({ maxLength: 100, description: 'Case-insensitive substring of the ticket title' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({ enum: TICKET_ORDERS, default: 'number', description: '`number`: oldest first. `open_first`: open tickets, then closed and rejected ones, each newest first' })
  @IsOptional()
  @IsIn(TICKET_ORDERS)
  order?: TicketOrder;

  @ApiPropertyOptional({ enum: ['work'], description: '`work` adds `work` and `allowedActions` to every ticket' })
  @IsOptional()
  @IsIn(['work'])
  include?: 'work';
}
