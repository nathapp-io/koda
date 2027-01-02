import { Injectable } from '@nestjs/common';
import { OutboxService as NathappOutboxService } from '@nathapp/nestjs-outbox';
import { buildTicketEventOutboxPayload } from '../events/outbox-envelope.util';
import { TicketEventService } from '../events/ticket-event.service';

/** A PR change has no koda principal behind it, whoever saw it (webhook, poll or refresher). */
const VCS_ACTOR = { actorId: 'vcs', actorType: 'agent' as const };

export interface PrStateChange {
  projectId: string;
  ticketId: string;
  prState: string;
}

/**
 * #849: the ticket event of a PR state change or merge transition, so an open board or ticket page
 * updates without a reload. Call inside the transaction of the write it reports.
 */
@Injectable()
export class VcsTicketEventRecorder {
  constructor(
    private readonly ticketEvents: TicketEventService,
    private readonly outbox: NathappOutboxService,
  ) {}

  async prStateChanged({ projectId, ticketId, prState }: PrStateChange): Promise<void> {
    const data = { prState };
    const event = await this.ticketEvents.create({
      ticketId, projectId, action: 'TICKET_UPDATED', ...VCS_ACTOR, source: 'internal', data,
    });
    await this.outbox.record({
      type: 'ticket_event',
      payload: buildTicketEventOutboxPayload({ event, ticketId, projectId, ...VCS_ACTOR, data }),
      metadata: { projectId, eventId: event.id },
    });
  }
}
