# SPEC: One live stream per tab

## Summary

Every koda page holds two or three browser `EventSource` connections: `/api/me/events` (the bell), `/api/projects/:slug/events`
(project pages) and, on a thread page, the thread's own events route. koda-test is served over HTTP/1.1, where a browser
allows 6 connections per host, so two or three open tabs use up every connection and page loads, API calls and searches
wait 30-53 s in the browser queue before they are sent (audit item R3-1 in `docs/ux/redesign/AUDIT-2026-11.md`). This
feature gives each tab one live connection: a new Nuxt route `GET /api/live` opens one API stream per requested channel
and merges them into a single SSE response, and a per-tab client multiplexer hands each existing stream client a virtual
`EventSource` over that one connection. The existing stream clients (`createProjectEventStream`, `createThreadEventStream`,
the project event hub) keep their parsing, dedupe, catch-up and auth-recovery logic unchanged. No API change.

## Motivation

- R3-1 evidence (2026-11-30, koda-test `v0.5.4`, Chrome 158): with three koda tabs open the third tab's document request
  waited 52.8 s before it was sent; with two tabs every API call ran one at a time on the two free sockets; in one tab
  after ordinary navigation, document requests waited 30-51 s and a KB search 48 s. While stuck, Chrome held exactly 6
  established sockets to the host. The same calls by curl take 5-30 ms.
- Today `composables/useUserEvents.ts` and `composables/useProjectEvents.ts` each own a module-level hub
  (`createProjectEventHub`) that opens one `EventSource` per URL, and `composables/useThread.ts` and
  `composables/useWorkspaceThread.ts` each open their own `EventSource` per page. Each Nuxt route
  (`server/api/me/events.get.ts`, `server/api/projects/[slug]/events.get.ts`,
  `server/api/projects/[slug]/threads/[id]/events.get.ts`, `server/api/threads/[id]/events.get.ts`) is a pass-through
  to one API stream, so the browser holds one socket per stream.
- Decision (user, 2026-11-30): merge per tab in the web app and reconnect the single stream when its channel set changes
  (stateless; works with several web replicas). Keep the four per-channel routes for now as a fallback.

## Design

### Approach

One physical connection per tab, carrying named channels:

| channel | browser URL the stream clients use today | API upstream path |
|:--|:--|:--|
| `me` | `/api/me/events` | `/me/events` |
| `project:<slug>` | `/api/projects/<slug>/events` | `/projects/<slug>/events` |
| `thread:<slug>:<id>` | `/api/projects/<slug>/threads/<id>/events` | `/projects/<slug>/threads/<id>/events` |
| `workspace-thread:<id>` | `/api/threads/<id>/events` | `/threads/<id>/events` |

`<slug>` follows the existing slug rule `^[a-z0-9]+(-[a-z0-9]+)*$` and `<id>` the existing thread id rule
`^[A-Za-z0-9_-]{1,64}$`. Both live as module-private constants in `server/utils/live-proxy.ts`; the contract module copies
the two expressions, because `lib/` must not import from `server/`. (Having `live-proxy.ts` import them from the contract
instead would also remove the copy; this feature leaves `live-proxy.ts` untouched so the fallback routes keep working
unchanged, and the later cleanup that removes those routes removes the copy too.)

Wire contract (one pure module, `lib/live-mux-contract.ts`, imported by the server route and the client):

- Request: `GET /api/live?channel=<c1>&channel=<c2>...`, channels sorted ascending and de-duplicated, encoded with
  `URLSearchParams` (so `project:web` is `project%3Aweb`). At most `MAX_MUX_CHANNELS = 6` channels.
- Response: `text/event-stream` with `LIVE_STREAM_HEADERS`. Each upstream frame is forwarded whole, with its
  `event: <type>` line renamed to `event: <channel>/<type>`; `id:` and `data:` lines are unchanged. The API's NestJS 12
  writer puts `event:` first, then `id:`, then `data:` (`@nestjs/core` `router/sse-stream.js`).
- Control frames written by the route, not the API: `event: <channel>/@open` with `data: {}` when that channel's upstream
  answers 200, and `event: <channel>/@closed` with `data: {"status":<n>}` when it is refused or ends.

Example response for `channel=me&channel=project%3Aweb`:

```
event: me/@open
data: {}

event: me/ready
data: {}

event: project:web/@open
data: {}

event: project:web/ticket
id: e1
data: {"id":"e1","type":"ticket","action":"created","projectId":"p1","ticketId":"t1","actorId":"u1","at":"2026-11-30T00:00:00.000Z"}

```

Client multiplexer (`lib/live-mux.ts`, `createLiveMux(deps)`): `createEventSource(url)` maps the URL to a channel with
`muxChannelForUrl` and returns a virtual `EventSourceLike` for it; an unknown URL falls back to `deps.createEventSource(url)`
unchanged. Channel-set changes in one tick (open or close of virtual sources) are coalesced with `deps.setTimer(fn, 0)` into
one reconnect: close the old physical source, open one at `muxUrl(channels)`; no channels means no physical source.
Virtual source state follows the existing stream clients' expectations:

- `<channel>/@open` sets that virtual `readyState` to 1 and calls its `onopen`.
- `<channel>/@closed` sets it to 2 and calls its `onerror` (the stream client then runs its existing backoff, auth refresh
  and reopen, which creates a new virtual source).
