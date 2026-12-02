# Thread images: design

Date: 2026-12-02. Gap G2b in the koda + nax coding-agent gap SSOT (approved order D2: web tools, then images, then MCP).
Status: draft, builder-checked, awaiting approval.

## 1. Intent

A person in a koda thread pastes, drops or picks a screenshot, and the agent sees it, the way nax chat and
Claude Code work. The image stays part of the thread: anyone who can read the thread later sees what the agent
was shown.

Why now: native threads are koda's coding-agent surface, and text-only input is the next gap after web tools.

## 2. Goals, non-goals, anti-goals

Goals
- Attach images to a message in a thread, on every backend (native and ACP).
- Images are kept with the message and shown as thumbnails in the thread history, for every reader of the thread.
- The first message of a new thread can carry images too.
- Limits match nax-agent: at most 10 images per message, 3,932,160 bytes (3.75 MiB) raw per image, 15 MiB
  (15,728,640 bytes) raw per message. nax-agent counts base64 characters (5 MiB and 20 MiB of base64); these
  are the raw sizes that fit.

Non-goals
- Non-image attachments (PDF, logs, archives). Text files keep travelling as message text.
- Images from agent senders, koda tools, the CLI or outcome notes. Only people in the web app attach images.
- Images in tickets, comments or anywhere outside threads.
- Telling the web app ahead of time which models read images (see 6.6).
- Carrying images across a re-placement of the thread onto another runner's fresh session (see 6.7).

Anti-goals (a failure even if it works)
- Image bytes in the `FleetCommand` table or in any JSON body. The command channel stays small (32 KB text cap).
- An image silently dropped: if the model cannot read images, the person is told, the turn does not run without them.
- An image served so that a browser could run it (SVG, sniffed HTML).

## 3. Constraints found in the code

- Messages reach the runner as `FleetCommand` rows (`payload Json`), pulled by the runner. `THREAD_INPUT` is
  `{ messageId, text }`; a new thread's first message rides on ASSIGN as `thread.initialMessage`
  (`packages/fleet-protocol/src/threads.ts`). `THREAD_LIMITS.messageMaxBytes` is 32,768.
- The runner claims `THREAD_INPUT` synchronously (`ThreadJobRun.command`, `apps/runner/src/thread/thread-job-run.ts`)
  and runs the turn in `runTurn`, which calls `session.send(text)`.
