/**
 * US-003 of the approval-previews feature: the pure decoder behind the structured approval preview.
 *
 * A frozen approval input is one of a handful of shapes, and `ApprovalRequestDetail` carries no tool
 * discriminator (`approval-requests.ts`), so nothing on the wire says which one it is. This module
 * classifies the payload by **permission key plus exact structure** and returns a discriminated
 * representation the Inbox and the thread review render: ordered creation rows with priority counts,
 * the edits a request submitted, a closure, link rows, or a labelled tree for anything it cannot
 * classify with confidence.
 *
 * Two rules decide everything here:
 *
 * - **A shape it does not recognize is never guessed.** An empty or oversized batch, an item missing
 *   its type or title, a value outside the operation's own enum, or a payload that carries both the
 *   assistant wrapper and a REST identity marker answers `generic` — the labelled tree, which can
 *   show anything.
 * - **The frozen input is the source of truth.** Nothing is normalised away: a missing key stays
 *   missing, an explicit empty string stays `''`, an explicit REST `null` stays `null`, and the
 *   untouched `input` travels with every result so a caller can disclose the raw JSON beside it.
 *
 * Display text (the tree) is inert by construction: it is a plain string the caller interpolates, so
 * no markup in a value is ever interpreted, and every string this module shows as text goes through
 * `revealInvisible` first — the scalar leaves, and the one place a subtree past depth six is flattened
 * into a single string (`reveal-invisible.ts`). Structured fields (a title, a description, a reason)
 * are kept exactly as frozen, so the caller decides how to render and reveal them.
 */
import type { ApprovalRequestDetail } from '~/lib/approval-requests'
import { revealInvisible } from '~/lib/reveal-invisible'

/** The four ticket types of `apps/api` `common/enums.ts`; anything else is not a ticket draft. */
export const PREVIEW_TICKET_TYPES = ['BUG', 'ENHANCEMENT', 'TASK', 'QUESTION'] as const
export type PreviewTicketType = (typeof PREVIEW_TICKET_TYPES)[number]

/** The four priorities, highest first: the order the counts are listed in. */
export const PREVIEW_PRIORITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const
export type PreviewPriority = (typeof PREVIEW_PRIORITIES)[number]

/** The statuses of `apps/api` `common/enums.ts`. */
export const PREVIEW_TICKET_STATUSES = ['CREATED', 'VERIFIED', 'IN_PROGRESS', 'VERIFY_FIX', 'CLOSED', 'REJECTED'] as const
export type PreviewTicketStatus = (typeof PREVIEW_TICKET_STATUSES)[number]

/** The link kinds the assistant's `koda_link_tickets` accepts (`link-tickets-tool.ts`). */
export const PREVIEW_LINK_TYPES = ['url', 'pr', 'commit', 'branch'] as const
export type PreviewLinkType = (typeof PREVIEW_LINK_TYPES)[number]

/** The priority an omitted one stands for: `CreateTicketDto`'s own default. */
export const DEFAULT_PRIORITY: PreviewPriority = 'MEDIUM'

/** The most tickets or links one request may carry (2b1-D5). */
export const MAX_BATCH_ITEMS = 20

/** How deep the generic tree expands before it shows the rest of the subtree as text. */
export const PREVIEW_MAX_DEPTH = 6

/**
 * The edit fields of `UpdateTicketDto`, in the order a comparison lists them. A field absent from this
 * list differs from a field present with `''` or `null`: the first was never submitted.
 */
export const PREVIEW_EDIT_FIELDS = ['title', 'description', 'priority', 'type', 'status'] as const
export type PreviewEditFieldKey = (typeof PREVIEW_EDIT_FIELDS)[number]

// ─────────────────────────────────────────────────────────────────────────────
// The generic tree
// ─────────────────────────────────────────────────────────────────────────────

/** An object or array: `count` is its entry count, so an empty container is visibly empty. */
export interface PreviewContainerNode {
  kind: 'object' | 'array'
  label: string
  count: number
  children: PreviewNode[]
}

/** A JSON scalar, with the text a caller displays for it (`''`, `'0'`, `'false'`, `'null'`). */
export interface PreviewValueNode {
  kind: 'string' | 'number' | 'boolean' | 'null' | 'undefined'
  label: string
  text: string
}

/** The remainder of a subtree, flattened into inert display text instead of further expansion. */
export interface PreviewTextNode {
  kind: 'text'
  label: string
  text: string
}

export type PreviewNode = PreviewContainerNode | PreviewValueNode | PreviewTextNode