- Before a reconnect caused by a channel-set change, each virtual source that stays open (not at `readyState` 2) gets `readyState` 0 and an `onerror` call, so
  its next `@open` is a reconnect: `createProjectEventStream` then fires `onResync` as after any reconnect today, and
  `createThreadEventStream` catches up on the next `ready` frame.
- A physical `onerror` while the physical `readyState` is 0 (browser auto-reconnect) gives every virtual source that is not
  already closed (`readyState` 2) `readyState` 0 and an `onerror` call; with physical `readyState` 2 every virtual source
  becomes 2 and gets `onerror`.
- Several virtual sources may share one channel (a page remount, or the new page's setup running before the old page's
  unmount). The channel stays in the set while at least one of its virtual sources is open; every physical event for the
  channel, `@open` and `@closed` included, reaches each of its open virtual sources. A virtual source that joins a channel
  after that channel's `@open` has arrived would otherwise never see its own `@open` or `ready` (the set is unchanged), so
  such a join also schedules the coalesced reconnect. A join before the channel's `@open` needs no reconnect: the coming
  `@open` reaches every open virtual source. A join and a close in the same tick that leave the set unchanged schedule
  nothing.
- Cost, by design: every channel-set change makes each remaining channel reconnect and catch up once (a project page
  refetches, a thread's live flag drops until its next `ready`). Moving between pages of one project changes no channel.
  `useThread` opens its stream only after the thread load, so opening a thread page reconnects `me` and the project channel
  once. The old physical source is closed and the new one opened at once; the API frees a stream slot only when the
  upstream abort arrives, so with many tabs a reconnect can briefly meet the per-user cap (429) on a channel, which then
  takes its terminal recovery path.

Per tab the multiplexer is a client-only module singleton, `useLiveMux()` in `composables/useLiveMux.ts`, created on the first
call with `setTimeout` and `clearTimeout` (the same pattern as `sharedHub()` in `composables/useUserEvents.ts`). It looks up
the global `EventSource` each time it opens a physical source, and opens none when `typeof EventSource === 'undefined'`.
The four composables import it explicitly, `import { useLiveMux } from '~/composables/useLiveMux'` (not by auto-import), and
pass `(url) => useLiveMux().createEventSource(url)` as their `createEventSource` dependency instead of `new EventSource(url)`.
The explicit import matters for tests: `tests/helpers/mount-sfc.ts` instantiates every imported module afresh, so a probe
that mounts several composables passes an alias for `~/composables/useLiveMux` holding one module instance to give them one
shared multiplexer, and a fresh module instance per test keeps tests isolated.

Novel shape: nothing in `server/` imports from `lib/` today. The route imports the contract by relative path
(`../../lib/live-mux-contract`); Nitro bundles relative imports, and the module stays free of Nitro and browser globals.

### Integration

Read-only (verified, unchanged):

- `server/utils/live-proxy.ts`: `openLiveUpstreamUrl(url: string, req: LiveUpstreamRequest): Promise<LiveProxyResult>`
  where `LiveUpstreamRequest = { cookie: string | undefined; onClientClose: (cb: () => void) => void; fetchImpl?: typeof fetch }`
  and `LiveProxyResult = { kind: 'stream'; body: ReadableStream<Uint8Array> } | { kind: 'error'; status: number; body: string }`;
  it sends `accept: text/event-stream` and the cookie, maps a thrown fetch to `{ kind: 'error', status: 502 }`, and aborts
  the upstream when `onClientClose` fires. `LIVE_STREAM_HEADERS` is exported from the same file.
- `server/utils/proxy-target.ts`: `resolveProxyTarget(path, { apiInternalUrl })` returns `<apiInternalUrl>/api<path>`
  (it adds `/api` unless the base already ends with it).
- `lib/project-event-stream.ts`: `EventSourceLike` (`readyState`, `onopen`, `onerror`, `addEventListener(type, listener)`,
  `close()`), `EVENT_SOURCE_CLOSED = 2`, `createProjectEventStream(url, handlers, deps)`; its `onerror` sets `hadError` and
  only recovers when `readyState` is 2; its `onopen` fires `onResync` when `hadError` was set.
- `lib/thread-event-stream.ts`: `createThreadEventStream(url, handlers, deps)`; `onopen` resets the catch-up flag, the first
  `ready` frame per connection calls `onLiveChange(true)` and `onResync`.
- `lib/project-event-hub.ts`: `createProjectEventHub(deps).subscribe(url, handlers)` opens one stream per URL through
  `deps.createEventSource`.
- API stream cap: `apps/api/src/config/live.config.ts` `MAX_LIVE_STREAMS_PER_USER = 10`, counted per API stream; each mux
  channel is one API stream, so the count per tab is unchanged.
- Route test harness: `tests/server/auth-me-route.spec.ts` stubs Nitro globals (`defineEventHandler`, …) on `globalThis`
  and imports the route file; `tests/server/live-proxy.spec.ts` drives `openLiveUpstreamUrl` with `fetchImpl`.

Changed. The baseline exists only to locate the code; implement the target.

- `composables/useUserEvents.ts` `sharedHub()`
  - Baseline: `createEventSource: url => new EventSource(url) as unknown as EventSourceLike`.
  - Target: `createEventSource: url => useLiveMux().createEventSource(url)`. `USER_EVENTS_URL` stays `'/api/me/events'`.
- `composables/useProjectEvents.ts` `sharedHub()`
  - Baseline: `createEventSource: url => new EventSource(url) as unknown as EventSourceLike`.
  - Target: `createEventSource: url => useLiveMux().createEventSource(url)`. The subscribe URL stays `apiPath\`/api/projects/${slug}/events\``.
- `composables/useThread.ts` `createThreadEventStream(…, { createEventSource })`
  - Baseline: `createEventSource: (url) => new EventSource(url) as unknown as EventSourceLike`.
  - Target: `createEventSource: (url) => useLiveMux().createEventSource(url)`.
- `composables/useWorkspaceThread.ts` `createThreadEventStream(…, { createEventSource })`
  - Baseline: `createEventSource: (url) => new EventSource(url) as unknown as EventSourceLike`.
  - Target: `createEventSource: (url) => useLiveMux().createEventSource(url)`.

New symbols:

```ts
// lib/live-mux-contract.ts (US-001: muxChannelForUrl, upstreamPathForChannel; US-002: the rest)
export const LIVE_MUX_PATH = '/api/live'
export const MAX_MUX_CHANNELS = 6
export const MUX_OPEN = '@open'
export const MUX_CLOSED = '@closed'
export function muxChannelForUrl(url: string): string | null
export function upstreamPathForChannel(channel: string): string | null
export function muxUrl(channels: readonly string[]): string
export function muxEventName(channel: string, type: string): string
export type MuxChannelsResult = { kind: 'ok'; channels: string[] } | { kind: 'error'; status: 400; body: string }
export function parseMuxChannels(query: string | string[] | undefined): MuxChannelsResult

// server/utils/live-mux.ts (US-003)
export interface LiveMuxRequest {
  channels: readonly string[]
  cookie: string | undefined
  apiInternalUrl: string
  onClientClose: (cb: () => void) => void
  fetchImpl?: typeof fetch
}
export function openLiveMux(req: LiveMuxRequest): ReadableStream<Uint8Array>

// lib/live-mux.ts (US-005 to US-008)
export interface LiveMuxDeps {
  createEventSource: (url: string) => EventSourceLike
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
}
export interface LiveMux { createEventSource: (url: string) => EventSourceLike }
export function createLiveMux(deps: LiveMuxDeps): LiveMux

// composables/useLiveMux.ts (US-009)
export function useLiveMux(): LiveMux
```

Route `server/api/live.get.ts` (US-004), same shape as `server/api/me/events.get.ts`:

```ts
export default defineEventHandler(async (event) => {
  const parsed = parseMuxChannels(getQuery(event).channel as string | string[] | undefined)
  if (parsed.kind === 'error') {
    setResponseStatus(event, parsed.status)
    setResponseHeader(event, 'content-type', 'text/plain; charset=utf-8')
    return parsed.body
  }
  const config = useRuntimeConfig(event)
  setResponseHeaders(event, { ...LIVE_STREAM_HEADERS })
  return sendStream(event, openLiveMux({
    channels: parsed.channels,
    cookie: getRequestHeader(event, 'cookie'),
    apiInternalUrl: String(config.apiInternalUrl ?? ''),
    onClientClose: cb => event.node.res.on('close', cb),
  })).catch(() => undefined)
})
```

### Failure Handling

| case | behaviour |
|:--|:--|
| no `channel` parameter, or an empty list | `parseMuxChannels` returns 400 `no live channel`; the route answers 400 and fetches nothing |
| an empty channel value (`?channel=` gives `''`) | 400 `invalid live channel`; nothing fetched |
| a channel fails the grammar | 400 `invalid live channel`; nothing fetched |
| more than `MAX_MUX_CHANNELS` distinct channels | 400 `too many live channels`; nothing fetched |
| one upstream answers non-200 | `<channel>/@closed` with that status; the other channels keep streaming |
| one upstream fetch throws | `<channel>/@closed` with status 502 |
| one upstream body ends or errors | `<channel>/@closed` with status 502; the stream client takes its terminal path (backoff, auth refresh, reopen), not the transient browser reconnect the per-channel routes gave |
| every channel closed | the merged stream ends |
| the browser disconnects | every upstream fetch is aborted |
| client: `<channel>/@closed` | that virtual source becomes `readyState` 2 and gets `onerror`; its stream client runs its existing terminal recovery |
| client: physical transient error (`readyState` 0) | every virtual source not already closed gets `readyState` 0 and `onerror`; a closed one stays closed |
| client: physical terminal error (`readyState` 2) | every virtual source gets `readyState` 2 and `onerror`; no new physical source until a virtual source is created |
| client: URL with no channel mapping | `createEventSource` returns `deps.createEventSource(url)` unchanged |

## Out of Scope

- Deleting the four per-channel Nuxt routes (`server/api/me/events.get.ts`, `server/api/projects/[slug]/events.get.ts`, `server/api/projects/[slug]/threads/[id]/events.get.ts`, `server/api/threads/[id]/events.get.ts`) and their tests: they stay as a fallback and rollback path; a later cleanup removes them.
- Any API change: each mux channel still opens one API stream and counts against `MAX_LIVE_STREAMS_PER_USER` (10); the cap and how it is counted are unchanged.
- HTTP/2 or TLS at the nginx proxy.
- Adding or removing a channel without reconnecting (an in-place subscribe on an open connection): rejected because it needs connection state in one web instance (sticky sessions).
- Sharing one connection across tabs (BroadcastChannel, SharedWorker): each tab keeps its own single connection.
- Session refresh when several channels are refused with 401 at once: each stream client refreshes through `useAuth().refreshSession` exactly as it does today.
- The polling fallbacks (the 60 s visible-tab poll in `useUserEvents`, the thread controller's turn poll, the queued-job 30 s reload) are unchanged.
- Last-Event-ID replay: the route does not forward the browser's `Last-Event-ID` header to the API (the per-channel routes do not either); a reconnect catches up through `onResync` as today.
- Upstream frames with `\r\n` line endings: the API writes `\n` only (NestJS SSE), so the route splits frames on `\n\n`.
- Frames without an `event:` line (NestJS comment-only frames): the API names every event it sends (`ready`, `ping`, `ticket`, …), so the route forwards such a frame unchanged and no client listens for it.
- Turning an upstream that ends into a transient reconnect: it becomes `@closed` 502, and the stream client recovers through its terminal path (backoff, auth refresh, reopen).
- Backpressure from a slow browser to the API: `openLiveMux` forwards frames into its `ReadableStream` as they arrive, so the API's stalled-socket check sees the Nuxt server rather than the browser; propagating backpressure per channel is deferred.
- Avoiding the catch-up on a channel-set change: each remaining channel reconnects and refetches once per change (Design § Approach), which is accepted.
- Other Round 3 audit items, including R3-58 (workspace thread page has no transcript loading state).

## Stories

### US-001: Live channel mapping

No dependencies. Workdir: `apps/web`.

Create `lib/live-mux-contract.ts` with `muxChannelForUrl` and `upstreamPathForChannel`: the channel table in Design § Approach,
both directions. Pure functions only: no Nitro, Vue or browser globals, so both the server route and the browser client can
import the module. The slug and thread id rules are not exported from `server/utils/live-proxy.ts` (module-private
`SLUG_PATTERN` and `THREAD_ID_PATTERN`), and `lib/` must not import from `server/`, so copy the two regular expressions into
the contract module: slug `^[a-z0-9]+(-[a-z0-9]+)*$`, thread id `^[A-Za-z0-9_-]{1,64}$`.

### US-002: Live request contract

Depends on US-001. Workdir: `apps/web`.

Add to `lib/live-mux-contract.ts` the request URL builder `muxUrl`, the frame name builder `muxEventName`, the constants
`LIVE_MUX_PATH`, `MAX_MUX_CHANNELS = 6`, `MUX_OPEN` and `MUX_CLOSED`, and `parseMuxChannels` for the route's query, as in
Design § Approach and § Failure Handling. `parseMuxChannels` validates every channel before it counts them, so an invalid
channel is reported as `invalid live channel` even when there are also too many.

### US-003: Merged live stream

Depends on US-002. Workdir: `apps/web`.

Create `server/utils/live-mux.ts` with `openLiveMux`. For each channel it resolves the upstream with
`resolveProxyTarget(upstreamPathForChannel(channel), { apiInternalUrl })` and opens it with `openLiveUpstreamUrl`, then
writes control frames and renamed upstream frames into one `ReadableStream<Uint8Array>`, splitting upstream bytes into
frames on blank lines across chunk boundaries. `openLiveUpstreamUrl` calls the `onClientClose` it is given once per
upstream, so `openLiveMux` passes each upstream a registrar of its own and calls `req.onClientClose` exactly once, with one
callback that aborts every upstream. Tests drive it with `fetchImpl`, like `tests/server/live-proxy.spec.ts`.

### US-004: Live route

Depends on US-003. Workdir: `apps/web`.

Create the route `server/api/live.get.ts` as sketched in Design. The route test copies the global-stub harness in
`tests/server/auth-me-route.spec.ts` and also stubs the route's other Nitro globals: `getQuery`, `useRuntimeConfig`,
`getRequestHeader`, `setResponseStatus`, `setResponseHeader`, `setResponseHeaders` and `sendStream`. The route calls
`.catch` on the value `sendStream` returns, so the `sendStream` stub returns a Promise and records the stream it was given.

### US-005: Client multiplexer: virtual sources

Depends on US-002. Workdir: `apps/web`.

Create `lib/live-mux.ts` with `createLiveMux` and its virtual `EventSourceLike` sources, as described in Design § Approach:
one physical source at `muxUrl(channels)`, listeners registered on it under `muxEventName(channel, type)` (also for
listeners added after it opened), the `@open` / `@closed` mapping, and the fallback for URLs with no channel.
Framework-free, like `lib/project-event-stream.ts`; tests use a fake physical `EventSource` and fake timers.

### US-006: Client multiplexer: several sources on one channel

Depends on US-005. Workdir: `apps/web`.

Add to `createLiveMux` the per-channel reference rule from Design § Approach: a channel stays in the set while any of its
virtual sources is open, every physical event for the channel reaches each open virtual source, and a virtual source that
joins a channel the open physical source already carries forces one coalesced reconnect, so the new source gets its own
`@open` and `ready`.

### US-007: Client multiplexer: reconnect on channel-set change

Depends on US-006. Workdir: `apps/web`.

Add to `createLiveMux` the coalesced reconnect: channel-set changes in one tick are collected with `deps.setTimer(fn, 0)`
into one reconnect; remaining channels get `readyState` 0 and `onerror` before the old physical source closes; no channels
means no physical source.

### US-008: Client multiplexer: physical errors and stream-client composition

Depends on US-007. Workdir: `apps/web`.

Map physical errors onto the virtual sources (transient `readyState` 0 and terminal `readyState` 2, Design § Approach), and
prove the multiplexer composes with the unchanged `createProjectEventStream` and `createThreadEventStream`.

### US-009: Route every live stream in the tab through the multiplexer

Depends on US-004, US-008. Workdir: `apps/web`.

Create `composables/useLiveMux.ts` (client-only module singleton) and switch the `createEventSource` dependency of
`useUserEvents`, `useProjectEvents`, `useThread` and `useWorkspaceThread` to it through an explicit import, as in Design §
Approach and § Integration. Create the probe component `tests/fixtures/live-streams-probe.vue`: it calls the composables its
props select (`user`, `projectSlug`, `threadId`, `workspaceThreadId`), and a `showThread` prop toggles a child that calls
`useThread`, so a test can unmount that child with `setProps`. Its tests mount with an alias for `~/composables/useLiveMux`
holding one module instance per test, so every composable shares one multiplexer, and alias
`~/composables/useVisiblePolling` to an object whose `start` and `stop` do nothing, because the Jest environment is `node`
and the real polling reads `window` and `document` (the alias pattern is in `tests/pages/fleet-dashboard-pages.spec.ts`), and provide the `useApi` and `useAuth` globals the
thread composables read (the pattern is in `tests/composables/useThread.spec.ts`).
The thread detail stubs resolve at once, so each thread load finishes before the zero-delay connect timer; use real timers
and wait for that timer (for example a `setTimeout` of 5 ms) before asserting.

### Context Files

**US-001**

- `apps/web/server/utils/live-proxy.ts` — the slug and thread id rules to copy

**US-002**

- `apps/web/lib/live-mux-contract.ts` — created by US-001, extended here

**US-003**

- `apps/web/server/utils/live-proxy.ts`
- `apps/web/server/utils/proxy-target.ts`
- `apps/web/lib/live-mux-contract.ts` — created by US-001 and US-002
- `apps/web/tests/server/live-proxy.spec.ts`

**US-004**

- `apps/web/server/api/me/events.get.ts` — the route shape to mirror
- `apps/web/server/utils/live-mux.ts` — created by US-003
- `apps/web/tests/server/auth-me-route.spec.ts` — the route harness to copy

**US-005**

- `apps/web/lib/project-event-stream.ts`
- `apps/web/lib/live-mux-contract.ts` — created by US-001 and US-002
- `apps/web/tests/lib/project-event-stream-recovery.spec.ts` — the fake EventSource and timer pattern

**US-006**

- `apps/web/lib/live-mux.ts` — created by US-005, extended here

**US-007**

- `apps/web/lib/live-mux.ts` — created by US-005, extended here

**US-008**

- `apps/web/lib/live-mux.ts` — created by US-005, extended here
- `apps/web/lib/project-event-stream.ts`
- `apps/web/lib/thread-event-stream.ts`
- `apps/web/tests/lib/thread-event-stream.spec.ts`

**US-009**

- `apps/web/composables/useUserEvents.ts`
- `apps/web/composables/useProjectEvents.ts`
- `apps/web/composables/useThread.ts`
- `apps/web/composables/useWorkspaceThread.ts`
- `apps/web/tests/pages/fleet-dashboard-pages.spec.ts` — the alias pattern for `useVisiblePolling`

### Creates

**US-001**

- `apps/web/lib/live-mux-contract.ts`
- `apps/web/tests/lib/live-mux-contract.spec.ts`

**US-002**

- `apps/web/tests/lib/live-mux-request.spec.ts`

**US-003**

- `apps/web/server/utils/live-mux.ts`
- `apps/web/tests/server/live-mux.spec.ts`

**US-004**

- `apps/web/server/api/live.get.ts`
- `apps/web/tests/server/live-route.spec.ts`

**US-005**

- `apps/web/lib/live-mux.ts`
- `apps/web/tests/lib/live-mux.spec.ts`

**US-006**

- `apps/web/tests/lib/live-mux-shared-channel.spec.ts`

**US-007**

- `apps/web/tests/lib/live-mux-reconnect.spec.ts`

**US-008**

- `apps/web/tests/lib/live-mux-errors.spec.ts`

**US-009**

- `apps/web/composables/useLiveMux.ts`
- `apps/web/tests/composables/useLiveMux.spec.ts`
- `apps/web/tests/fixtures/live-streams-probe.vue`

### Modifies

**US-009**

- `apps/web/tests/composables/useThread.spec.ts` — its tests assert the one physical EventSource URL is the project thread events route and deliver frames with emit of bare event names such as ready and thread; the physical source is now the multiplexer at /api/live?channel=thread%3Aweb%3Ath1 and frames arrive named thread:web:th1/<type>, so assert that URL and emit the prefixed names; its settle helper only awaits setImmediate turns, which can return before the zero-delay connect timer fires, so make settle also await a real setTimeout of 5 ms; in the tests that run under fake timers (the terminal-failure recovery tests that set the stub readyState to 2 and call onerror), advance the fake timers by 1 ms after each step that opens or closes a stream before counting instances; the behaviour asserted (one physical stream per mounted thread, ready makes the thread live and catches up, a terminal failure recovers with one new stream) is unchanged.
- `apps/web/tests/composables/useThread-lifecycle.spec.ts` — the test a failing mount load still starts the stream asserts the physical EventSource URLs equal the project thread events route; with the multiplexer the one physical source is /api/live?channel=thread%3Aweb%3Ath1, so assert that URL, and make its settle helper also await a real setTimeout of 5 ms so the zero-delay connect timer has fired; the asserted behaviour (a failed load still opens exactly one stream, an unmount during load opens none) is unchanged.
- `apps/web/tests/composables/useWorkspaceThread.spec.ts` — its tests assert the physical EventSource URL is the workspace thread events route and deliver frames with emit of bare names such as ready; the physical source is now /api/live?channel=workspace-thread%3At1 and frames arrive named workspace-thread:t1/<type>, so assert that URL, emit the prefixed names, and make its settle helper also await a real setTimeout of 5 ms before reading the first stub instance; the asserted behaviour (one stream per mounted workspace thread, ready makes it live) is unchanged.
- `apps/web/tests/e2e/notifications.e2e.spec.ts` — it waits for a 200 response whose URL includes /api/me/events before it acts; the browser no longer requests that route, so wait for a 200 response whose URL includes /api/live and channel=me instead; the journey asserted (a notification reaches the bell live) is unchanged.
- `apps/web/tests/e2e/live-board.spec.ts` — its gotoLive helper waits for a 200 response whose URL includes the project events route; the browser now requests /api/live with channel=project%3A<slug>, so wait for a 200 response whose URL includes /api/live and that encoded project channel instead; the journeys asserted (board updates arrive live) are unchanged.

No other existing spec needs a change: `tests/composables/useUserEvents.spec.ts` and `tests/composables/useProjectEvents.spec.ts`
pin the `USER_EVENTS_URL` constant, the subscribe URL and the `typeof EventSource === 'undefined'` guard, all kept;
`tests/pages/workspace-thread-detail-page.spec.ts` installs a global `EventSource` stub but asserts no URL, event name or
instance count; the `tests/lib/*event-stream*.spec.ts` and `tests/lib/project-event-hub.spec.ts` specs drive the stream
clients with their own fake `createEventSource`, which this feature does not change.

### Seams

**US-003**: consumes `upstreamPathForChannel` (US-001) and `muxEventName`, `MUX_OPEN`, `MUX_CLOSED` (US-002). Its ACs call
`openLiveMux` with concrete channels and assert the upstream URLs and frame names.

**US-004**: consumes `parseMuxChannels` (US-002) and `openLiveMux` (US-003). Its ACs call the route handler with a real query
and assert the 400 path and the first frame of the stream handed to `sendStream`.

**US-005**: consumes `muxChannelForUrl` (US-001) and `muxUrl`, `muxEventName` (US-002). Its ACs assert the exact physical URL
and event names, the same literals US-003's ACs assert, so both ends agree on the wire shape.

**US-009**: consumes `createLiveMux` (US-005 to US-008) through `useLiveMux`. Its seam ACs mount the four composables, the
outermost client entry points pages use, with a global `EventSource` stub and assert the physical connection URLs, a
re-trigger after a channel leaves, and frame delivery to the composables' handlers.

## Acceptance Criteria

### US-001

1. [unit] `muxChannelForUrl('/api/me/events')` returns `'me'`.
2. [unit] `muxChannelForUrl('/api/projects/web/events')` returns `'project:web'`.
3. [unit] `muxChannelForUrl('/api/projects/web/threads/th1/events')` returns `'thread:web:th1'`.
4. [unit] `muxChannelForUrl('/api/threads/t1/events')` returns `'workspace-thread:t1'`.
5. [unit] `muxChannelForUrl('/api/projects/Bad_Slug/events')` returns `null` (the slug fails the slug rule).
6. [unit] `muxChannelForUrl('/api/projects/web/fleet/jobs')` returns `null` (no channel shape).
7. [unit] `upstreamPathForChannel('me')` returns `'/me/events'`.
8. [unit] `upstreamPathForChannel('project:web')` returns `'/projects/web/events'`.
9. [unit] `upstreamPathForChannel('thread:web:th1')` returns `'/projects/web/threads/th1/events'`.
10. [unit] `upstreamPathForChannel('workspace-thread:t1')` returns `'/threads/t1/events'`.
11. [unit] `upstreamPathForChannel('project:Bad Slug')` returns `null`.
12. [unit] `upstreamPathForChannel('other:x')` returns `null`.

### US-002

1. [unit] `muxUrl(['project:web', 'me', 'project:web'])` returns exactly `'/api/live?channel=me&channel=project%3Aweb'` (sorted, de-duplicated, encoded).
2. [unit] `muxUrl(['thread:web:th1'])` returns exactly `'/api/live?channel=thread%3Aweb%3Ath1'`.
3. [unit] `muxEventName('thread:web:th1', 'ready')` returns `'thread:web:th1/ready'`.
4. [unit] `muxEventName('me', MUX_OPEN)` returns `'me/@open'`.
5. [unit] `muxEventName('me', MUX_CLOSED)` returns `'me/@closed'`.
6. [unit] `parseMuxChannels(['project:web', 'me', 'me'])` returns `{ kind: 'ok', channels: ['me', 'project:web'] }`.
7. [unit] `parseMuxChannels('me')` returns `{ kind: 'ok', channels: ['me'] }`.
8. [unit] `parseMuxChannels(undefined)` returns `{ kind: 'error', status: 400, body: 'no live channel' }`.
9. [unit] `parseMuxChannels([])` returns `{ kind: 'error', status: 400, body: 'no live channel' }`.
10. [unit] `parseMuxChannels([''])` returns `{ kind: 'error', status: 400, body: 'invalid live channel' }`.
11. [unit] `parseMuxChannels(['me', 'project:Bad Slug'])` returns `{ kind: 'error', status: 400, body: 'invalid live channel' }`.
12. [unit] `parseMuxChannels` with seven distinct valid channels (`me` plus `project:p1` through `project:p6`) returns `{ kind: 'error', status: 400, body: 'too many live channels' }`.
13. [unit] `parseMuxChannels` with six distinct valid channels plus `project:Bad Slug` returns `{ kind: 'error', status: 400, body: 'invalid live channel' }` (validity is checked before the count).
14. [unit] `parseMuxChannels` with six distinct valid channels (`project:p1` through `project:p6`) returns `{ kind: 'ok', channels: [the six, sorted] }`.
15. [unit] `parseMuxChannels('')` (the query `?channel=`) returns `{ kind: 'error', status: 400, body: 'invalid live channel' }`.

### US-003

1. [unit] `openLiveMux` with channels `['me', 'project:web']` and `apiInternalUrl` `'http://api:3100'` calls `fetchImpl` with the URLs `['http://api:3100/api/me/events', 'http://api:3100/api/projects/web/events']` (in any order).
2. [unit] In that call, with request cookie `'koda_token=a'`, the headers of every `fetchImpl` request equal `{ accept: 'text/event-stream', cookie: 'koda_token=a' }`.
3. [unit] When only the `project:web` upstream is requested, it answers 200 and sends one `ticket` frame, the merged stream's first frame is `event: project:web/@open\ndata: {}\n\n`, followed by the renamed `project:web/ticket` frame.
4. [unit] An upstream frame `event: ticket\nid: e1\ndata: {"id":"e1"}\n\n` on channel `project:web` appears in the merged stream as `event: project:web/ticket\nid: e1\ndata: {"id":"e1"}\n\n`.
5. [unit] An upstream frame `event: ticket\ndata: {"id":"e2"}\n\n` delivered in two chunks, split inside its `data:` line, makes the merged stream's `project:web/ticket` frames equal `['event: project:web/ticket\ndata: {"id":"e2"}\n\n']`.
6. [unit] When the `thread:web:th1` upstream answers 403, the merged stream contains `event: thread:web:th1/@closed\ndata: {"status":403}\n\n`.
7. [unit] In that case a frame the `me` upstream sends after the 403 still appears in the merged stream as `event: me/<type>`.
8. [unit] When `fetchImpl` throws for channel `me`, the merged stream contains `event: me/@closed\ndata: {"status":502}\n\n`.
9. [unit] When only `project:web` is requested and its upstream body ends after one `ticket` frame, the merged stream's frames equal the `project:web/@open` frame, the renamed `ticket` frame and `event: project:web/@closed\ndata: {"status":502}\n\n`, in that order.
10. [unit] When every channel's upstream has closed, the merged `ReadableStream` closes (a reader's next read returns `done: true`).
11. [unit] `openLiveMux` with two channels calls `req.onClientClose` exactly once.
12. [unit] Invoking that one registered callback aborts the `AbortSignal` of every upstream `fetchImpl` call.

### US-004

1. [unit] The `server/api/live.get.ts` handler, called with query `channel=me&channel=bad%20channel`, sets response status 400.
2. [unit] In that call the handler returns the body `invalid live channel`.
3. [unit] In that call the handler never calls `fetch`.
4. [unit] The handler, called with query `channel=me` and a global `fetch` stub answering 200, sets response header `content-type` to `text/event-stream`.
5. [unit] In that call the stream the handler passes to `sendStream` yields `event: me/@open\ndata: {}\n\n` as its first frame.

### US-005

1. [unit] Calling `mux.createEventSource('/api/me/events')` and `mux.createEventSource('/api/projects/web/events')` in the same tick, then running the pending zero-delay timer, makes the list of physical source URLs created equal `['/api/live?channel=me&channel=project%3Aweb']`.
2. [unit] A listener added with `addEventListener('ticket', …)` on the `project:web` virtual source receives `{ data }` when the physical source dispatches `project:web/ticket`.
3. [unit] In that setup a `ticket` listener on the `me` virtual source is not called for `project:web/ticket`.
4. [unit] A listener added on a virtual source after its physical source was created receives the next matching physical event.
5. [unit] The physical event `project:web/@open` sets the `project:web` virtual `readyState` to 1.
6. [unit] That event calls the `project:web` virtual source's `onopen` once and does not call the `me` virtual source's `onopen`.
7. [unit] The physical event `project:web/@closed` with data `{"status":403}` sets the `project:web` virtual `readyState` to 2 and calls its `onerror` once.
8. [unit] That event leaves the `me` virtual `readyState` unchanged.
9. [unit] `mux.createEventSource('/api/projects/web/fleet/jobs/j1/logs')` (no channel mapping) returns the object `deps.createEventSource` returns for that same URL.
10. [unit] That fallback call creates no physical source at `/api/live`.

### US-006

1. [unit] Two virtual sources created for `/api/projects/web/events` in one tick both receive a physical `project:web/ticket` event.
2. [unit] Those two virtual sources both get `onopen` on `project:web/@open`.
3. [unit] Closing one of those two virtual sources, then running the pending timer, creates no new physical source.
4. [unit] After that close, the other virtual source still receives the next `project:web/ticket` event.
5. [unit] Creating a second `/api/projects/web/events` virtual source after the physical source dispatched `project:web/@open`, then running the pending timer, closes the old physical source and creates one new physical source with the same URL.
6. [unit] After that reconnect, the next `project:web/@open` sets the new virtual source's `readyState` to 1 and calls its `onopen`.
7. [unit] In that reconnect the first `project:web` virtual source gets `readyState` 0 and one `onerror` call before the new physical source is created.

### US-007

1. [unit] With virtual sources for `me` and `project:web` open on one physical source, closing the `project:web` virtual source and running the pending timer closes the old physical source.
2. [unit] In that case the list of physical source URLs created becomes `['/api/live?channel=me&channel=project%3Aweb', '/api/live?channel=me']`.
3. [unit] In that reconnect the `me` virtual source gets `readyState` 0 and one `onerror` call before the new physical source is created.
4. [unit] After that reconnect, the next `me/@open` on the new physical source calls the `me` virtual source's `onopen`.
5. [unit] With a `me` virtual source open on one physical source, creating a `/api/projects/web/threads/th1/events` virtual source and running the pending timer closes the old physical source.
6. [unit] In that case the newest physical source created has URL `'/api/live?channel=me&channel=thread%3Aweb%3Ath1'`.
7. [unit] In that case the `me` virtual source gets `readyState` 0 and one `onerror` call before the new physical source is created.
8. [unit] Closing the last open virtual source, then running the pending timer, closes the physical source.
9. [unit] In that case no new physical source is created.
10. [unit] Creating a `thread:web:th1` virtual source and closing it again within the same tick, then running the pending timer, creates no new physical source.
11. [unit] Creating virtual sources for three channels in one tick, then running the pending timer, creates exactly one physical source.

### US-008

1. [unit] A physical `onerror` while the physical `readyState` is 0 gives every virtual source that is not closed `readyState` 0 and one `onerror` call.
2. [unit] In that case a virtual source already at `readyState` 2 (after its `@closed`) stays at 2 and gets no `onerror` call.
3. [unit] A physical `onerror` while the physical `readyState` is 2 gives every virtual source `readyState` 2 and one `onerror` call.
4. [unit] In that case no new physical source is created.
5. [integration] With `createProjectEventStream('/api/projects/web/events', handlers, { createEventSource: mux.createEventSource, … })` open after its `project:web/@open`, create a `/api/me/events` virtual source and run the pending timer, then close it and run the pending timer again; when the latest physical source dispatches `project:web/@open`, `handlers.onResync` has been called exactly once.
6. [integration] With `createThreadEventStream('/api/projects/web/threads/th1/events', handlers, { createEventSource: mux.createEventSource, … })` and the pending timer run, the physical event `thread:web:th1/ready` calls `handlers.onLiveChange(true)` once.
7. [integration] In that thread stream setup, the same `thread:web:th1/ready` dispatch calls `handlers.onResync` once.
8. [unit] A `ticket` listener added on the `me` virtual source before a channel-set reconnect receives a `me/ticket` event dispatched on the new physical source after the reconnect.
9. [integration] In the thread stream setup, after a channel-set reconnect (a `/api/me/events` virtual source created and the pending timer run), `thread:web:th1/ready` on the new physical source calls `handlers.onResync` a second time.

### US-009

1. [unit] `useLiveMux()` returns the same object on two calls in one module instance.
2. [unit] With no global `EventSource`, `useLiveMux().createEventSource('/api/me/events')` followed by the zero-delay timer creates no physical source and throws nothing.
3. [integration] Mounting the probe with `user` and `projectSlug: 'web'`, with a global `EventSource` stub, makes the list of constructed `EventSource` URLs equal `['/api/live?channel=me&channel=project%3Aweb']`.
4. [integration] Mounting the probe with `user`, `projectSlug: 'web'` and `threadId: 'th1'` (thread detail stub answering 200) makes the list of constructed `EventSource` URLs equal `['/api/live?channel=me&channel=project%3Aweb&channel=thread%3Aweb%3Ath1']` once the thread load and the connect timer have run.
5. [integration] Mounting the probe with `user` and `workspaceThreadId: 't1'` makes the list of constructed `EventSource` URLs equal `['/api/live?channel=me&channel=workspace-thread%3At1']` once the thread load and the connect timer have run.
6. [integration] Re-trigger: in the user + project + thread probe mount, setting `showThread` to false closes the three-channel `EventSource`.
7. [integration] In that re-trigger the newest constructed `EventSource` has URL `'/api/live?channel=me&channel=project%3Aweb'`, and it is the only one not closed.
8. [integration] In the user + project probe mount, dispatching `project:web/fleet_job` with a valid fleet job payload on the stub calls the `onFleetJob` handler passed to `useProjectEvents` once with the parsed event.
9. [integration] In the user + project probe mount, dispatching `me/notification` with `{"id":"n1","type":"notification","userId":"u1","at":"2026-11-30T00:00:00.000Z"}` on the stub calls the `useUserEvents` callback.
10. [integration] In the user + project + thread probe mount, dispatching `thread:web:th1/ready` on the stub makes the `useThread` controller's `live` value `true`.
