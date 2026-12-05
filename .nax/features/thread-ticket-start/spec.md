# SPEC: Start a thread from a ticket

## Summary

A ticket page gets a **Start thread** button next to Dispatch. It opens the project's new-thread form at
`/<project>/threads/new?ticket=<REF>`, and the form loads that ticket and fills in the thread title, the first
message (ticket ref, title, description and a link back to the ticket) and the feature slug. Every field stays
editable, and a missing, invalid or unreadable ticket leaves the form as it is today with a short note. Web only:
no API, schema, protocol or permission change.

## Motivation

Gap G7 / decision D9 in the koda + nax coding-agent gap SSOT (ruled 2026-12-05, approach A): the ticket tracker and
the coding agent do not meet at the start of work. To work on a ticket in a thread today a person opens the
new-thread form, then copies the ticket's ref, title and description into it by hand. Dispatch already has a
one-click path from a ticket (`ticketDispatchQuery`); threads have none. Design:
`docs/superpowers/specs/2026-12-05-thread-steer-and-ticket-start-design.md` section 5.1.

## Design

### Flow

1. The ticket page (`apps/web/pages/[project]/tickets/[ref].vue`) computes `threadHref`: `null` unless the ticket
   has loaded, the caller has the project key `thread.create`, and `isLinkableTicket(ticket.status)` is true
   (not `CLOSED` or `REJECTED`); otherwise `ticketThreadStartLink(slug, ticket.ref)`. It passes it to
   `TicketHeader` as the `threadHref` prop. A fleet repo is not needed (a PROJECT thread is valid), so unlike
   Dispatch the button never waits for the `/fleet/repos` probe.
2. `TicketHeader` renders a `NuxtLink` with `data-testid="ticket-start-thread"`, `:to="threadHref"` and the label
   `t('fleet.tickets.startThread')` ("Start thread"), in the same button row and with the same classes as the
   Dispatch link, hidden while the header is editing or when `threadHref` is null or absent.