// ─────────────────────────────────────────────────────────────────────────────
// The decoded preview
// ─────────────────────────────────────────────────────────────────────────────

/** Which frozen wrapper the operation came from: the assistant executor, or a REST controller. */
export type PreviewSource = 'assistant' | 'rest'

/** One proposed ticket, as `koda_create_tickets` or `POST /tickets` froze it. */
export interface CreationRow {
  /** 1-based position in the batch, which is the order the rows are created in. */
  index: number
  type: PreviewTicketType
  title: string
  /** The submitted description, or `null` when the item carried none. */
  description: string | null
  /** The priority the operation will use; `MEDIUM` when the item omitted one. */
  priority: PreviewPriority
  /** Whether the item submitted a priority at all, so a count can say "assumed". */
  prioritySubmitted: boolean
  /** Fields of this item the decoder does not know, kept where they appeared. */
  remainder: PreviewNode[]
}

/** One line of the batch's priority breakdown, highest priority first, empty priorities omitted. */
export interface PriorityCount {
  priority: PreviewPriority
  count: number
}

export interface CreationPreview {
  kind: 'creation'
  permissionKey: string
  source: PreviewSource
  /** The frozen input exactly as the server sent it. */
  input: unknown
  rows: CreationRow[]
  counts: PriorityCount[]
  /** Fields of the wrapper the decoder does not know, kept where they appeared. */
  remainder: PreviewNode[]
}

/** One submitted field of an edit: the value is the frozen value, never a normalised one. */
export interface EditField {
  key: PreviewEditFieldKey
  value: string | null
}

export interface EditPreview {
  kind: 'edit'
  permissionKey: string
  source: PreviewSource
  input: unknown
  /** The ticket the edit names, as submitted. */
  ref: string
  /** The submitted fields only, in `PREVIEW_EDIT_FIELDS` order. */
  fields: EditField[]
  remainder: PreviewNode[]
}

export interface ClosurePreview {
  kind: 'closure'
  permissionKey: string
  source: 'rest'
  input: unknown
  ref: string
  /** The submitted reason, verbatim (it is the comment the close writes). */
  reason: string
  remainder: PreviewNode[]
}

export interface LinkRow {
  index: number
  ref: string
  url: string
  /** The submitted link type, or `null` when the input let the service infer it. */
  linkType: string | null
  remainder: PreviewNode[]
}

export interface LinksPreview {
  kind: 'links'
  permissionKey: string
  source: PreviewSource
  input: unknown
  rows: LinkRow[]
  remainder: PreviewNode[]
}

export interface GenericPreview {
  kind: 'generic'
  permissionKey: string
  input: unknown
  /** The whole input as a labelled tree; empty only when there is nothing to show. */
  nodes: PreviewNode[]
}

export type ApprovalPreview = CreationPreview | EditPreview | ClosurePreview | LinksPreview | GenericPreview

// ─────────────────────────────────────────────────────────────────────────────
// The decoder
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Decode one request's frozen input into the preview a reviewer reads. Always answers: a payload this
 * module cannot classify with confidence is a `generic` preview, never an error and never a guess.
 */
export function decodeApprovalPreview(detail: ApprovalRequestDetail): ApprovalPreview {
  const input = detail.input
  const creation = decodeCreation(detail.permissionKey, input)
  if (creation !== null) return creation
  const closure = decodeClosure(detail.permissionKey, input)
  if (closure !== null) return closure
  const links = decodeLinks(detail.permissionKey, input)
  if (links !== null) return links
  const edit = decodeEdit(detail.permissionKey, input)
  if (edit !== null) return edit
  return { kind: 'generic', permissionKey: detail.permissionKey, input, nodes: inputNodes(input) }
}

// ─────────────────────────────────────────────────────────────────────────────
// Wrapper detection
// ─────────────────────────────────────────────────────────────────────────────

/** The keys the assistant executor wraps a gated tool input in (`assistant-tool.executor.ts`). */
const ASSISTANT_KEYS = ['projectId', 'threadId', 'jobId', 'args'] as const

/**
 * The keys only a REST controller freezes. A payload carrying one of them next to `args` is both
 * wrappers at once, and which operation it is cannot be known: it is not classified.
 */
const REST_KEYS = ['slug', 'ticket', 'patch', 'link', 'ref', 'assignee'] as const

/** `apps/api` `ticket-tools.ts` `TICKET_REF`: the assistant names a ticket by its key and number. */
const ASSISTANT_TICKET_REF = /^[A-Z][A-Z0-9]*-[1-9][0-9]*$/

