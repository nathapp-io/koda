import { parseTicketRef } from '../common/utils/ticket-ref.util';
import { maskSecrets } from '../fleet/assistant/assistant-tool-safety';
import type { ApprovalRequestRecord } from './domain/approval.domain';

/**
 * SPEC approval-previews US-001: which opening-time ticket values a pending request may keep.
 *
 * The rules live here, apart from the repository that writes the row, because they are pure decisions
 * about the frozen input: whether this request is an edit the preview can compare (an assistant
 * `ticket.update`, a REST `ticket.update`, or a REST status patch), which submitted keys the snapshot
 * keeps, and what the sparse `before` object looks like once the ticket is read.
 *
 * The shape is the discriminator, not the permission key alone. A catalog key is not a tool: both the
 * assistant tool and the REST PATCH write `ticket.update`, and the two submit different inputs (a
 * `projectId`/`threadId`/`jobId`/`args` wrapper against `slug`/`ref`/`patch`). A key with neither
 * wrapper, both wrappers, or a submitted value that is not what the field takes is not a capture: the
 * request opens normally and carries no snapshot.
 */

/** The ticket columns a capture can keep. The enum-valued ones are copied as they are; the text ones are masked. */
export type SnapshotField = 'title' | 'description' | 'priority' | 'status' | 'type';

/** The ticket row a snapshot is read from. `description` is the only nullable column here. */
export interface SnapshotTicket {
  id: string;
  title: string;
  description: string | null;
  priority: string;
  status: string;
  type: string;
}

/** A request the gate may capture: the reference it named, and the fields it submitted. */
export interface TicketSnapshotPlan {
  /** The ticket reference the frozen input carries: a `KEY-42` ref, or (REST only) a ticket id. */
  ref: string;
  /** Whether a reference that is no `KEY-42` ref is a ticket id read in the request's project. */
  scopedId: boolean;
  /** The project slug a REST wrapper named; null for the assistant wrapper, which names a project id. */
  slug: string | null;
  /** The submitted fields whose opening values the snapshot keeps, in a fixed order. */
  fields: readonly SnapshotField[];
}

/** The assistant `koda_update_ticket` input: it changes these four and never the ticket's type. */
const ASSISTANT_FIELDS: readonly SnapshotField[] = ['title', 'description', 'priority', 'status'];
/** A REST `PATCH /tickets/:ref` body (`UpdateTicketDto`), which can also set the type. */
const REST_FIELDS: readonly SnapshotField[] = ['title', 'description', 'priority', 'type', 'status'];
/** The fields that carry free text, and are therefore masked before they are stored. */
const TEXT_FIELDS: ReadonlySet<SnapshotField> = new Set<SnapshotField>(['title', 'description']);
const TICKET_UPDATE_KEY = 'ticket.update';
/** A state-machine edge key; `ticket.transition.close` is one too, and its `body` is not a patch. */
const TRANSITION_KEY_PREFIX = 'ticket.transition.';
/** The assistant's own reference shape (`TICKET_REF` in `fleet/assistant/tools/ticket-tools.ts`). */
const KEY_NUMBER_SHAPE = /^([A-Z][A-Z0-9]*)-([1-9][0-9]*)$/;

/**
 * The edit this request opened, or null when it is not one the preview captures.
 *
 * `redeem` requests are excluded: their stored input is redacted, and they never run on approval, so the
 * values they would compare are not the ticket's.
 */
export function ticketSnapshotPlan(created: ApprovalRequestRecord): TicketSnapshotPlan | null {
  if (created.redeem === true || created.projectId === null) return null;
  const input = asRecord(created.input);
  if (input === null) return null;

  const assistant = Object.hasOwn(input, 'args');
  const rest = Object.hasOwn(input, 'slug');
  // One wrapper or the other: neither is no entry point this feature knows, and both is a contradictory
  // wrapper that must not be read as either.
  if (assistant === rest) return null;

  return assistant ? assistantPlan(created, input) : restPlan(created, input);
}

/**
 * `KEY-42`, or the ticket id a REST reference may be instead. The `findTicketScoped` shape comes first,
 * and the assistant's own (which allows digits in the project key) after it, so a reference resolves the
 * way the surface that submitted it resolves one.
 *
 * A numeric suffix the column cannot hold answers null: `Ticket.number` is a 32-bit `Int`, so a reference
 * past that range names no ticket — and asking PostgreSQL for it raises `out of range for type integer`,
 * which would fail the opening instead of opening without a snapshot.
 */