- nax-agent 0.95.0 (koda's pin): `send(message, { images })` on every backend; `acceptsImages()` says whether the
  current backend/model reads them; `validateImageAttachments`, `IMAGE_MIME_TYPES`, `MAX_IMAGES_PER_MESSAGE` (10),
  `MAX_IMAGE_BASE64_CHARS` (5 MiB base64 = 3.75 MiB raw) and `MAX_REQUEST_IMAGE_BASE64_CHARS` (20 MiB base64 =
  15 MiB raw) are public. `acceptsImages()` is async. The ACP client
  sends image blocks when the agent reports `promptCapabilities.image`. No nax change is needed.
- The API runs on Fastify (default body limit 1 MiB). Raw byte uploads already exist: runner bundle upload
  (`PUT /fleet/runner/jobs/:jobId/bundle`, `application/octet-stream` parser in `common/hooks/bundle-content-parser.ts`)
  streams into `ArtifactStore` (`put(key, stream, { maxBytes, expectedSha256 })`, `get`, `stat`, `delete`;
  `LocalDiskArtifactStore`).
- The web app reaches the API through a Nuxt proxy (`apps/web/server/api/[...].ts`, `proxyRequest`) with httpOnly
  auth cookies, so an `<img src="/api/...">` is authenticated and request bodies stream through.
- Retention days are read through `apps/api/src/config/retention.config.ts` (`retentionDays(envKey, default)`).
- Threads are archived, not deleted; `ChatMessage` cascades from `ChatThread`.
- Two message routes exist: project threads (`threads.controller.ts`, `thread.message.send`, reads `thread.read`) and
  workspace threads (`workspace-threads.controller.ts`, `thread.workspace.message.send`, reads
  `thread.workspace.read`), both `POST :id/messages` with `SendMessageDto { text, clientMessageId }`. The text
  minimum is enforced in the DTO and in `thread-send-rules.ts`.
- How a failure reaches a message today: a `THREAD_INPUT` acked `rejected` marks the user message `errored` with the
  ack detail (`thread-job-effects.ts`, `onInputAck`); a turn-end stream line with `status: 'errored'` and `error.message`
  marks the assistant message `errored` with that reason (`prisma-thread-ingest.repository.ts`); a turn that throws in
  `runTurn` fails the whole run (`thread-job-run.ts`).

## 4. Approaches

- **A. Upload first, send references (chosen).** Each image is uploaded as raw bytes when it is pasted; the message
  carries image ids; the runner fetches each image by id. Matches how koda already moves large bytes, keeps the
  message route small, gives per-image progress. Cost: unattached uploads need a sweep.
- B. Base64 images inside the message JSON. One request and no orphans, but the route's body limit goes to ~27 MiB,
  retries resend everything, and no per-image progress.
- C. Images inside the command row. Rejected: turns the command table into an image store.

The user picked A (2026-12-02), with images kept in history (option a, not send-only) and all backends covered.

## 5. Design

### 5.1 Data

New model `ChatImage`:

| Field | Notes |
|:--|:--|
| `id` | cuid |
| `uploaderId` | the user who uploaded it |
| `projectId` | nullable: null for a workspace upload |
| `threadId`, `messageId` | nullable until the image is attached to a sent message |
| `position` | order within the message (0..9), set on attach |
| `mime` | one of `image/png`, `image/jpeg`, `image/gif`, `image/webp` (from sniffed bytes) |
| `sizeBytes`, `sha256` | as stored |
| `width`, `height` | nullable; set when cheaply known from the header, not required |
| `storageKey` | `ArtifactStore` key, `thread-images/<id>` |
| `createdAt`, `attachedAt`, `expiredAt` | `expiredAt` set when retention removed the bytes |

The row outlives its bytes: after retention, history still shows that an image was there.

### 5.2 Upload

`POST /thread-images` with the image bytes as the body (`Content-Type: image/*`), and headers `X-Content-SHA256`
and, for a project thread, `X-Koda-Project: <slug>` (or a project-scoped route twin; the builder picks the routing
that fits the existing guards). The uploader needs, in that scope, a permission that lets them send a message or start
a thread: in a project `thread.message.send` or the thread-create permission; in the workspace
`thread.workspace.message.send` or the workspace thread-create permission (Claude's call: a first message is sent by
whoever may create the thread).

- The API streams into `ArtifactStore.put` with `maxBytes` = 3,932,160 and the client's hash, then sniffs the first
  bytes; anything that is not PNG, JPEG, GIF or WebP is deleted and refused (415). The declared content type is
  never trusted.
- An uploader may hold at most 20 unattached images at a time, counted across all scopes (429 past that), so the
  sweep cannot be outrun.
- Reply: `{ id, mime, sizeBytes, width, height }`.

### 5.3 Send

`SendMessageDto` gains `imageIds?: string[]` (0..10, unique). The same field is added wherever a new thread's first
message is accepted. On send, in the same transaction that writes the message:

- every id must be an image the caller uploaded, unattached, not expired, in the same project (or workspace);
  otherwise 400 `threads.imageInvalid` and nothing is written;
- total raw size must be within 15,728,640 bytes (`threads.imagesTooLarge`);
- the images get `threadId`, `messageId`, `position` (array order) and `attachedAt`.

For a new thread's first message the attach happens in the same transaction that writes the initial `ChatMessage`,
before the ASSIGN command is created, so the runner route (5.4) can already serve the images.

A message may be images only: the text minimum drops to 0 when `imageIds` is non-empty (DTO and `thread-send-rules.ts`). Deduplicated resends
(`clientMessageId`) return the existing message without re-attaching.

The command payload grows by references only:
`THREAD_INPUT { messageId, text, images?: { id, mime, sha256, sizeBytes }[] }`, and the same `images` field on
`initialMessage`. Outcome-note handoff text (`deliverOutcomeNotes`) keeps working on the text; images pass through
unchanged.

### 5.4 Runner

- Protocol: `ThreadInputPayload` and `initialMessage` get the optional `images` array; `readInput` accepts it when
  every entry is well formed and there are at most 10. An older runner that sees `images` must not silently drop
  them: the API only sends `images` to a runner whose capability report includes `threadImages: true` (new flag next
  to `threadWeb`), and placement refuses a message with images when the thread's runner lacks it
  (`threads.imagesUnsupported`, 409, before anything is written).
- New runner route `GET /fleet/runner/jobs/:jobId/thread-images/:imageId`, runner-authenticated, answers only for an
  image attached to a message of that job's thread. The runner fetches each image at the start of `runTurn`
  (before `session.send`), checks the hash, base64-encodes it and calls `send(text, { images })`.
- Images are fetched at turn start, not at claim: `command()` stays synchronous, and a queued message fetches when
  its turn begins. Attached images are never swept within 90 days, so a queued turn finds them.
- Before sending, if images are present and `await session.acceptsImages()` is false, the turn does not call `send`.
  The runner writes that turn as an errored turn through the existing turn-end line (`status: 'errored'`,
  `error.message` "This model does not read images; pick a model that does or resend without them."), so the
  assistant message ends `errored` with that reason, as a model error does today. A fetch or hash failure ends the turn
  the same way with its own reason. The session stays open and the next message runs normally: this is a refused
  turn, not a run failure, so it must not go through the `runTurn` throw path. The images stay attached to the user
  message either way. (Claude's call: the reason sits on the assistant reply because the claim was already acked
  `ok`; the writer gains the method to emit such a turn if it has none.)
- The session transcript keeps its own copy (nax's sidecar), so a resumed session on the same runner still has them.

### 5.5 Reading

- `ChatMessageDto` gains `images: { id, mime, width, height, expired }[]` in position order.
- `GET /projects/:slug/threads/:id/images/:imageId` (under `thread.read`) and the workspace twin (under
  `thread.workspace.read`) stream the bytes of an image attached to that thread with
  the stored `mime`, `X-Content-Type-Options: nosniff`, `Content-Disposition: inline`,
  `Cache-Control: private, max-age=86400`. An expired image answers 410.

### 5.6 Web

- `ThreadComposer.vue`: paste (clipboard image), drag and drop onto the composer, and an attach button with a file
  picker. Each image uploads at once (SHA-256 via `crypto.subtle`), shows a thumbnail chip with progress and a remove
  button; the chip previews from the local file, not the API (an unattached image has no read route). Send is
  disabled while an upload runs. Client-side checks mirror the limits so most refusals happen before
  upload.
- The new-thread pages (project and workspace) get the same attach control on their first-message field.
- `ThreadMessage.vue`: user messages show their images as a thumbnail row; clicking opens the full image in a
  lightbox. An expired image shows a plain "image · expired" tile.
- An errored turn's reason (5.4) shows as it does today.

### 5.7 Retention

- `THREAD_IMAGE_RETENTION_DAYS` (read through `retentionDays`: unset = 90, `0` = keep forever, off in tests) removes the
  bytes of attached images older than that and sets `expiredAt`.
- Unattached images older than 24 hours are deleted outright (row and bytes).
- Both run in the existing retention sweep pattern.

## 6. Decisions and calls

1. Upload first (A), images kept, all backends: user, 2026-12-02.
2. Storage in `ArtifactStore`, not the database: Claude's call; matches bundles and logs.
3. Upload is scoped to the uploader and project, not the thread, so the first message of a new thread can carry
   images: Claude's call.
4. Server-side byte sniffing decides the type; SVG is never accepted: Claude's call.
5. `threadImages` capability flag so an older runner never drops images silently: Claude's call.
6. No advance per-model image capability in the web app; the runner refuses the turn with a clear reason instead.
   Reporting it per model is a follow-up if refusals turn out to be common: Claude's call.
7. Re-placement onto another runner starts a fresh session from handoff text, which carries no images; earlier images
   stay visible in history but the new session does not see them. Out of scope: Claude's call.
8. Images-only messages allowed: Claude's call.
9. Retention default 90 days, unattached sweep 24 hours, 20 unattached per uploader: Claude's call.
10. A refused image turn is an errored assistant turn, not a rejected input or a run failure: Claude's call.
11. Upload permission = may send a message or create a thread in that scope: Claude's call.
12. Message cap 15 MiB raw (nax's 20 MiB is base64): fixed after the builder check.

## 7. Left to the builder

- Exact route shape for the upload (header vs project-scoped twin) within the existing guard patterns.
- Where the sweep job lives and its schedule.
- Whether `width`/`height` are read at upload (cheap header parse) or left null.
- Lightbox component choice within the existing web UI kit.