interface OpenedOperation {
  /** The submitted operation fields, without the wrapper around them. */
  op: Record<string, unknown>
  /** Fields of the wrapper the operation does not use, at the wrapper's own location. */
  remainder: [string, unknown][]
}

/**
 * The assistant wrapper's `args`, or `null` when this is not that wrapper. The three identity fields
 * must be present and either a string or null (a thread turn carries both, the MCP path nulls both),
 * and no REST-only key may appear beside them.
 */
function assistantOperation(input: unknown): OpenedOperation | null {
  const record = asRecord(input)
  if (record === null) return null
  const args = asRecord(record['args'])
  if (args === null) return null
  for (const key of ['projectId', 'threadId', 'jobId'] as const) {
    if (!(key in record)) return null
    const value = record[key]
    if (value !== null && typeof value !== 'string') return null
  }
  if (REST_KEYS.some((key) => key in record)) return null
  return { op: args, remainder: unknownEntries(record, ASSISTANT_KEYS) }
}

/** The REST wrapper, or `null` when this is not one (a REST input always names its project slug). */
function restInput(
  input: unknown,
  known: readonly string[],
): { record: Record<string, unknown>; remainder: [string, unknown][] } | null {
  const record = asRecord(input)
  if (record === null || typeof record['slug'] !== 'string') return null
  if ('args' in record) return null
  return { record, remainder: unknownEntries(record, known) }
}

// ─────────────────────────────────────────────────────────────────────────────
// ticket.create
// ─────────────────────────────────────────────────────────────────────────────

function decodeCreation(permissionKey: string, input: unknown): CreationPreview | null {
  if (permissionKey !== 'ticket.create') return null
  const assistant = assistantOperation(input)
  if (assistant !== null) {
    const rows = ticketRows(assistant.op['tickets'])
    if (rows === null) return null
    return {
      kind: 'creation', permissionKey, source: 'assistant', input, rows, counts: countPriorities(rows),
      remainder: treeNodes([...assistant.remainder, ...unknownEntries(assistant.op, ['tickets'])]),
    }
  }
  const rest = restInput(input, ['slug', 'ticket'])
  if (rest === null) return null
  const ticket = asRecord(rest.record['ticket'])
  if (ticket === null) return null
  const row = ticketRow(ticket, 0)
  if (row === null) return null
  const rows = [row]
  return {
    kind: 'creation', permissionKey, source: 'rest', input, rows, counts: countPriorities(rows),
    remainder: treeNodes(rest.remainder),
  }
}

/** One to twenty complete ticket drafts, in input order; anything else is not a batch. */
function ticketRows(value: unknown): CreationRow[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_BATCH_ITEMS) return null
  const rows: CreationRow[] = []
  for (const [i, item] of value.entries()) {
    const row = ticketRow(item, i)
    if (row === null) return null
    rows.push(row)
  }
  return rows
}

/** One draft: a known type, a non-blank title and typed optional fields. */
function ticketRow(item: unknown, index: number): CreationRow | null {
  const record = asRecord(item)
  if (record === null) return null
  const type = record['type']
  if (!isTicketType(type)) return null
  const title = record['title']
  if (typeof title !== 'string' || title.trim() === '') return null
  const description = record['description']
  if (description !== undefined && typeof description !== 'string') return null
  const priority = record['priority']
  if (priority !== undefined && !isPriority(priority)) return null
  return {
    index: index + 1,
    type,
    title,
    description: description ?? null,
    priority: priority ?? DEFAULT_PRIORITY,
    prioritySubmitted: priority !== undefined,
    remainder: treeNodes(unknownEntries(record, ['type', 'title', 'description', 'priority'])),
  }
}

/** The batch's priority breakdown: highest priority first, priorities with no rows left out. */
function countPriorities(rows: readonly CreationRow[]): PriorityCount[] {
  return PREVIEW_PRIORITIES
    .map((priority) => ({ priority, count: rows.filter((row) => row.priority === priority).length }))
    .filter((line) => line.count > 0)
}

// ─────────────────────────────────────────────────────────────────────────────
// ticket.update and ticket.transition.*
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The edits a request submitted. The assistant's one edit tool always holds `ticket.update`, even when
 * it moves the ticket's status; a transition key is frozen by the REST PATCH route, which carries the
 * status inside its patch — and a transition patch without a status has nothing to compare, so it is
 * not classified.
 */
