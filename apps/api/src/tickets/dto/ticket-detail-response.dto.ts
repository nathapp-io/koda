import { ApiProperty } from '@nestjs/swagger';
import { TicketResponseDto } from './ticket-response.dto';
import { TICKET_ACTIONS, TicketAction } from '../state-machine/allowed-actions';

/** GET :ref: always with allowedActions, which a list answers only with `include=work`. */
export class TicketDetailResponseDto extends TicketResponseDto {
  @ApiProperty({
    description: 'Transition endpoints the caller may use on this ticket now (M25)',
    enum: TICKET_ACTIONS,
    isArray: true,
  })
  declare allowedActions: TicketAction[];
}