3. The new-thread page (`apps/web/pages/[project]/threads/new.vue`) runs the ticket prefill once, the first time
   `canCreate` is true after mount: inside `onMounted` it calls `watch(canCreate, ..., { immediate: true })` and a
   local `ticketPrefillStarted` flag stops a second run. (On a client-side navigation, which is how the Start
   thread link arrives, the project keys are still pending at mount and `canCreate` turns true later; the ticket
   page's Dispatch gate uses the same `watch(..., { immediate: true })` pattern at `[ref].vue` `onMounted`.) The
   prefill does not wait for `options.load()`. It reads `route.query?.ticket`:
   - not a string (absent, or an array from a repeated parameter): nothing happens, no note;
   - a string that `normalizeTicketRef` rejects: no request; the note `fleet.threads.new.ticketInvalid`;
   - a valid ref: one `$api.get(apiPath\`/projects/${slug}/tickets/${ref}\`)` with the normalized ref. On
     success the page fills three fields, each only if it is still the empty string (so a value the person
     typed before the answer arrived is kept):
     - `title` = `ticketThreadTitle(ticket.ref, ticket.title)`;
     - `firstMessage` = `ticketFirstMessage(ticket, ticketUrl, copy)` where `ticketUrl` is
       `` `${window.location.origin}/${slug}/tickets/${ticket.ref}` `` and `copy` is
       `{ link: url => t('fleet.threads.new.ticketLink', { url }), shortened: t('fleet.threads.new.ticketShortened') }`;
     - `feature` = `ticketFeatureSlug(ticket.ref, ticket.title)` (the slug Dispatch proposes; a PROJECT thread
       hides the field and `toCreateThreadBody` already drops it).
     On any failure (404 or any other error) the fields stay as they are and the note
     `fleet.threads.new.ticketUnavailable` shows.
   The note is a `<p data-testid="thread-new-ticket-note" class="text-sm text-muted-foreground">` rendered
   directly under the `PageHeader`, outside the `loadFailed` and form branches, while `canCreate` is true. It
   never disables the submit button and never blocks creating a thread.
4. Create and first-message send are unchanged: the prefilled values go through the existing schema,
   `toCreateThreadBody` and `sendFirstMessage`.

The ticket description lands in a `Textarea` value (never rendered as HTML), so no sanitising is needed.

The design's "threads are enabled" condition for the button is dropped: no such project or instance flag exists in
the web app (checked 2026-12-05); `thread.create` is the gate.

### First message layout

With English copy, for ticket `WEB-3` "Add CSV export", description "Export rows", on `https://koda.test`:

```
WEB-3: Add CSV export

Export rows

Ticket: https://koda.test/web/tickets/WEB-3
```

- Line 1 is `ticketThreadTitle(ref, title)` (so it is at most 200 characters).
- `ticketThreadTitle` first replaces every control character (code point `<= 0x1f` or `0x7f`, which the form's
  title rule rejects) in the ticket title with a space, builds `<ref>: <title>`, cuts it to at most 200 UTF-16
  code units without leaving an unpaired surrogate, then trims trailing whitespace.
- The description block is the description with leading and trailing whitespace trimmed; a null, absent or
  whitespace-only description drops the block and its blank line.
- The last line is `copy.link(ticketUrl)`. Blocks are joined by one blank line (`\n\n`).
- Limit: the whole message is at most `THREAD_MESSAGE_MAX_BYTES` = 32768 UTF-8 bytes (the API's
  `THREAD_LIMITS.messageMaxBytes`, mirrored by the form schema in `apps/web/lib/thread-create.ts`). Byte counts
  are the UTF-8 length of the actual strings, so a Chinese `copy.shortened` costs its real bytes. Rule, in order:
  1. If `header + "\n\n" + description + "\n\n" + link` fits (description present), or `header + "\n\n" + link`
     fits (no description), return it unchanged; no shortened line.
  2. Otherwise the description is cut. `fixed` = `header + "\n\n" + copy.shortened + "\n\n" + link`. If `fixed`
     itself is longer than 32768 bytes (only possible with an enormous `ticketUrl` or copy), return
     `header + "\n\n" + link` and make no further guarantee about its length (the form's own too-long error then
     shows).
  3. Else the description budget is `32768 - bytes(fixed) - 2` (the `\n\n` before the description). Take the
     longest prefix of the trimmed description, whole code points only, whose UTF-8 length is within the budget
     (a zero or negative budget gives an empty prefix), then trim its trailing whitespace.
  4. If that prefix is empty, return `fixed` (no empty description block). Otherwise return
     `header + "\n\n" + prefix + "\n\n" + copy.shortened + "\n\n" + link`.

### Integration

New module `apps/web/lib/ticket-thread-start.ts` (US-001 creates it with the link and title helpers and both
constants; US-002 adds `ticketFirstMessage`):

```ts
/** The new-thread form's title limit in UTF-16 code units (buildThreadCreateSchema: z.string().max(200)). */
export const THREAD_TITLE_MAX_CHARS = 200
/** The API's message limit, THREAD_LIMITS.messageMaxBytes, in UTF-8 bytes. */
export const THREAD_MESSAGE_MAX_BYTES = 32768

export interface TicketThreadStartLink { path: string; query: { ticket: string } }
export interface TicketMessageCopy { link: (url: string) => string; shortened: string }
export interface TicketForThread { ref: string; title: string; description?: string | null }

/** `('web', 'WEB-3')` -> `{ path: '/web/threads/new', query: { ticket: 'WEB-3' } }`. */
export function ticketThreadStartLink(slug: string, ref: string): TicketThreadStartLink
/** `<ref>: <title>` with control characters as spaces, cut to at most 200 UTF-16 code units (no unpaired surrogate), trailing whitespace trimmed. */
export function ticketThreadTitle(ref: string, title: string): string
/** The first message laid out as in "First message layout". */
export function ticketFirstMessage(ticket: TicketForThread, ticketUrl: string, copy: TicketMessageCopy): string
```

Read-only symbols used (verified 2026-12-05 on main `b33f0dd41`):

- `apps/web/lib/fleet-ticket-links.ts`: `normalizeTicketRef(value: string): string | null`,
  `isLinkableTicket(status: string): boolean`, `ticketFeatureSlug(ref: string, title: string): string`.
- `apps/web/lib/thread-create.ts`: `buildThreadCreateSchema(t)` (title max 200, firstMessage at most 32768 UTF-8
  bytes after trim), `toCreateThreadBody`, `firstMessageBody`.
- `apps/web/lib/api-path.ts`: `apiPath` tagged template.
- `apps/web/composables/useApi.ts`: `useApi()`, `extractApiError`, `ApiError`.

Changed code (the baseline only locates the code; implement the target):

- `TicketHeader.vue` props. Baseline: `dispatchHref?: { path: string; query: Record<string, string> } | null`.
  Target: the same plus `threadHref?: { path: string; query: Record<string, string> } | null`.
- `pages/[project]/threads/new.vue`. Baseline: reads only `route.params.project`. Target: also reads
  `route.query.ticket` as in Flow step 3; `route.query` may be absent (treat as no ticket).
- `pages/[project]/tickets/[ref].vue`. Baseline: passes `:dispatch-href="dispatchHref"`. Target: also computes
  `threadHref` and passes `:thread-href="threadHref"`. The existing
  `import { isLinkableTicket, ticketDispatchQuery } from '~/lib/fleet-ticket-links'` line stays as it is; the new
  helper comes in on its own import line.

i18n (both `apps/web/i18n/locales/en.json` and `zh.json`):

| key | en | zh |
|:--|:--|:--|
| `fleet.tickets.startThread` | Start thread | 开始线程 |
| `fleet.threads.new.ticketInvalid` | That ticket link is not valid, so nothing was filled in. | 工单链接无效，未自动填写。 |
| `fleet.threads.new.ticketUnavailable` | The ticket could not be loaded, so nothing was filled in. | 无法加载工单，未自动填写。 |
| `fleet.threads.new.ticketLink` | Ticket: {url} | 工单：{url} |
| `fleet.threads.new.ticketShortened` | (The description was shortened to fit one message. The full ticket is at the link below.) | （描述过长，已截短以放入一条消息。完整工单见下方链接。） |

Both `ticketLink` values must keep the `{url}` placeholder, or the link silently drops out of the message.

Patterns to follow: the Dispatch link (`dispatchHref` in the ticket page, `ticket-fleet-dispatch` in
`TicketHeader.vue`); tests in `apps/web/tests/components/ticket-header-dispatch.spec.ts`,
`apps/web/tests/pages/project-permission-gates.spec.ts` (mounts the ticket page with real `TicketHeader`) and
`apps/web/tests/pages/threads-new-page.spec.ts` (mounts the new-thread page with real vee-validate).

### Failure Handling

| case | behaviour |
|:--|:--|
| `ticket` query absent or not a string | No request, no note, form as today. |
| `ticket` query not a ticket ref | No request; note `ticketInvalid`; fields untouched; create still works. |
| Ticket GET fails (404, 403, 5xx, network) | Note `ticketUnavailable`; fields untouched; create still works. |
| Person typed in a field before the ticket answered | That field keeps the typed value; empty fields are filled. |
| Project keys still pending at mount (client-side navigation) | Prefill runs once when `thread.create` arrives. |
| Ticket title has control characters | Each becomes a space in the thread title. |
| Ticket title makes the thread title longer than 200 | Title cut to 200 code units, trailing whitespace trimmed. |
| Message longer than 32768 UTF-8 bytes | Description cut (steps 2-4), shortened line added, link kept. |
| Description budget leaves nothing | Message is header, shortened line and link only. |
| Header, shortened line and link alone exceed 32768 bytes | Message is header and link only. |

## Out of Scope

- No stored link between a ticket and a thread, no list of threads on the ticket page, and no ticket status change when a thread starts (ruling R3-15: ticket links stay hints).
- No API, database schema, OpenAPI, fleet protocol or permission-key change; the ticket is read through the existing `GET /projects/:slug/tickets/:ref` route.
- The workspace new-thread page `apps/web/pages/threads/new.vue` does not read a `ticket` query parameter.
- The ticket does not choose the thread's scope, repository, base ref, agent, model or mode; repository selection keeps its current behaviour.
- The new-thread page does not check the ticket's status: a hand-typed link to a CLOSED or REJECTED ticket still prefills the form.
- The first message carries only the ticket ref, title, description and link: no labels, comments, assignee, priority, type or ticket links, and no images from the description.
- US-004 only: a `ticket` query parameter repeated in the URL (an array) is treated as absent, with no note, and no acceptance criterion pins that case (it fails safe: the form opens empty).
- US-003 only: a value typed into `firstMessage` before the ticket answers is kept by the same empty-field rule as `title` and `feature`; no separate acceptance criterion pins it.

## Stories

All stories run in the `apps/web` workspace package.

### US-001: Link and title helpers

No dependencies. Workdir: `apps/web`.

Create `apps/web/lib/ticket-thread-start.ts` with `THREAD_TITLE_MAX_CHARS`, `THREAD_MESSAGE_MAX_BYTES`,
`TicketThreadStartLink`, `TicketMessageCopy`, `TicketForThread`, `ticketThreadStartLink` and `ticketThreadTitle`
as in Design "Integration" and "First message layout". Pure functions, no Vue or API imports.

### US-002: First message helper

Depends on US-001. Workdir: `apps/web`.

Add `ticketFirstMessage` to `apps/web/lib/ticket-thread-start.ts`, laid out and cut exactly as in Design "First
message layout" (rule steps 1-4). Its first line is `ticketThreadTitle(ref, title)`.

### US-003: New-thread form prefills from `?ticket=`

Depends on US-002. Workdir: `apps/web`.

`pages/[project]/threads/new.vue` runs the ticket prefill for a valid ref as in Design "Flow" step 3 (the
`canCreate` watch, the GET, the three fields, the empty-field rule), plus the `fleet.threads.new.ticketLink` and
`fleet.threads.new.ticketShortened` keys in `en.json` and `zh.json` with the values in the Design i18n table. The
notes for an invalid ref and a failed GET are US-004.

Test harness: the existing `tests/pages/threads-new-page.spec.ts` harness is file-private and cannot read field
values (its `Input` stub never renders `modelValue`), so the new spec file builds its own mount on the same
pattern: an `Input` stub that renders its `modelValue` as the `value` attribute, `useRoute` returning
`{ params: { project: 'web' }, query }`, an overridable `$api.get` (with a deferred answer for the typing ACs),
`globalThis.window = { location: { origin: 'https://koda.test' } }`, `projectPermissionsStub` whose `pending` ref
the pending-keys AC flips to `false`, and a submit helper that chooses only the repo (it must not type the title
or feature, which would overwrite the prefill).

### US-004: Prefill notes and fallbacks

Depends on US-003. Workdir: `apps/web`.

`pages/[project]/threads/new.vue` shows the `thread-new-ticket-note` for an invalid ref and for a failed ticket
GET, as in Design "Flow" step 3, rendered under the `PageHeader` outside the `loadFailed` and form branches; a
missing ticket query shows nothing; none of them blocks creating a thread. Adds the
`fleet.threads.new.ticketInvalid` and `fleet.threads.new.ticketUnavailable` keys to `en.json` and `zh.json`. Tests
reuse the mount harness US-003 builds (copy it into the new spec file if it is not exported).

### US-005: Start thread button on the ticket page

Depends on US-001. Workdir: `apps/web`.

`TicketHeader.vue` gets the `threadHref` prop and the `ticket-start-thread` link; the ticket page computes
`threadHref` as in Design "Flow" steps 1 and 2; `fleet.tickets.startThread` is added to `en.json` and `zh.json`.
The page tests mount the ticket page the way `tests/pages/project-permission-gates.spec.ts` does (real
`TicketHeader`, `projectPermissionsStub` keys) and read the link node's `to` prop.

### Context Files

**US-001**

- `apps/web/lib/fleet-ticket-links.ts` — sibling helper module; style and the `ticketFeatureSlug` pattern.
- `apps/web/lib/thread-create.ts` — the title limit (200) and its control-character rule.
- `apps/web/tests/lib/fleet-ticket-links.spec.ts` — test style for a pure web lib.

**US-002**

- `apps/web/lib/ticket-thread-start.ts` — created by US-001, extended here.
- `apps/web/lib/thread-create.ts` — the first-message limit (32768 UTF-8 bytes after trim).

**US-003**

- `apps/web/pages/[project]/threads/new.vue` — the page that gains the prefill.
- `apps/web/lib/ticket-thread-start.ts` — created by US-001 and US-002, used here.
- `apps/web/lib/fleet-ticket-links.ts` — `normalizeTicketRef`, `ticketFeatureSlug`.
- `apps/web/tests/pages/threads-new-page.spec.ts` — mount harness pattern (real vee-validate, `$api` recorder).
- `apps/web/tests/helpers/permission-nav.ts` — `projectPermissionsStub` with its `pending` ref.

**US-004**

- `apps/web/pages/[project]/threads/new.vue` — the prefill US-003 added; the notes go next to it.
- `apps/web/tests/pages/threads-new-ticket-prefill.spec.ts` — created by US-003; its mount harness is reused here.
- `apps/web/lib/fleet-ticket-links.ts` — `normalizeTicketRef`.

**US-005**

- `apps/web/pages/[project]/tickets/[ref].vue` — computes `threadHref` next to `dispatchHref`.
- `apps/web/components/TicketHeader.vue` — renders the link next to Dispatch.
- `apps/web/lib/ticket-thread-start.ts` — created by US-001, used here.
- `apps/web/tests/components/ticket-header-dispatch.spec.ts` — header test pattern.
- `apps/web/tests/pages/project-permission-gates.spec.ts` — ticket page mount harness with real `TicketHeader` and permission keys.

### Creates

**US-001**

- `apps/web/lib/ticket-thread-start.ts` — the link and title helpers and the two limits.
- `apps/web/tests/lib/ticket-thread-start.spec.ts` — unit tests for the link and title helpers.

**US-002**

- `apps/web/tests/lib/ticket-first-message.spec.ts` — unit tests for `ticketFirstMessage`.

**US-003**

- `apps/web/tests/pages/threads-new-ticket-prefill.spec.ts` — page tests for the prefill.

**US-004**

- `apps/web/tests/pages/threads-new-ticket-notes.spec.ts` — page tests for the notes and fallbacks.

**US-005**

- `apps/web/tests/pages/ticket-start-thread.spec.ts` — header and ticket page tests for the button.

### Modifies

None. No existing assertion pins a shape this feature changes: `apps/web/tests/pages/ticket-fleet-wiring.spec.ts`
checks substrings of the ticket page that stay (the existing `fleet-ticket-links` import line is kept, and the
`<TicketHeader ... />` then `<TicketFleetRuns` order is unchanged), and `apps/web/tests/pages/threads-new-page.spec.ts`
stubs `useRoute` without `query`, which the target treats as no ticket. US-002 extends a file US-001 creates in
this same feature, which is not an existing file.

### Seams

- US-002 calls `ticketThreadTitle` (US-001) for its first line (US-002 AC8).
- US-003 consumes `ticketThreadTitle` and `ticketFirstMessage` through the new-thread page's mount with
  `?ticket=` (US-003 AC2, AC3).
- US-005 consumes `ticketThreadStartLink` (US-001) through the ticket page's mount (US-005 AC4).

## Acceptance Criteria

### US-001

1. [unit] `ticketThreadStartLink('web', 'WEB-3')` returns `{ path: '/web/threads/new', query: { ticket: 'WEB-3' } }`.
2. [unit] `ticketThreadTitle('WEB-3', 'Add CSV export')` returns `'WEB-3: Add CSV export'`.
3. [unit] `ticketThreadTitle('WEB-3', title)` with a 300-character title of `a` characters returns a string of length 200 that starts with `'WEB-3: '`.
4. [unit] `ticketThreadTitle('WEB-3', title)` where `title` is 150 copies of the emoji `😀` returns a string of length at most 200 that has no unpaired surrogate code unit.
5. [unit] `ticketThreadTitle('WEB-3', 'Fix\tlogin\nnow')` returns `'WEB-3: Fix login now'`.
6. [unit] `ticketThreadTitle('WEB-3', title)` where `title` is 192 `a` characters followed by `' bcd'` returns `'WEB-3: '` followed by 192 `a` characters (the cut lands after the space, which is trimmed).
7. [unit] `THREAD_TITLE_MAX_CHARS` equals 200 and `THREAD_MESSAGE_MAX_BYTES` equals 32768.

### US-002

In these ACs `url` is `'https://koda.test/web/tickets/WEB-3'`, the ticket is `{ ref: 'WEB-3', title: 'Add CSV export' }` plus the stated description, and `copy` is `{ link: u => 'Ticket: ' + u, shortened: 'SHORT' }`.

1. [unit] `ticketFirstMessage` with `description: 'Export rows'` returns `'WEB-3: Add CSV export\n\nExport rows\n\nTicket: https://koda.test/web/tickets/WEB-3'`.
2. [unit] `ticketFirstMessage` with `description: null` returns `'WEB-3: Add CSV export\n\nTicket: https://koda.test/web/tickets/WEB-3'`.
3. [unit] `ticketFirstMessage` with `description: '  \n '` returns `'WEB-3: Add CSV export\n\nTicket: https://koda.test/web/tickets/WEB-3'`.
4. [unit] `ticketFirstMessage` with `description: '\n  Export rows  \n'` returns `'WEB-3: Add CSV export\n\nExport rows\n\nTicket: https://koda.test/web/tickets/WEB-3'`.
5. [unit] `ticketFirstMessage` with a description of 40000 `a` characters returns a message whose UTF-8 byte length is exactly 32768.
6. [unit] `ticketFirstMessage` with a description of 40000 `a` characters returns a message that ends with `'\n\nSHORT\n\nTicket: https://koda.test/web/tickets/WEB-3'`.
7. [unit] `ticketFirstMessage` with a description sized so the full message is exactly 32768 UTF-8 bytes returns `'WEB-3: Add CSV export\n\n' + description + '\n\nTicket: https://koda.test/web/tickets/WEB-3'`.
8. [unit] `ticketFirstMessage` for a ticket whose title is 300 `a` characters returns a message whose first line equals `ticketThreadTitle('WEB-3', title)`.
9. [unit] `ticketFirstMessage` with a description of 10000 `😀` emoji returns a message whose UTF-8 byte length is between 32765 and 32768 inclusive.
10. [unit] `ticketFirstMessage` with a description of 10000 `😀` emoji returns a message that has no unpaired surrogate code unit.
11. [unit] `ticketFirstMessage` with a description of 32680 `a` characters followed by 40 spaces and 20 `b` characters (the 32693-byte description budget ends inside the spaces) returns `'WEB-3: Add CSV export\n\n' + 'a'.repeat(32680) + '\n\nSHORT\n\nTicket: https://koda.test/web/tickets/WEB-3'`.
12. [unit] `ticketFirstMessage` with a description of 10 `😀` emoji and a `ticketUrl` sized so `'WEB-3: Add CSV export\n\nSHORT\n\nTicket: ' + ticketUrl` is 32767 UTF-8 bytes returns exactly `'WEB-3: Add CSV export\n\nSHORT\n\nTicket: ' + ticketUrl`.
13. [unit] `ticketFirstMessage` with `description: 'Export rows' + 'a'.repeat(40000)` and a `ticketUrl` of 40000 `x` characters returns `'WEB-3: Add CSV export\n\nTicket: ' + ticketUrl`.

### US-003

In these ACs the page is `pages/[project]/threads/new.vue` mounted for project `web` with the project key `thread.create`, English copy and `window.location.origin` `'https://koda.test'`; "the ticket" is the GET answer `{ ref: 'WEB-3', title: 'Add CSV export', description: 'Export rows', status: 'CREATED' }`.

1. [integration] Mounting with `route.query.ticket` = `'web-3'` makes exactly one `$api.get` call whose path starts with `/projects/web/tickets/`, and its path is `/projects/web/tickets/WEB-3`.
2. [integration] With `route.query.ticket` = `'WEB-3'` and the ticket answered, the `title` field value becomes `'WEB-3: Add CSV export'`.
3. [integration] With `route.query.ticket` = `'WEB-3'` and the ticket answered, the `firstMessage` field value becomes `'WEB-3: Add CSV export\n\nExport rows\n\nTicket: https://koda.test/web/tickets/WEB-3'`.
4. [integration] With `route.query.ticket` = `'WEB-3'` and the ticket answered, the `feature` field value becomes `'web-3-add-csv-export'`.
5. [integration] After that prefill, choosing repo `r1` and submitting posts `/projects/web/threads` with `title` `'WEB-3: Add CSV export'` and `feature` `'web-3-add-csv-export'`.
6. [integration] After that prefill, choosing repo `r1` and submitting posts `/projects/web/threads/<created id>/messages` with `text` equal to the prefilled first message.
7. [integration] When the `title` field is set to `'Mine'` before the ticket GET resolves, the `title` field value is still `'Mine'` after it resolves.
8. [integration] When the `feature` field is set to `'mine'` before the ticket GET resolves, the `feature` field value is still `'mine'` after it resolves.
9. [integration] Mounting with `route.query.ticket` = `'WEB-3'` while the project keys are pending makes no `$api.get` call whose path starts with `/projects/web/tickets/`.
10. [integration] After a mount with `route.query.ticket` = `'WEB-3'` and pending project keys, turning the stub's `pending` to `false` makes exactly one `$api.get` call whose path starts with `/projects/web/tickets/`, and its path is `/projects/web/tickets/WEB-3`.
11. [integration] Mounting without the `thread.create` key and with `route.query.ticket` = `'WEB-3'` makes no `$api.get` call whose path starts with `/projects/web/tickets/`.

### US-004

In these ACs the page is `pages/[project]/threads/new.vue` mounted for project `web` with the project key `thread.create`, English copy and `window.location.origin` `'https://koda.test'`; "the ticket" is the GET answer `{ ref: 'WEB-3', title: 'Add CSV export', description: 'Export rows', status: 'CREATED' }`.

1. [integration] Mounting with no `ticket` query makes no `$api.get` call whose path starts with `/projects/web/tickets/`.
2. [integration] Mounting with no `ticket` query renders no `thread-new-ticket-note`.
3. [integration] Mounting with `route.query.ticket` = `'not a ref'` makes no `$api.get` call whose path starts with `/projects/web/tickets/`.
4. [integration] Mounting with `route.query.ticket` = `'not a ref'` renders `thread-new-ticket-note` with the English text of `fleet.threads.new.ticketInvalid`.
5. [integration] When the ticket GET rejects with an `ApiError` of status 404, the page renders `thread-new-ticket-note` with the English text of `fleet.threads.new.ticketUnavailable`.
6. [integration] When the ticket GET rejects with an `ApiError` of status 404, the `title` field value stays `''`.
7. [integration] When the ticket GET rejects with an `ApiError` of status 500, the page renders `thread-new-ticket-note` with the English text of `fleet.threads.new.ticketUnavailable`.
8. [integration] With `route.query.ticket` = `'not a ref'`, typing feature `f1` and title `T`, choosing repo `r1` and submitting posts `/projects/web/threads` once.
9. [integration] After the ticket GET rejected with a 404 `ApiError`, typing feature `f1` and title `T`, choosing repo `r1` and submitting posts `/projects/web/threads` once.

### US-005

1. [unit] `TicketHeader` mounted with `threadHref` = `{ path: '/web/threads/new', query: { ticket: 'WEB-3' } }` and `editing: false` renders `ticket-start-thread` whose `to` prop equals that object and whose text is `'Start thread'`.
2. [unit] `TicketHeader` mounted without `threadHref`, and again with `threadHref: null`, renders no `ticket-start-thread`.
3. [unit] `TicketHeader` mounted with that `threadHref` and `editing: true` renders no `ticket-start-thread`.
4. [integration] The ticket page `pages/[project]/tickets/[ref].vue` mounted for project `web` with only the project key `thread.create`, ticket `WEB-1` with status `CREATED` and no fleet repo renders `ticket-start-thread` whose `to` prop equals `{ path: '/web/threads/new', query: { ticket: 'WEB-1' } }`.
5. [integration] The ticket page mounted with no project keys for an open ticket renders no `ticket-start-thread`.
6. [integration] The ticket page mounted with `thread.create` for a ticket with status `CLOSED` renders no `ticket-start-thread`.
7. [integration] The ticket page mounted with `thread.create` for a ticket with status `REJECTED` renders no `ticket-start-thread`.
8. [integration] The ticket page mounted with `thread.create` and `fleet.job.dispatch`, a fleet repo and an open ticket renders both `ticket-fleet-dispatch` and `ticket-start-thread`.