function decodeEdit(permissionKey: string, input: unknown): EditPreview | null {
  const transition = permissionKey.startsWith('ticket.transition.')
  if (permissionKey !== 'ticket.update' && !transition) return null
  const assistant = assistantOperation(input)
  if (assistant !== null) {
    if (transition) return null
    const ref = assistant.op['ref']
    if (typeof ref !== 'string' || !ASSISTANT_TICKET_REF.test(ref)) return null
    const fields = editFields(assistant.op)
    if (fields === null || fields.length === 0) return null
    return {
      kind: 'edit', permissionKey, source: 'assistant', input, ref, fields,
      remainder: treeNodes([
        ...assistant.remainder,
        ...unknownEntries(assistant.op, ['ref', ...PREVIEW_EDIT_FIELDS]),
      ]),
    }
  }
  const rest = restInput(input, ['slug', 'ref', 'patch'])
  if (rest === null) return null
  const ref = rest.record['ref']
  if (typeof ref !== 'string' || ref.trim() === '') return null
  const patch = asRecord(rest.record['patch'])
  if (patch === null) return null
  const fields = editFields(patch)
  if (fields === null || fields.length === 0) return null
  if (transition && !fields.some((field) => field.key === 'status')) return null
  return {
    kind: 'edit', permissionKey, source: 'rest', input, ref, fields,
    remainder: treeNodes([...rest.remainder, ...unknownEntries(patch, PREVIEW_EDIT_FIELDS)]),
  }
}

/**
 * The submitted fields, in `PREVIEW_EDIT_FIELDS` order. A key the operation does not carry is simply
 * not there; a key it carries with a value its own enum does not know makes the whole edit unreadable,
 * so nothing is classified.
 */
function editFields(record: Record<string, unknown>): EditField[] | null {
  const fields: EditField[] = []
  for (const key of PREVIEW_EDIT_FIELDS) {
    const value = record[key]
    if (value === undefined) continue
    const submitted = editValue(key, value)
    if (submitted === undefined) return null
    fields.push({ key, value: submitted })
  }
  return fields
}