export function keyNumberRef(ref: string): { prefix: string; number: number } | null {
  const shared = parseTicketRef(ref);
  if (shared !== null) return inTicketNumberRange(shared.number) ? shared : null;

  const match = KEY_NUMBER_SHAPE.exec(ref);
  if (match === null) return null;
  const number = Number(match[2] as string);
  return inTicketNumberRange(number) ? { prefix: match[1] as string, number } : null;
}

/** The widest value `Ticket.number` holds. A number outside it matches no row, so it is never queried. */
const MAX_TICKET_NUMBER = 2_147_483_647;

function inTicketNumberRange(number: number): boolean {
  return Number.isSafeInteger(number) && number >= 1 && number <= MAX_TICKET_NUMBER;
}

/**
 * The sparse `before` object: one key per submitted field, holding the ticket's value at opening time.
 * A null column stays a JSON null (a cleared description is a submitted change like any other), and text
 * passes through the shared masking policy so the row never holds a credential the frozen input carried.
 */
export function snapshotBefore(
  ticket: SnapshotTicket,
  fields: readonly SnapshotField[],
): Record<string, string | null> {
  const before: Record<string, string | null> = {};
  for (const field of fields) {
    const value = ticket[field];
    before[field] = value === null || !TEXT_FIELDS.has(field) ? value : maskSecrets(value);
  }

  return before;
}

/** `ticket.update` as the assistant tool submits it: a wrapper whose `args` names a `KEY-42` ref. */
function assistantPlan(
  created: ApprovalRequestRecord,
  input: Record<string, unknown>,
): TicketSnapshotPlan | null {
  // The assistant has no variant: the key's primary command is the tool.
  if (created.permissionKey !== TICKET_UPDATE_KEY || created.variant !== undefined) return null;
  // The wrapper names the project it acts in. A different one is not this request's project, whatever
  // its input says.
  if (input['projectId'] !== created.projectId) return null;

  const args = asRecord(input['args']);
  if (args === null) return null;
  const ref = args['ref'];
  // An assistant reference is a `KEY-42` ref, never a ticket id.
  if (typeof ref !== 'string' || keyNumberRef(ref) === null) return null;

  const fields = submittedFields(args, ASSISTANT_FIELDS);
  return fields === null ? null : { ref, scopedId: false, slug: null, fields };
}

/**
 * A REST ticket write: `ticket.update` always, and a state-machine edge key only when its patch moves the
 * status. A transition's own body (`ticket.transition.close`'s reason, a start with no patch at all) is
 * not an update, and neither is a create, an assign or a delete.
 */
function restPlan(
  created: ApprovalRequestRecord,
  input: Record<string, unknown>,
): TicketSnapshotPlan | null {
  const key = created.permissionKey;
  const movesStatus = key.startsWith(TRANSITION_KEY_PREFIX);
  if (key !== TICKET_UPDATE_KEY && !movesStatus) return null;

  const slug = input['slug'];
  const ref = input['ref'];
  const patch = asRecord(input['patch']);
  if (typeof slug !== 'string' || typeof ref !== 'string' || patch === null) return null;
  if (movesStatus && !Object.hasOwn(patch, 'status')) return null;

  const fields = submittedFields(patch, REST_FIELDS);
  return fields === null ? null : { ref, scopedId: true, slug, fields };
}

/**
 * The submitted fields among `allowed`, in their fixed order; null when the body submits none of them (an
 * edit that changes nothing this snapshot can compare) or submits one that is not what the field takes.
 */
function submittedFields(
  values: Record<string, unknown>,
  allowed: readonly SnapshotField[],
): SnapshotField[] | null {
  const fields: SnapshotField[] = [];
  for (const field of allowed) {
    if (!Object.hasOwn(values, field)) continue;
    if (!isSubmittedValue(field, values[field])) return null;
    fields.push(field);
  }

  return fields.length === 0 ? null : fields;
}

/** A ticket column takes text, or — for the nullable description only — a JSON null that clears it. */
function isSubmittedValue(field: SnapshotField, value: unknown): boolean {
  if (value === null) return field === 'description';
  return typeof value === 'string';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}
