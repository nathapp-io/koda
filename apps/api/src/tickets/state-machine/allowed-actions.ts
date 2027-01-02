import { TicketStatus, CommentType } from '../../common/enums';
import { TRANSITION_RULES } from './ticket-transitions';

export const TICKET_ACTIONS = ['verify', 'start', 'fix', 'verify-fix', 'reject', 'stop', 'close'] as const;
export type TicketAction = (typeof TICKET_ACTIONS)[number];

/** The state-machine request each endpoint makes (verify only from CREATED; see file doc). */
const ACTION_TARGETS: Record<Exclude<TicketAction, 'close'>, Array<[TicketStatus, CommentType | undefined]>> = {
  verify: [[TicketStatus.VERIFIED, CommentType.VERIFICATION]],
  start: [[TicketStatus.IN_PROGRESS, undefined]],
  fix: [[TicketStatus.VERIFY_FIX, CommentType.FIX_REPORT]],
  'verify-fix': [[TicketStatus.CLOSED, CommentType.REVIEW], [TicketStatus.IN_PROGRESS, CommentType.REVIEW]],
  reject: [[TicketStatus.REJECTED, CommentType.GENERAL]],
  stop: [[TicketStatus.VERIFIED, undefined]],
};

const CLOSE_SOURCES: readonly TicketStatus[] = [TicketStatus.CREATED, TicketStatus.IN_PROGRESS, TicketStatus.VERIFIED, TicketStatus.VERIFY_FIX];

/**
 * Strict rule match. Not validateTransition: it returns early for a 'NONE'
 * rule without looking at the comment type, which would offer verify-fix
 * (IN_PROGRESS + REVIEW) on CREATED/VERIFIED tickets.
 */
function isValid(from: TicketStatus, to: TicketStatus, comment: CommentType | undefined): boolean {
  const required = TRANSITION_RULES[from]?.[to];
  if (required === undefined) return false;
  return required === 'NONE' ? comment === undefined : comment === required;
}

/**
 * M25: endpoint-level actions the caller may take on a ticket in `status`.
 *
 * Two rules, both required: the action has to be valid from `status` (the state machine below), and
 * the caller has to hold one of its keys (`permitted`, built by `TicketsService` from
 * `TICKET_ACTION_KEYS` and the project's effective keys). `permitted` only ever filters — a set
 * containing `fix` does not offer `fix` on a CREATED ticket.
 */
export function allowedActions(
  status: TicketStatus,
  permitted: ReadonlySet<TicketAction>,
): TicketAction[] {
  const transitions = (Object.keys(ACTION_TARGETS) as Array<Exclude<TicketAction, 'close'>>).filter(
    (action) =>
      permitted.has(action) && ACTION_TARGETS[action].some(([to, comment]) => isValid(status, to, comment)),
  );
  const close = permitted.has('close') && CLOSE_SOURCES.includes(status) ? (['close'] as const) : [];
  return [...transitions, ...close];
}