/** One field's frozen value, or `undefined` when the value is not one this field can hold. */
function editValue(key: PreviewEditFieldKey, value: unknown): string | null | undefined {
  switch (key) {
    case 'title':
      return typeof value === 'string' ? value : undefined
    case 'description':
      // A REST null is an explicit "clear the description", which differs from a missing key.
      return value === null || typeof value === 'string' ? value : undefined
    case 'priority':
      return isPriority(value) ? value : undefined
    case 'type':
      return isTicketType(value) ? value : undefined
    case 'status':
      return isTicketStatus(value) ? value : undefined
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ticket.transition.close
// ─────────────────────────────────────────────────────────────────────────────

/** A closure: the ticket it closes and the reason it froze, which is the comment the close writes. */
function decodeClosure(permissionKey: string, input: unknown): ClosurePreview | null {
  if (permissionKey !== 'ticket.transition.close') return null
  const rest = restInput(input, ['slug', 'ref', 'body'])
  if (rest === null) return null
  const ref = rest.record['ref']
  if (typeof ref !== 'string' || ref.trim() === '') return null
  const body = rest.record['body']
  if (typeof body !== 'string' || body.trim() === '') return null
  return {
    kind: 'closure', permissionKey, source: 'rest', input, ref, reason: body,
    remainder: treeNodes(rest.remainder),
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ticket.link.add
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The links a request attaches, in input order. The assistant's batch names a ticket per link and
 * validates both the ref and the link type; the REST route names one ticket and takes the link alone,
 * so its type is whatever the caller submitted.
 */
function decodeLinks(permissionKey: string, input: unknown): LinksPreview | null {
  if (permissionKey !== 'ticket.link.add') return null
  const assistant = assistantOperation(input)
  if (assistant !== null) {
    const rows = assistantLinkRows(assistant.op['links'])
    if (rows === null) return null
    return {
      kind: 'links', permissionKey, source: 'assistant', input, rows,
      remainder: treeNodes([...assistant.remainder, ...unknownEntries(assistant.op, ['links'])]),
    }
  }
  const rest = restInput(input, ['slug', 'ref', 'link'])
  if (rest === null) return null
  const ref = rest.record['ref']
  if (typeof ref !== 'string' || ref.trim() === '') return null
  const link = asRecord(rest.record['link'])
  if (link === null) return null
  const linkType = link['linkType']
  if (linkType !== undefined && typeof linkType !== 'string') return null
  const row = linkRow(link, 0, ref, linkType ?? null)
  if (row === null) return null
  return {
    kind: 'links', permissionKey, source: 'rest', input, rows: [row],
    remainder: treeNodes(rest.remainder),
  }
}

/** One to twenty assistant links, each naming its own ticket. */
function assistantLinkRows(value: unknown): LinkRow[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_BATCH_ITEMS) return null
  const rows: LinkRow[] = []
  for (const [i, item] of value.entries()) {
    const record = asRecord(item)
    if (record === null) return null
    const ref = record['ref']
    if (typeof ref !== 'string' || !ASSISTANT_TICKET_REF.test(ref)) return null
    const linkType = record['linkType']
    if (linkType !== undefined && !isLinkType(linkType)) return null
    const row = linkRow(record, i, ref, linkType ?? null)
    if (row === null) return null
    rows.push(row)
  }
  return rows
}

/**
 * One link row. Only the URL is checked here (non-blank), because the frozen input already passed the
 * source's own URL validation and the preview only displays the text.
 */
function linkRow(record: Record<string, unknown>, index: number, ref: string, linkType: string | null): LinkRow | null {
  const url = record['url']
  if (typeof url !== 'string' || url.trim() === '') return null
  return {
    index: index + 1, ref, url, linkType,
    remainder: treeNodes(unknownEntries(record, ['ref', 'url', 'linkType'])),
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared readers
// ─────────────────────────────────────────────────────────────────────────────

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}

/** The entries of a record outside a list of keys the operation already used. */
function unknownEntries(record: Record<string, unknown>, known: readonly string[]): [string, unknown][] {
  return Object.entries(record).filter(([key]) => !known.includes(key))
}

// ─────────────────────────────────────────────────────────────────────────────
// The labelled tree
// ─────────────────────────────────────────────────────────────────────────────

/** Every field of an input as a node; a non-container input is one unnamed field. */
function inputNodes(input: unknown): PreviewNode[] {
  if (Array.isArray(input)) return input.map((item, i) => toNode(item, `[${i}]`, 2))
  const record = asRecord(input)
  if (record === null) return [toNode(input, '', 1)]
  return treeNodes(Object.entries(record), 2)
}

/** The labelled nodes of a set of entries, at the depth their location in the input has. */
function treeNodes(entries: readonly [string, unknown][], depth = 2): PreviewNode[] {
  return entries.map(([label, value]) => toNode(value, label, depth))
}

/**
 * One labelled value at its depth. A container at or past `PREVIEW_MAX_DEPTH` becomes its own text and
 * is not expanded further, so a hostile or absurd payload cannot produce an unbounded tree; a scalar
 * has nothing to expand and is always a leaf.
 */
function toNode(value: unknown, label: string, depth: number): PreviewNode {
  if (Array.isArray(value)) {
    if (depth >= PREVIEW_MAX_DEPTH) return subtreeText(label, value)
    return {
      kind: 'array', label, count: value.length,
      children: value.map((item, i) => toNode(item, `[${i}]`, depth + 1)),
    }
  }
  const record = asRecord(value)
  if (record !== null) {
    if (depth >= PREVIEW_MAX_DEPTH) return subtreeText(label, value)
    const entries = Object.entries(record)
    return { kind: 'object', label, count: entries.length, children: treeNodes(entries, depth + 1) }
  }
  return scalarNode(label, value)
}

/** A JSON scalar and the text a caller displays for it, so `null`, `false` and `0` stay distinct. */
function scalarNode(label: string, value: unknown): PreviewValueNode {
  if (value === null) return { kind: 'null', label, text: 'null' }
  if (typeof value === 'number') return { kind: 'number', label, text: String(value) }
  if (typeof value === 'boolean') return { kind: 'boolean', label, text: String(value) }
  if (typeof value === 'string') return { kind: 'string', label, text: revealInvisible(value).text }
  return { kind: 'undefined', label, text: 'undefined' }
}

/** The rest of a subtree as one inert string: its JSON, with invisible characters made visible. */
function subtreeText(label: string, value: unknown): PreviewTextNode {
  return { kind: 'text', label, text: revealInvisible(JSON.stringify(value) ?? '').text }
}

const isTicketType = (value: unknown): value is PreviewTicketType =>
  typeof value === 'string' && (PREVIEW_TICKET_TYPES as readonly string[]).includes(value)

const isPriority = (value: unknown): value is PreviewPriority =>
  typeof value === 'string' && (PREVIEW_PRIORITIES as readonly string[]).includes(value)

const isTicketStatus = (value: unknown): value is PreviewTicketStatus =>
  typeof value === 'string' && (PREVIEW_TICKET_STATUSES as readonly string[]).includes(value)

const isLinkType = (value: unknown): value is PreviewLinkType =>
  typeof value === 'string' && (PREVIEW_LINK_TYPES as readonly string[]).includes(value)
