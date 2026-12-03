# SPEC: Images in koda threads

## Summary

A person in a koda thread pastes, drops or picks images in the composer, and the agent reads them, on every backend (native and ACP). Each image is uploaded as raw bytes as soon as it is attached. The API buffers it (at most 3.75 MiB), hashes it, checks its type by its own bytes (only PNG, JPEG, GIF and WebP are kept) and stores it in koda's `ArtifactStore`. The message then carries only image ids. The runner fetches each image over a runner route scoped to its job's thread, checks the hash, and passes the images to nax-agent's `send(text, { images })`.

Images stay part of the thread: the message list returns them, and the thread page shows them as thumbnails that open full size. Retention removes the bytes of attached images after 90 days (the row stays, shown as expired) and deletes uploads never sent after 24 hours.

A model that cannot read images never gets a turn without them: the runner skips the send and records the turn as errored with a plain reason, and the session stays open for the next message.

## Motivation

Text-only input is the next gap between a koda thread and Claude Code or nax chat (gap row G2b; ruling D2 of 2026-11-30: web tools, then images, then MCP). nax-agent 0.95.0, which koda already pins, takes images on `send()` for every backend and reports `acceptsImages()`, so no nax change is needed.

Design doc: `docs/superpowers/specs/2026-12-02-thread-images-design.md` (approved 2026-12-02, builder-checked). Changes from the design made while writing this spec: the API computes the upload hash (no client hash header, because `crypto.subtle` needs a secure context the web app does not assume), and uploads use their own non-approvable permission keys (the send keys are approvable, and a raw byte stream cannot go through the approval gate).

## Design

### Owner decisions (2026-12-02)

- Approach A: upload each image first as raw bytes, then send the message with image ids. Not base64 inside the message JSON, and never inside the `FleetCommand` row.
- Images are kept with the message and shown in the thread history to every reader of the thread (not send-only).
- All backends: native and ACP threads alike.

### Limits

`THREAD_IMAGE_LIMITS` (new, `packages/fleet-protocol/src/threads.ts`, mirrored in the API):

- `maxImages: 10` per message (nax-agent `MAX_IMAGES_PER_MESSAGE`);
- `maxImageBytes: 3_932_160` raw per image (nax-agent `MAX_IMAGE_BASE64_CHARS` = 5,242,880 base64 characters);
- `maxMessageBytes: 15_728_640` raw per message (nax-agent `MAX_REQUEST_IMAGE_BASE64_CHARS` = 20,971,520 base64 characters);
- `maxUnattachedPerUser: 20`;
- `mimeTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp']`.

### Integration

Read-only symbols (verified on koda `main` `2d2da4fcd`, nax-agent `0.95.0`):

- nax-agent `AgentSession.send(message: string, input?: SendInput): AsyncIterable<SessionEvent>`, with `SendInput = { readonly images?: readonly ImageAttachment[] }`, and the optional `acceptsImages?(): Promise<boolean>`. `ImageAttachment` (from `@nathapp/nax-ai`, re-exported by nax-agent) is `{ mimeType: string; data: string /* base64 */; width?: number; height?: number; source?: ... }`.
- nax-agent `SessionEvent` = `SessionEventBase` (`sessionId`, `turnId`, `at`, `metadata`) plus a body. `turn_start` has no other field. `turn_end` has `status: TurnEndStatus`, `output: string`, `usage: TokenUsage`, `costUsd: number`, `costSource?`, `error?: { code: string; message: string }`.
- API ingest: a `turn_start` line creates the assistant `ChatMessage` for that `turnId` with status `streaming`; a `turn_end` line with `status: 'errored'` sets that message `errored` with `errorReason` from `error.message` (`prisma-thread-ingest.repository.ts`, `foldAssistantLine`).
- `ArtifactStore` (`apps/api/src/fleet/artifacts/artifact-store.ts`): `put(key, source: Readable, { maxBytes, expectedSha256 })` (atomic), `get(key)`, `stat(key)`, `delete(key)`. Provided by `ArtifactStoreModule` under the `ARTIFACT_STORE` token.
- `readCappedBody(stream, maxBytes)` (`apps/api/src/fleet/logs/read-capped-body.ts`) answers `{ ok: 'yes'; bytes: Buffer } | { ok: 'too_large' }`.
- Raw-body uploads: `BundleUploadController` reads `content-type`, `content-length` and the request stream (`requestStream(req)`). Fastify content-type parsers that pass the stream through are registered in `apps/api/src/common/hooks/bundle-content-parser.ts`.
- Runner GET route pattern: `RunnerConfigEditController` (`apps/api/src/fleet/repo-config/runner-config-edit.controller.ts`, `@Controller('fleet/runner/jobs')`, `@Requires('runner.config.read')`, `@Principal() runner: RunnerPrincipal`, `?leaseEpoch=`), served by `ConfigJobsService.fetchForRunner`.
- Retention pattern: `ApprovalRetentionProcessor` (`apps/api/src/approvals/approval-retention.processor.ts`): `@SystemWriter('system.approval.retention')`, a `@Cron` method that runs `runAsSystemWriter(this, ...)`. `retentionDays(envKey, defaultDays)` (`apps/api/src/config/retention.config.ts`): unset gives the default (null under `NODE_ENV=test`), `0` gives `null` (keep forever).
- Permission catalog: keys in `apps/api/src/permissions/catalog.ts`; `catalog.spec.ts` pins the key set through `NEW_KEY_SCOPES`; `src/permissions/__snapshots__/role-matrix.json` pins every role's grants; the permission contract (`src/permissions/test-helpers/permission-contract.ts`) flags a write route whose key is approvable and that is not `@ApprovalGated()`.
- Runner HTTP client pattern: `ServerClient.getConfigEdit(jobId, leaseEpoch, signal)` (`apps/runner/src/sync/http.ts`).
- Runner wiring pattern: `daemon.ts` passes `kodaTools: { call: (args) => client.callKodaTool(args) }` into `ThreadHostDeps`.
- Web: `ThreadComposer.vue` takes `send: (text: string) => Promise<ThreadActionResult>` and validates the draft with `buildThreadMessageSchema` (`apps/web/lib/thread-create.ts`, `.trim().min(1)`); the thread controller's `send` (`apps/web/lib/thread-controller.ts`) posts `{ text, clientMessageId }` to `${threadPath}/messages`; `ThreadMessage.vue` takes `{ message, slug? }` and is rendered by `ThreadTimeline.vue`, which both thread pages render; the new-thread pages post `firstMessageBody(value)` to the new thread's messages route after create.

Symbols this feature changes. The baseline only locates the code; implement the target.

- `packages/fleet-protocol/src/threads.ts`.
  - Baseline: `ThreadInputPayload { messageId: string; text: string }`; `ThreadAssign.initialMessage: { messageId: string; text: string } | null`.
  - Target: `export interface ThreadImageRef { id: string; mime: string; sha256: string; sizeBytes: number }`; `ThreadInputPayload.images?: ThreadImageRef[]`; `initialMessage: { messageId: string; text: string; images?: ThreadImageRef[] } | null`; `export const THREAD_IMAGE_LIMITS` as in Limits.
- `RunnerCapabilities` (`packages/fleet-protocol/src/index.ts`).
  - Target: adds `threadImages?: true`.
- `apps/api/src/fleet/common/thread-jobs.ts`.
  - Target: adds a mirror `THREAD_IMAGE_LIMITS` (`thread-jobs.spec.ts` pins mirrors equal, as for `PROJECT_CODE_LIMITS`).
- `parseCapabilitiesCore(raw)` (`apps/api/src/fleet/common/capabilities-core.ts`).
  - Target: `threadImages` is strict like `threadWeb`: absent, or exactly `true`; any other value fails with `fail('threadImages')`.
- Prisma: new model `ChatImage` in migration `20261222090000_chat_images`, with `id` (cuid), `uploaderId`, `projectId String?`, `threadId String?`, `messageId String?`, `position Int?`, `mime`, `sizeBytes Int`, `sha256`, `width Int?`, `height Int?`, `storageKey`, `createdAt`, `attachedAt DateTime?`, `expiredAt DateTime?`; relations to `ChatThread` and `ChatMessage` with `onDelete: Cascade`; indexes on `[messageId]`, `[uploaderId, attachedAt]` and `[attachedAt, expiredAt]`.
- New repository `ChatImageRepository` (token `CHAT_IMAGE_REPOSITORY`, `apps/api/src/fleet/threads/images/chat-image.repository.ts`, Prisma implementation `prisma-chat-image.repository.ts` extending `AbstractPrismaRepository` like the other repositories). It serves the upload, read, runner and retention paths; the send transaction (`attach-images.ts`), `findThreadAssign` and the message reads touch `ChatImage` through their own Prisma queries. Provided in `ThreadsModule` only, never exported (`api-data.md`). Methods:
  - `create(row)`, `countUnattached(uploaderId)`, `findAttachedForThread(threadId, imageId)`, `findAttachedForJob(jobId, imageId)` (the image must be attached to a message of the job's thread), `findExpirable(before: Date, afterId: string | null, limit)`, `markExpired(id, at)`, `findStaleUnattached(before: Date, afterId: string | null, limit)`, `deleteIfUnattached(id): Promise<boolean>` (`deleteMany({ where: { id, attachedAt: null } })`, true when it deleted one). Both `find*` scans order by `id` ascending and answer rows with `id > afterId`.
- Permission catalog (`catalog.ts`): new keys `thread.image.upload` (scope `project`), `thread.workspace.image.upload` (scope `global`), `runner.image.read` (runner-only, like `runner.config.read`), `system.thread-image.retention` (scope `any`, like `system.approval.retention`).
  - Not approvable: risk is derived from the key name, so the two upload keys would classify `medium` and be approvable. A new exported set `NON_APPROVABLE_KEYS = new Set(['thread.image.upload', 'thread.workspace.image.upload'])` is consulted in `buildEntry` next to `TEST_HOOK_KEYS` (`approvable = ... && !TEST_HOOK_KEYS.has(key) && !NON_APPROVABLE_KEYS.has(key)`). `approvals/approvable-keys.ts` derives from the catalog and needs no change.
  - Grants (`apps/api/src/permissions/system-roles.ts`): `thread.image.upload` is added to the `developer` role's list (developer sends through `thread.*.own`, which expands only over ownable keys, and an upload key has no owner row); `thread.workspace.image.upload` is added to the `member` role's list (member sends through `thread.workspace.message.send.own`). The `owner`, `admin` and `project-admin` roles hold both through `*`. No other role gets them.
  - Existing databases: migration `20261222091000_thread_image_upload_keys` appends `thread.image.upload` to the `developer` role and `thread.workspace.image.upload` to the `member` role, each only when the role's `permissions` holds neither the key nor `!<key>`, exactly like `20261130100000_developer_flow_answer_key`.
- `SendMessageDto` (`apps/api/src/fleet/threads/dto/thread.dto.ts`).
  - Target: adds `@Allow() imageIds?: string[]`. `text` keeps `maxLength 32768`; its `@ApiProperty` drops `minLength: 1` (the minimum is 1 only when `imageIds` is absent or empty, checked in the services).
- `ThreadsService.prepareSendMessage` and `WorkspaceThreadsService.sendMessage`.
  - Baseline: refuse `text.length === 0` with `threads.input`.
  - Target: refuse empty text only when no `imageIds`; validate the `imageIds` shape; pass `imageIds` to the repository.
- `PrismaChatThreadRepository.sendMessage` (`prisma-chat-thread.repository.ts`).
  - Target: input adds `imageIds?: string[]`; calls `attachImages(client, { threadId, messageId, projectId, senderId, imageIds })` (new, `apps/api/src/fleet/threads/images/attach-images.ts`, so the 847-line repository does not grow) inside its transaction; the answered message carries its `images`; the `THREAD_INPUT` payload adds `images`; the serve check also runs for a live session when images are present. Message reads select the `images` relation, and `mapMessage` maps a row without an `images` field to `images: []`.
- `PrismaFleetJobRepository.findThreadAssign` (`apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts`).
  - Target: the existing `chatMessage.findUnique` select adds the `images` relation (ordered by `position`); `initialMessage.images` lists them, omitted when there are none or when the row carries no `images` field.
- `placement-rules.ts`: `MisfitReason`, `PlacementThread`, `ThreadCapabilityMisfit`, `THREAD_MISFIT_ORDER`, `threadCapabilityMisfit`.
  - Target: `'thread_images'` joins `MisfitReason` and `ThreadCapabilityMisfit`; `PlacementThread.images?: true`; `threadCapabilityMisfit` answers `'thread_images'` when `images` is set on a SESSION thread whose backend is served and `capabilities.threadImages !== true`; `THREAD_MISFIT_ORDER` ranks `thread_images` 4 and `thread_write` 5.
  - A new helper `placementThreadOf(thread: ThreadAssign, threadsEnabled: boolean): PlacementThread` maps `{ backend, enabled, action, kind, mode }` plus `images: true` when `thread.initialMessage?.images` is non-empty. All three thread `toPlacementJob` call sites in `PlacementService` (`placeJob` ~109, the verdict path ~171, the runner-sync thread scan ~253) use it.
- `MISFIT_REASONS` (`apps/api/src/fleet/dashboard/dashboard.types.ts`) and the misfit `@ApiProperty` enum in `apps/api/src/fleet/jobs/dto/fleet-job.dto.ts`.
  - Target: add `thread_images`.
- `ThreadServeNeed` (`apps/api/src/fleet/threads/domain/chat-thread.domain.ts`) and `assertThreadServed` (`thread-backend-served.ts`).
  - Target: `ThreadServeNeed.images?: true`, passed through `threadServeMisfit` to `threadCapabilityMisfit`; the `thread_images` misfit throws `ConflictAppException({}, 'threads.imagesUnsupported')`.
- `ChatMessageRecord` / `ChatMessageDto`.
  - Target: add `images: ChatMessageImageDto[]`, with `ChatMessageImageDto = { id: string; mime: string; width: number | null; height: number | null; expired: boolean }`, in `position` order; `[]` when none. Every message read includes them, including the send answer and a deduplicated resend.
- `ThreadJobRun` (`apps/runner/src/thread/thread-job-run.ts`): `readInput`, `applyInput`, `startInitialTurn`, `runTurn(messageId, text)`.
  - Target: carry `images` from the payload into `runTurn(messageId, text, images)`. The image logic lives in a new module `apps/runner/src/thread/images/thread-images.ts`.
- `parseAssign` (`apps/runner/src/supervisor/assign-parser.ts`).
  - Target: validates `initialMessage.images` with the same rules as `THREAD_INPUT`.
- `ThreadHostDeps` (`thread-job-run.ts`).
  - Target: adds `threadImages?: ThreadImageFetcher`, with `ThreadImageFetcher = { fetch(args: { jobId: string; leaseEpoch: number; imageId: string; signal?: AbortSignal }): Promise<Uint8Array> }`.
- `NaxCapabilityProbe` (`apps/runner/src/capabilities/nax-probe.ts`).
  - Target: the report adds `threadImages: true` beside `threadWeb: true`.
- `ThreadComposer.vue`.
  - Baseline: `send: (text: string) => Promise<ThreadActionResult>`.
  - Target: `send: (text: string, imageIds: string[]) => Promise<ThreadActionResult>`, plus `uploadPath: string` and `canUploadImages: boolean` props.
- `buildThreadMessageSchema` (`apps/web/lib/thread-create.ts`).
  - Target: takes an optional `{ hasImages?: boolean }` (`ThreadQuestionCard.vue` keeps calling it without one); with `hasImages` true an empty draft is valid. `ThreadComposer` builds it as a computed from its attached images, not once at setup.
- Thread controller `send` (`apps/web/lib/thread-controller.ts`).
  - Target: `send(text: string, imageIds: string[] = [])`; the POST body adds `imageIds` only when non-empty; the optimistic echo has `images: []`.
- `firstMessageBody(value)` (`apps/web/lib/thread-create.ts`).
  - Target: `firstMessageBody(value, imageIds: string[] = [])`; answers null only when the text is blank and `imageIds` is empty; the body carries `imageIds` only when non-empty.
- `ThreadMessage.vue` and `ThreadTimeline.vue`.
  - Target: both take an `imageBasePath?: string` prop (`/projects/<slug>/threads/<id>/images` or `/threads/<id>/images`); `ThreadTimeline` passes it to each `ThreadMessage`; both thread pages pass it to `ThreadTimeline`.
- `ChatMessageDto` (`apps/web/lib/thread-types.ts`).
  - Target: adds optional `images?: ChatMessageImage[]` (absent reads as none, so existing fixtures stay valid), `ChatMessageImage = { id: string; mime: string; width: number | null; height: number | null; expired: boolean }`.
- `useApi` (`apps/web/composables/useApi.ts`).
  - Baseline: `post(path, body: Record<string, unknown>, options)`.
  - Target: adds `postRaw<T>(path: string, body: Blob, contentType: string): Promise<T>`, sending the blob as the request body with that `Content-Type` through the same base URL, auth and error handling as `post`.

### API: upload (US-002, US-003, US-004)

- `POST /projects/:slug/thread-images` (`ProjectMembershipGuard`, `RequiresGuard`, `@Requires('thread.image.upload')`) and `POST /thread-images` (`@Requires('thread.workspace.image.upload')`), in a new `ThreadImagesController`, served by a new `ThreadImagesService` in `apps/api/src/fleet/threads/images/`. Neither route is approval-gated; the keys are not approvable.
- Body: the raw image bytes. `Content-Type` must be one of `image/png`, `image/jpeg`, `image/gif`, `image/webp`; stream-through parsers for the four types are added inside the existing registration function in `bundle-content-parser.ts`. A request with any other content type is refused by Fastify's own 415.
- Order:
  1. `countUnattached(caller)`; at `maxUnattachedPerUser` answer 429 `threads.imageQuota` and read nothing.
  2. `readCappedBody(stream, 3_932_160)`; `too_large` answers 413 `threads.imageTooLarge`.
  3. `sniffImage(bytes)`; null (including an empty body) answers 415 `threads.imageType`. The declared `Content-Type` never decides the stored `mime`.
  4. `sha256` of the bytes; `ArtifactStore.put('thread-images/<id>', Readable.from(bytes), { maxBytes, expectedSha256: sha256 })`.
  5. `imageDimensions(mime, bytes)`; then `ChatImageRepository.create`. If `create` throws, the stored object is deleted before the error propagates.
- Service methods: `ThreadImagesService.upload(scope, callerId, contentType, body)`, `readForThread(scope, caller, threadId, imageId)` and `readForRunner(runnerId, jobId, leaseEpochRaw, imageId)`; controllers only delegate.
- Errors use a new `ThreadImageException` (an `AppException` subclass carrying the HTTP status and the `threads.*` key); the `threads.json` entries follow the file's existing per-status shape.
- On success: 201 `{ id, mime, sizeBytes, width, height }` (`ThreadImageDto`).
- `sniffImage(bytes)` (`image-sniff.ts`): PNG `89 50 4E 47 0D 0A 1A 0A`; JPEG `FF D8 FF`; GIF `GIF87a` or `GIF89a`; WebP `RIFF`, four bytes, `WEBP`; anything else null.
- `imageDimensions(mime, bytes)`: PNG from IHDR; GIF from the logical screen; WebP from `VP8 ` (14-bit width and height), `VP8L` (14-bit plus one) or `VP8X` (24-bit plus one) chunks; JPEG, and any header too short for its chunk, answer `{ width: null, height: null }`.

### API: send (US-005, US-006)

- `imageIds`: an array of at most 10 unique strings matching `^[a-z0-9]{1,40}$`; otherwise 400 `threads.input` with `reason: 'images'`.
- `threads.imageInvalid` and `threads.imagesTooLarge` are `ValidationAppException`s; their `threads.json` entries take the same shape as `input`.
- In `PrismaChatThreadRepository.sendMessage`'s transaction, after the message row is created and before the command or job:
  - load the images by id; every id must exist, have `uploaderId` equal to the sender, `attachedAt` null, `expiredAt` null, and `projectId` equal to the thread's `projectId` for a project thread or null for a workspace thread; otherwise 400 `threads.imageInvalid`, and the transaction rolls back so no message is written;
  - the sum of `sizeBytes` must be at most 15,728,640; otherwise 400 `threads.imagesTooLarge` (rolled back the same way);
  - one `updateMany` sets `threadId`, `messageId`, `position` (array order) and `attachedAt` where `id` matches and `attachedAt` is null; a count below the number of ids answers 400 `threads.imageInvalid`, rolled back. (Same-thread sends already serialise on the thread lock; this count guards sends to different threads naming one image.)
- A deduplicated resend (same `clientMessageId`) returns the existing message, with its images, before any image check and attaches nothing.
- The `THREAD_INPUT` payload adds `images: ThreadImageRef[]` in position order, only when there are images.
- With images, the serve check runs for a live session too: `assertServed({ ...serveNeedOf(thread), images: true, runnerId: <the live job's runnerId> })`. Without images it runs only as today.

### API: reading (US-008, US-009)

- `GET /projects/:slug/threads/:id/images/:imageId` (`@Requires('thread.read')`) and `GET /threads/:id/images/:imageId` (`@Requires('thread.workspace.read')`) first resolve the thread exactly as the message list route does for that caller (so a thread the caller cannot read answers what the message list answers), through `ThreadImagesService.readForThread`, then answer an image attached to that thread: 200 with the bytes, `Content-Type` = stored `mime`, `X-Content-Type-Options: nosniff`, `Content-Disposition: inline`, `Cache-Control: private, max-age=86400`. An image of another thread, or unattached, answers 404 `threads.imageNotFound`; an expired one 410 `threads.imageExpired`.
- `GET /fleet/runner/jobs/:jobId/thread-images/:imageId?leaseEpoch=` (`@Requires('runner.image.read')`) answers the bytes as `application/octet-stream` through `ThreadImagesService.readForRunner`. Checks in order: a missing job, or one that is not a THREAD job, answers 404; then another runner's job, a stale lease, or a state other than ASSIGNED or RUNNING answers 409; then an image not attached to a message of the job's thread answers 404; an expired image 410.

### API: retention (US-010)

- `THREAD_IMAGE_RETENTION_DAYS`, read through `retentionDays(envKey, 90)` into `IRetentionConfig.threadImageDays`.
- `ThreadImageRetentionProcessor` (`@SystemWriter('system.thread-image.retention')`, `@Cron('45 5 * * *')`, a free slot after the 05:00, 05:15 and 05:30 purges, the body under `runAsSystemWriter`) runs two passes. Each pass reads batches of 200 with an `afterId` cursor (the last id of the previous batch, so a row that keeps failing is passed over), stops when a batch is short, and stops after `MAX_PAGES = 50` batches with one `logger.warn` naming the pass:
  - attached images from `findExpirable(now - threadImageDays days, afterId, 200)`: `ArtifactStore.delete(storageKey)`, then `markExpired`; skipped entirely when `threadImageDays` is null;
  - unattached images from `findStaleUnattached(now - 24 hours, afterId, 200)`: `deleteIfUnattached(id)` first, and only when it answers true, `ArtifactStore.delete(storageKey)`. An image attached between the select and the delete keeps its row and its bytes.
- A failed `ArtifactStore.delete` in the attached pass leaves that row unexpired for the next run and does not stop the batch.

### Runner (US-011, US-012)

- `readInput` accepts an optional `images` array of 1 to 10 well-formed `ThreadImageRef` (`id` a safe segment, `mime` in `THREAD_IMAGE_LIMITS.mimeTypes`, `sha256` 64 lowercase hex, `sizeBytes` an integer from 1 to `maxImageBytes`); any malformed entry rejects the whole payload (`invalid payload`). `parseAssign` applies the same rule to `initialMessage.images` (`bad('initialMessage')`). Empty text with images stays valid.
- `prepareTurnImages({ jobId, leaseEpoch, refs, fetcher, signal })` in `apps/runner/src/thread/images/thread-images.ts` fetches each ref in order, compares the SHA-256 of the bytes with `ref.sha256`, and answers `{ ok: true; images: ImageAttachment[] }` (each `{ mimeType: ref.mime, data: <base64 of the bytes> }`) or `{ ok: false; reason: string }`.
- `runTurn(messageId, text, images)`: after `writer.inputConsumed(messageId)` and before `session.send`:
  - no images: `session.send(text)` exactly as today;
  - images and `(await session.acceptsImages?.()) ?? false` false: no fetch and no send; the turn is refused;
  - otherwise `prepareTurnImages`; a failure refuses the turn with its reason;
  - success: `session.send(text, { images })`.
- A refused turn writes, through `writer.event`, a `turn_start` and then a `turn_end` with `status: 'errored'`, `output: ''`, zero usage, `costUsd: 0`, and `error: { code: 'images_refused', message: <reason> }`, under `turnId` = `randomUUID()` (within the ingest's 128-character cap) and the session's id. Zero usage is a `TokenUsage` with every counter 0 (`inputTokens: 0`, `outputTokens: 0` and the optional counters absent). It does not throw, does not fail the run, and re-arms idle like a finished turn.
- Reasons: `This model does not read images; pick a model that does or resend without them.`; `An image could not be fetched; resend the message.`; `An image did not match its checksum; resend the message.`
- `ServerClient.getThreadImage({ jobId, leaseEpoch, imageId, signal })` GETs the runner route with a 30,000 ms timeout and answers the body bytes; a non-200 status throws. `daemon.ts` wires `threadImages: { fetch: (args) => client.getThreadImage(args) }`.

### Web (US-013 to US-016)

- `apps/web/lib/thread-image-upload.ts`: `checkImageFile(file)` answers null or the refusal key (`type`, `tooLarge`) from `file.type` and `file.size`; `uploadThreadImage(api: { postRaw: ... }, uploadPath, file)` calls `api.postRaw(uploadPath, file, file.type)`, answering the `ThreadImageDto`.
- `ThreadImageAttach.vue` (`apps/web/components/fleet/threads/`): holds the draft images of one message (at most 10, at most 15,728,640 bytes in total), uploads each on add, shows a chip per image (local object-URL preview, file name, progress, remove), and emits `update:images` with the uploaded ids and `busy` while any upload runs. It accepts files from a paste event, a drop event or a hidden file input (`accept="image/png,image/jpeg,image/gif,image/webp"`, `multiple`). A refused file shows `fleet.threads.images.refused.<key>` and is not uploaded.
- `ThreadComposer.vue` embeds it only when `canUploadImages` is true (the project thread page passes `can('thread.image.upload')` from `useProjectPermissions`, the workspace page `can('thread.workspace.image.upload')` from `useGlobalPermissions`, as `web.md` Permission Gating asks); without it there is no attach button and a pasted or dropped image is ignored. Paste and drop on the composer feed it; Send is disabled while `busy`; a draft with images and no text is sendable; a successful send clears both.
- `ThreadMessage.vue` renders a user message's `images` as a thumbnail row (`<img>` with `src` `${imageBasePath}/<id>` through the `/api` proxy, `loading="lazy"`); clicking one opens it full size in a dialog; an expired image renders a tile with `fleet.threads.images.expired`.
- Both new-thread pages render `ThreadImageAttach` under the first-message field, gated on the same keys, and pass its ids to `firstMessageBody`.
- The queued-job notice gets `fleet.misfit.thread_images` (en + zh).

### Failure Handling

| Case | Behaviour | Story |
| ---- | --------- | ----- |
| Upload over 3,932,160 bytes | 413 `threads.imageTooLarge`, nothing stored | US-004 |
| Upload bytes not PNG/JPEG/GIF/WebP (including SVG and an empty body) | 415 `threads.imageType`, nothing stored | US-004 |
| Caller already holds 20 unattached images | 429 `threads.imageQuota` | US-004 |
| Row insert fails after the object is stored | object deleted, error propagates | US-004 |
| Image header too short for its dimensions chunk | width and height null | US-002 |
| `imageIds` malformed (not an array, over 10, duplicates, bad id) | 400 `threads.input` `reason: 'images'` | US-006 |
| An id unknown, another user's, already attached, expired, or from another scope | 400 `threads.imageInvalid`, no message written | US-006 |
| Images over 15,728,640 bytes in total | 400 `threads.imagesTooLarge`, no message written | US-006 |
| Attach count lower than the number of ids | 400 `threads.imageInvalid`, no message written | US-006 |
| Thread's runner or every candidate runner lacks `threadImages` | 409 `threads.imagesUnsupported`, nothing written | US-007 |
| Image read for another thread, or unattached | 404 `threads.imageNotFound` | US-008 |
| Image read after retention | 410 `threads.imageExpired` | US-008 |
| Runner image read: another runner, stale lease, or job not ASSIGNED/RUNNING | 409 | US-009 |
| Runner image read: not a THREAD job, or image outside the thread | 404 | US-009 |
| `ArtifactStore.delete` fails in the attached retention pass | row stays unexpired, batch continues | US-010 |
| Image attached between the unattached sweep's select and delete | row and bytes kept | US-010 |
| Retention pass still finds full batches after 50 | stops, one warning | US-010 |
| Malformed `images` on `THREAD_INPUT` | ack `rejected`, `invalid payload` | US-011 |
| Malformed `initialMessage.images` on ASSIGN | `parseAssign` refuses with `initialMessage` | US-011 |
| Model does not read images | refused turn, errored assistant message with the model reason, session stays open | US-012 |
| Image fetch fails | refused turn with the fetch reason | US-012 |
| Fetched bytes do not match `sha256` | refused turn with the checksum reason | US-012 |
| Upload request fails in the web app | chip shows the API error, id not emitted | US-013 |

## Out of Scope

- Non-image attachments (PDF, logs, archives).
- A client for agents, koda tools or the CLI to attach images; the web app is the only client built. API callers holding the upload keys may still use the routes.
- Images from assistant-action outcome notes or answers to a pending question (`THREAD_ANSWER`).
- Images anywhere outside threads (tickets, comments).
- Telling the web app ahead of time which models read images; the runner refuses the turn instead.
- Carrying earlier images into a fresh session after a thread moves to another runner; they stay visible in history only.
- SVG and any type other than PNG, JPEG, GIF and WebP.
- Reading JPEG dimensions; JPEG stores null width and height.
- Thumbnails generated server-side; the browser scales the original.
- Using `@nathapp/nestjs-storage` or the throttler for uploads: koda's `ArtifactStore` already holds bundles and logs, and the unattached cap is a per-user count, not a rate.
- Removing image bytes when a thread row is deleted; threads are archived, not deleted.
- An approval-gated send whose decision comes after its images were swept as unattached (24 hours); the approved send then answers `threads.imageInvalid`.
- A CLI command or generated CLI client changes for images; only `openapi.json` is regenerated.
- Deploying the API, runner and web, and the live check on koda-test.
- Updating `.nax/mono/apps/*/context.md`; `.nax/` is read-only to the run.
- The fleet dashboard's queued-but-not-placed dry-run (`fleet/dashboard/attention-unplaceable.ts`) does not consider images: an image job waiting for a `threadImages` runner shows as delayed, not unplaceable. A send is still refused up front when no runner can take images.
- Extending `test/e2e/api-endpoint/endpoint.e2e.spec.ts`; every new route has its own integration spec.
- US-005 only: attaching images to a message after it was sent.
- US-004 only: a strict unattached cap under concurrent uploads; parallel uploads by one user can pass the count together and exceed 20 by their number.
- US-010 only: a crash between `ArtifactStore.delete` and `markExpired`; the next run expires the row again and the delete of a missing object is a no-op.
- US-012 only: testing nax-agent's own image serialization per backend; nax-agent 0.95.0 owns and tests it.

## Stories

### US-001: Protocol image refs, limits and the threadImages capability

No dependencies. Workdir: `apps/api`.

This story adds:
- `ThreadImageRef`, `THREAD_IMAGE_LIMITS`, `ThreadInputPayload.images` and `initialMessage.images` to `packages/fleet-protocol/src/threads.ts`;
- `RunnerCapabilities.threadImages` to `packages/fleet-protocol/src/index.ts`;
- the API mirror of `THREAD_IMAGE_LIMITS` in `thread-jobs.ts`;
- the strict `threadImages` check in `parseCapabilitiesCore`.

### US-002: Image type and size detection

No dependencies. Workdir: `apps/api`.

This story adds `image-sniff.ts` with `sniffImage(bytes)` and `imageDimensions(mime, bytes)`, as in "API: upload". Pure functions, no I/O.

### US-003: ChatImage model, repository and upload keys

No dependencies. Workdir: `apps/api`.

This story adds the `ChatImage` model and migration `20261222090000_chat_images`, the `ChatImageRepository` interface and token, and `PrismaChatImageRepository` with the methods listed in Integration, provided by `ThreadsModule`. It also adds the two upload keys: the catalog entries, `NON_APPROVABLE_KEYS`, the `developer` and `member` grants in `system-roles.ts`, the backfill migration `20261222091000_thread_image_upload_keys`, and the `catalog.spec.ts` and role matrix updates.

### US-004: Image upload routes

Depends on US-001, US-002, US-003. Workdir: `apps/api`.

This story adds the image content-type parsers, `ThreadImageException`, `ThreadImagesService` and `ThreadImagesController` with `ThreadImageDto`, the `threads.image*` upload keys (en + zh), and runs `bun run generate` from the repo root.

### US-005: Send attaches images

Depends on US-004. Workdir: `apps/api`.

This story adds `imageIds` to `SendMessageDto`, the empty-text rule in both services, `attachImages` and its call in `PrismaChatThreadRepository.sendMessage` for valid images, `images` on the `THREAD_INPUT` payload, on `findThreadAssign`'s `initialMessage` and on every message read (`ChatMessageRecord`, `ChatMessageDto`, `ChatMessageImageDto`); then runs `bun run generate`.

### US-006: Send refuses invalid images

Depends on US-005. Workdir: `apps/api`.

This story adds the `imageIds` shape check (`threads.input`, `reason: 'images'`), the ownership, attach-state, expiry, scope and total-size checks with rollback, the attach-count check, and the `threads.imageInvalid` and `threads.imagesTooLarge` keys (en + zh).

### US-007: Runner capability gate for images

Depends on US-005. Workdir: `apps/api`.

This story adds `thread_images` to `MisfitReason`, `ThreadCapabilityMisfit`, `THREAD_MISFIT_ORDER`, `MISFIT_REASONS` and the misfit DTO enum; `placementThreadOf` used by all three thread `toPlacementJob` sites; `ThreadServeNeed.images` through `threadServeMisfit` and `assertThreadServed` (`threads.imagesUnsupported`, en + zh); and the live-session serve check on a send with images. It runs `bun run generate`.

### US-008: Image read routes

Depends on US-005. Workdir: `apps/api`.

This story adds the two image read routes in a new `ThreadImageReadController`, and the `threads.imageNotFound` and `threads.imageExpired` keys; then runs `bun run generate`.

### US-009: Runner image route

Depends on US-005. Workdir: `apps/api`.

This story adds the `runner.image.read` key (catalog, `NEW_KEY_SCOPES`, role matrix snapshot) and `GET /fleet/runner/jobs/:jobId/thread-images/:imageId` in a new `RunnerThreadImagesController`; then runs `bun run generate`.

### US-010: Image retention

Depends on US-003. Workdir: `apps/api`.

This story adds `threadImageDays` to the retention config, the `system.thread-image.retention` key (catalog, `NEW_KEY_SCOPES`, role matrix snapshot, system-writer table), and `ThreadImageRetentionProcessor`.

### US-011: Runner parses image refs and advertises threadImages

Depends on US-001. Workdir: `apps/runner`.

This story extends `readInput` and `parseAssign` for `images`, adds `threadImages: true` to `NaxCapabilityProbe`, and adds `ServerClient.getThreadImage`.

### US-012: Runner sends images on the turn

Depends on US-011. Workdir: `apps/runner`.

This story adds `apps/runner/src/thread/images/thread-images.ts` (`prepareTurnImages`, the refusal reasons), `ThreadHostDeps.threadImages`, the images path through `applyInput`, `startInitialTurn` and `runTurn`, the refused-turn lines, and the `daemon.ts` wiring.

### US-013: Image attach component and misfit label

Depends on US-004, US-007. Workdir: `apps/web`.

This story adds `useApi().postRaw`, `lib/thread-image-upload.ts`, `ThreadImageAttach.vue`, the `fleet.threads.images.*` keys and `fleet.misfit.thread_images` (en + zh), and `thread_images` in the misfit list of the fleet locale parity test.

### US-014: Composer sends images

Depends on US-005, US-013. Workdir: `apps/web`.

This story embeds `ThreadImageAttach` in `ThreadComposer.vue` (paste, drop, attach button) behind `canUploadImages`, relaxes `buildThreadMessageSchema` when images are attached, widens `send` to `(text, imageIds)` in the composer and the thread controller, and passes the upload path from both thread pages.

### US-015: Message thumbnails

Depends on US-008. Workdir: `apps/web`.

This story adds `images` to the web `ChatMessageDto`, the `imageBasePath` prop on `ThreadMessage` and `ThreadTimeline`, the thumbnail row, the full-size dialog and the expired tile, and passes the image base path from both thread pages.

### US-016: First message images on the new-thread pages

Depends on US-013. Workdir: `apps/web`.

This story widens `firstMessageBody` to take `imageIds` and renders `ThreadImageAttach` under the first-message field on both new-thread pages, gated on the upload key.

### Context Files

**US-001**
- `apps/api/src/fleet/common/thread-jobs.spec.ts`
- `apps/api/src/fleet/common/capabilities-core.ts`

**US-002**
- `apps/api/src/fleet/artifacts/local-disk-artifact.store.ts`

**US-003**
- `apps/api/src/fleet/logs/prisma-log-retention.repository.ts`
- `apps/api/prisma/migrations/20261130100000_developer_flow_answer_key/migration.sql`
- `apps/api/test/integration/permissions/developer-flow-answer-key-migration.integration.spec.ts`

**US-004**
- `apps/api/src/fleet/artifacts/bundle-upload.controller.ts`
- `apps/api/src/fleet/artifacts/bundle.exceptions.ts`
- `apps/api/src/fleet/logs/read-capped-body.ts`
- `apps/api/src/fleet/threads/threads.controller.ts`
- `apps/api/test/integration/permissions/permission-contract.integration.spec.ts`

**US-005**
- `apps/api/src/fleet/threads/thread-input.spec.ts`
- `apps/api/src/fleet/threads/images/chat-image.repository.ts` — created by US-003, read here

**US-006**
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts`
- `apps/api/src/fleet/threads/threads.service.ts`
- `apps/api/src/fleet/threads/images/attach-images.ts` — created by US-005, extended here

**US-007**
- `apps/api/src/fleet/threads/thread-backend-served.spec.ts`
- `apps/api/src/fleet/jobs/placement-rules.spec.ts`

**US-008**
- `apps/api/src/fleet/threads/threads.controller.ts`
- `apps/api/src/fleet/threads/workspace-threads.controller.ts`
- `apps/api/src/fleet/threads/images/chat-image.repository.ts` — created by US-003, read here

**US-009**
- `apps/api/src/fleet/repo-config/runner-config-edit.controller.ts`
- `apps/api/src/fleet/repo-config/config-jobs.service.ts`
- `apps/api/src/permissions/runner-route-declarations.spec.ts`

**US-010**
- `apps/api/src/approvals/approval-retention.processor.ts`
- `apps/api/src/fleet/threads/images/chat-image.repository.ts` — created by US-003, read here

**US-011**
- `apps/runner/src/supervisor/assign-parser.spec.ts`
- `packages/fleet-protocol/src/threads.ts`

**US-012**
- `apps/runner/src/thread/thread-event-writer.ts`
- `apps/runner/src/daemon/daemon.ts`

**US-013**
- `apps/web/components/fleet/threads/ThreadComposer.vue`
- `apps/web/tests/components/thread-composer.spec.ts`

**US-014**
- `apps/web/components/fleet/threads/ThreadImageAttach.vue` — created by US-013, embedded here
- `apps/web/tests/lib/thread-controller.spec.ts`

**US-015**
- `apps/web/tests/components/thread-message.spec.ts`

**US-016**
- `apps/web/components/fleet/threads/ThreadImageAttach.vue` — created by US-013, rendered here
- `apps/web/tests/lib/thread-create.spec.ts`

### Creates

**US-001**
- (no new files)

**US-002**
- `apps/api/src/fleet/threads/images/image-sniff.ts`
- `apps/api/src/fleet/threads/images/image-sniff.spec.ts`

**US-003**
- `apps/api/prisma/migrations/20261222090000_chat_images/migration.sql`
- `apps/api/src/fleet/threads/images/chat-image.repository.ts`
- `apps/api/src/fleet/threads/images/prisma-chat-image.repository.ts`
- `apps/api/test/integration/fleet/chat-image.repository.integration.spec.ts`
- `apps/api/prisma/migrations/20261222091000_thread_image_upload_keys/migration.sql`
- `apps/api/test/integration/permissions/thread-image-upload-keys-migration.integration.spec.ts`

**US-004**
- `apps/api/src/fleet/threads/images/thread-image.exception.ts`
- `apps/api/src/fleet/threads/images/thread-images.service.ts`
- `apps/api/src/fleet/threads/images/thread-images.service.spec.ts`
- `apps/api/src/fleet/threads/images/thread-images.controller.ts`
- `apps/api/test/integration/fleet/thread-images-upload.integration.spec.ts`

**US-005**
- `apps/api/src/fleet/threads/images/attach-images.ts`
- `apps/api/test/integration/fleet/thread-images-send.integration.spec.ts`

**US-006**
- `apps/api/test/integration/fleet/thread-images-send-refusals.integration.spec.ts`

**US-007**
- `apps/api/test/integration/fleet/thread-images-capability.integration.spec.ts`

**US-008**
- `apps/api/src/fleet/threads/images/thread-image-read.controller.ts`
- `apps/api/test/integration/fleet/thread-images-read.integration.spec.ts`

**US-009**
- `apps/api/src/fleet/threads/images/runner-thread-images.controller.ts`
- `apps/api/test/integration/fleet/thread-images-runner.integration.spec.ts`

**US-010**
- `apps/api/src/fleet/threads/images/thread-image-retention.processor.ts`
- `apps/api/src/fleet/threads/images/thread-image-retention.processor.spec.ts`

**US-011**
- `apps/runner/test/unit/thread-image-refs.spec.ts`

**US-012**
- `apps/runner/src/thread/images/thread-images.ts`
- `apps/runner/src/thread/images/thread-images.spec.ts`
- `apps/runner/test/unit/thread-job-run-images.spec.ts`

**US-013**
- `apps/web/lib/thread-image-upload.ts`
- `apps/web/components/fleet/threads/ThreadImageAttach.vue`
- `apps/web/tests/lib/thread-image-upload.spec.ts`
- `apps/web/tests/components/thread-image-attach.spec.ts`

**US-014**
- `apps/web/tests/components/thread-composer-images.spec.ts`

**US-015**
- `apps/web/tests/components/thread-message-images.spec.ts`

**US-016**
- `apps/web/tests/pages/thread-new-images.spec.ts`

### Modifies

**US-001**
- `packages/fleet-protocol/src/threads.ts` — adds ThreadImageRef, THREAD_IMAGE_LIMITS, ThreadInputPayload.images and initialMessage.images.
- `packages/fleet-protocol/src/index.ts` — adds the optional RunnerCapabilities.threadImages flag.
- `apps/api/src/fleet/common/thread-jobs.ts` — adds the THREAD_IMAGE_LIMITS mirror.
- `apps/api/src/fleet/common/capabilities-core.ts` — validates threadImages strictly and keeps it on the parsed capabilities.

**US-002**
None. `image-sniff.ts` is a new file.

**US-003**
- `apps/api/prisma/schema.prisma` — adds model ChatImage and its back-relations on ChatThread and ChatMessage.
- `apps/api/src/fleet/threads/threads.module.ts` — provides PrismaChatImageRepository under CHAT_IMAGE_REPOSITORY (not exported).
- `apps/api/src/permissions/catalog.ts` — adds thread.image.upload (project) and thread.workspace.image.upload (global), and NON_APPROVABLE_KEYS consulted in buildEntry.
- `apps/api/src/permissions/catalog.spec.ts` — NEW_KEY_SCOPES gains thread.image.upload project and thread.workspace.image.upload global, and the re-derived approvable formula gains the NON_APPROVABLE_KEYS exclusion; every other entry stays.
- `apps/api/src/permissions/system-roles.ts` — adds thread.image.upload to developer and thread.workspace.image.upload to member.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — thread.image.upload is granted for owner, admin, project-admin and developer, and thread.workspace.image.upload for owner, admin and member, in the cell shape each row already uses for a granted key; both are not granted for every other role; every other entry stays.

**US-004**
- `apps/api/src/common/hooks/bundle-content-parser.ts` — registers stream-through parsers for image/png, image/jpeg, image/gif and image/webp in the existing registration function.
- `apps/api/src/fleet/threads/threads.module.ts` — imports ArtifactStoreModule and registers ThreadImagesController and ThreadImagesService.
- `apps/api/src/i18n/en/threads.json` — adds imageQuota, imageTooLarge and imageType.
- `apps/api/src/i18n/zh/threads.json` — adds imageQuota, imageTooLarge and imageType.
- `openapi.json` — regenerated for the two upload routes and ThreadImageDto.

**US-005**
- `apps/api/src/fleet/threads/dto/thread.dto.ts` — adds imageIds to SendMessageDto, and ChatMessageImageDto with ChatMessageDto.images.
- `apps/api/src/fleet/threads/threads.service.ts` — empty text is refused only without imageIds; passes imageIds on.
- `apps/api/src/fleet/threads/workspace-threads.service.ts` — the same empty-text rule and imageIds pass-through for workspace sends.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — adds imageIds to the sendMessage input and images to ChatMessageRecord.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — calls attachImages in the send transaction, selects images on every message read and maps them in mapMessage, and adds images to the THREAD_INPUT payload.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.spec.ts` — its exact chatMessage.findMany argument expectation for messages() gains the images select, and stub rows without images map to images []; every other expectation stays.
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.ts` — findThreadAssign selects the images relation and adds images to initialMessage.
- `apps/api/src/fleet/jobs/prisma-fleet-job.repository.find-thread-assign.spec.ts` — any exact chatMessage.findUnique argument expectation gains the images select; stub messages without images keep answering initialMessage without images.
- `apps/api/src/fleet/threads/thread-scope.spec.ts` — chatMessage stubs keep working without images; any exact findMany argument expectation gains the images select.
- `apps/api/src/fleet/threads/thread-mode-change.spec.ts` — chatMessage stubs keep working without images; any exact findMany argument expectation gains the images select.
- `openapi.json` — regenerated for SendMessageDto.imageIds and ChatMessageDto.images.

**US-006**
- `apps/api/src/fleet/threads/threads.service.ts` — validates the imageIds shape.
- `apps/api/src/fleet/threads/workspace-threads.service.ts` — validates the imageIds shape for workspace sends.
- `apps/api/src/i18n/en/threads.json` — adds imageInvalid and imagesTooLarge.
- `apps/api/src/i18n/zh/threads.json` — adds imageInvalid and imagesTooLarge.

**US-007**
- `apps/api/src/fleet/jobs/placement-rules.ts` — adds thread_images to MisfitReason and ThreadCapabilityMisfit, PlacementThread.images, the rule, the ranks, and placementThreadOf.
- `apps/api/src/fleet/jobs/placement.service.ts` — all three thread toPlacementJob call sites build their thread block with placementThreadOf.
- `apps/api/src/fleet/dashboard/dashboard.types.ts` — MISFIT_REASONS gains thread_images.
- `apps/api/src/fleet/jobs/dto/fleet-job.dto.ts` — the misfit enum gains thread_images.
- `apps/api/src/fleet/threads/domain/chat-thread.domain.ts` — adds images to ThreadServeNeed.
- `apps/api/src/fleet/threads/prisma-chat-thread.repository.ts` — threadServeMisfit passes images to threadCapabilityMisfit, and sendMessage runs the serve check for a live session when images are present.
- `apps/api/src/fleet/threads/thread-backend-served.ts` — maps thread_images to threads.imagesUnsupported.
- `apps/api/src/i18n/en/threads.json` — adds imagesUnsupported.
- `apps/api/src/i18n/zh/threads.json` — adds imagesUnsupported.
- `openapi.json` — regenerated for the misfit enum.

**US-008**
- `apps/api/src/fleet/threads/threads.module.ts` — registers ThreadImageReadController.
- `apps/api/src/i18n/en/threads.json` — adds imageNotFound and imageExpired.
- `apps/api/src/i18n/zh/threads.json` — adds imageNotFound and imageExpired.
- `openapi.json` — regenerated for the two read routes.

**US-009**
- `apps/api/src/permissions/catalog.ts` — adds the runner-only key runner.image.read.
- `apps/api/src/permissions/catalog.spec.ts` — NEW_KEY_SCOPES gains runner.image.read with the scope runner.config.read has; every other entry stays.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — each role gains runner.image.read with the same grant it has for runner.config.read; every other entry stays.
- `apps/api/src/permissions/runner-route-declarations.spec.ts` — its route table gains the RunnerThreadImagesController get row with runner.image.read; every other row stays.
- `apps/api/src/fleet/threads/threads.module.ts` — registers RunnerThreadImagesController.
- `openapi.json` — regenerated for the runner image route.

**US-010**
- `apps/api/src/config/retention.config.ts` — adds threadImageDays from THREAD_IMAGE_RETENTION_DAYS with default 90.
- `apps/api/src/permissions/catalog.ts` — adds system.thread-image.retention with access system.
- `apps/api/src/permissions/catalog.spec.ts` — NEW_KEY_SCOPES gains system.thread-image.retention any; every other entry stays.
- `apps/api/src/permissions/__snapshots__/role-matrix.json` — each role gains system.thread-image.retention with the same grant it has for system.approval.retention; every other entry stays.
- `apps/api/src/permissions/system-writer.decorator.spec.ts` — its processor table gains the ThreadImageRetentionProcessor row with system.thread-image.retention; every other row stays.
- `apps/api/src/fleet/threads/threads.module.ts` — registers ThreadImageRetentionProcessor.

**US-011**
- `apps/runner/src/thread/thread-job-run.ts` — readInput accepts the optional images array.
- `apps/runner/src/supervisor/assign-parser.ts` — validates initialMessage.images.
- `apps/runner/src/capabilities/nax-probe.ts` — advertises threadImages true.
- `apps/runner/src/capabilities/nax-probe.spec.ts` — its two deep-equal capability expectations (the blocks listing threadWeb true) gain threadImages true; every other key stays.
- `apps/runner/src/sync/http.ts` — adds getThreadImage.

**US-012**
- `apps/runner/src/thread/thread-job-run.ts` — adds ThreadHostDeps.threadImages and passes images from applyInput and startInitialTurn into runTurn, which prepares them and sends them or writes a refused turn.
- `apps/runner/src/daemon/daemon.ts` — wires threadImages to client.getThreadImage.

**US-013**
- `apps/web/composables/useApi.ts` — adds postRaw.
- `apps/web/i18n/locales/en.json` — adds fleet.threads.images keys and fleet.misfit.thread_images.
- `apps/web/i18n/locales/zh.json` — adds fleet.threads.images keys and fleet.misfit.thread_images.
- `apps/web/tests/i18n/fleet-locale-parity.spec.ts` — the fleet.misfit list in ENUMS gains thread_images; every other value stays.

**US-014**
- `apps/web/components/fleet/threads/ThreadComposer.vue` — embeds ThreadImageAttach behind canUploadImages, takes uploadPath, validates with a computed hasImages schema, and calls send with text and image ids.
- `apps/web/lib/thread-create.ts` — buildThreadMessageSchema takes hasImages and accepts an empty draft when it is true.
- `apps/web/lib/thread-controller.ts` — send takes imageIds and posts them when non-empty; the optimistic echo carries images as an empty array.
- `apps/web/pages/[project]/threads/[id].vue` — passes the project upload path and can('thread.image.upload') to the composer.
- `apps/web/pages/threads/[id].vue` — passes the workspace upload path and can('thread.workspace.image.upload') to the composer.
- `apps/web/tests/components/thread-composer.spec.ts` — its send-call expectations gain the second argument, an empty image id array; every other expectation stays.

**US-015**
- `apps/web/lib/thread-types.ts` — adds ChatMessageImage and the optional ChatMessageDto.images.
- `apps/web/components/fleet/threads/ThreadMessage.vue` — takes imageBasePath and renders the thumbnail row, the full-size dialog and the expired tile.
- `apps/web/components/fleet/threads/ThreadTimeline.vue` — takes imageBasePath and passes it to each ThreadMessage.
- `apps/web/pages/[project]/threads/[id].vue` — passes the project thread image base path to ThreadTimeline.
- `apps/web/pages/threads/[id].vue` — passes the workspace thread image base path to ThreadTimeline.

**US-016**
- `apps/web/lib/thread-create.ts` — firstMessageBody takes imageIds.
- `apps/web/pages/[project]/threads/new.vue` — renders ThreadImageAttach under the first message when can('thread.image.upload') and passes its ids.
- `apps/web/pages/threads/new.vue` — renders ThreadImageAttach under the first message when can('thread.workspace.image.upload') and passes its ids.

### Seams

- **US-005 send.** Its integration ACs enter at `POST /projects/:slug/threads/:id/messages` and assert the stored `ChatImage` attach fields and the `THREAD_INPUT` command payload's `images`. Every send fixture with images enrolls an enabled thread-capable runner advertising `threadImages: true`, so US-007's gate does not refuse it.
- **US-007 gate.** Its integration ACs enter at the same send route, at `PlacementService.placeJob`, and at a runner sync that triggers the thread scan, each with stored runner capabilities, proving `placementThreadOf` is used at all three sites. The fixtures always enroll at least one enabled thread-capable runner (with none, `threadServeMisfit` answers null).
- **US-009 runner route.** Its integration ACs enter at `GET /fleet/runner/jobs/:jobId/thread-images/:imageId` with a runner principal and an image attached through the US-005 send route.
- **US-012 job run.** Its ACs enter at the `THREAD_INPUT` command handler (`ThreadJobRun.command`) and at `ThreadJobRun.start` with an ASSIGN whose `initialMessage` has images, with a stubbed `threadImages.fetch` and a stub session, and assert the `send` arguments or the writer lines.
- **US-013 to US-016.** The web tests stub `$api` and assert the exact paths and bodies: the raw POST to the upload path; `POST .../messages` with `imageIds`; the `<img>` `src` under the image base path.

## Acceptance Criteria

### US-001

1. [unit] The API's `THREAD_IMAGE_LIMITS` deep-equals the `THREAD_IMAGE_LIMITS` exported by `@nathapp/fleet-protocol`.
2. [unit] The API's `THREAD_IMAGE_LIMITS` equals `{ maxImages: 10, maxImageBytes: 3932160, maxMessageBytes: 15728640, maxUnattachedPerUser: 20, mimeTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] }`.
3. [unit] `parseCapabilitiesCore` given an otherwise valid report with `threadImages: true` returns capabilities whose `threadImages` is `true`.
4. [unit] `parseCapabilitiesCore` given a valid report without `threadImages` returns capabilities with no `threadImages` property.
5. [unit] `parseCapabilitiesCore` given `threadImages: 'yes'` throws `CapabilityValidationError` naming `threadImages`.

Verification note: `bun run type-check` from the repo root compiles every `ThreadInputPayload`, `ThreadAssign` and `RunnerCapabilities` consumer with the new optional fields.

### US-002

1. [unit] `sniffImage` given bytes starting with `89 50 4E 47 0D 0A 1A 0A` answers `image/png`.
2. [unit] `sniffImage` given bytes starting with `FF D8 FF` answers `image/jpeg`.
3. [unit] `sniffImage` given bytes starting with `GIF87a` answers `image/gif`.
4. [unit] `sniffImage` given `RIFF`, four size bytes and `WEBP` answers `image/webp`.
5. [unit] `sniffImage` given an SVG document (`<svg xmlns=...`) answers null.
6. [unit] `sniffImage` given an empty buffer answers null.
7. [unit] `imageDimensions('image/png', bytes)` for a PNG whose IHDR declares 640 by 480 answers `{ width: 640, height: 480 }`.
8. [unit] `imageDimensions('image/gif', bytes)` for a GIF whose logical screen is 32 by 16 answers `{ width: 32, height: 16 }`.
9. [unit] `imageDimensions('image/webp', bytes)` for a `VP8X` WebP whose canvas is 300 by 200 answers `{ width: 300, height: 200 }`.
10. [unit] `imageDimensions('image/webp', bytes)` for a `VP8L` WebP of 5 by 7 answers `{ width: 5, height: 7 }`.
11. [unit] `imageDimensions('image/jpeg', bytes)` answers `{ width: null, height: null }`.
12. [unit] `imageDimensions('image/png', bytes)` given only the first 16 bytes of a PNG answers `{ width: null, height: null }`.

### US-003

1. [integration] `PrismaChatImageRepository.create` stores a row that `countUnattached(uploaderId)` then counts as 1.
2. [integration] `findAttachedForThread(threadId, imageId)` answers null for an image whose `attachedAt` is null.
3. [integration] `findAttachedForJob(jobId, imageId)` answers the image when it is attached to a message of the job's thread, and null when it is attached to a message of another thread.
4. [integration] `findExpirable(before, null, 200)` answers an attached image with `attachedAt` before `before` and `expiredAt` null, and leaves out one whose `expiredAt` is set.
5. [integration] `findExpirable(before, afterId, 200)` answers only rows whose `id` is greater than `afterId`, in `id` order.
6. [integration] `markExpired(id, at)` sets `expiredAt` to `at`.
7. [integration] `findStaleUnattached(before, null, 200)` answers an unattached image created before `before` and leaves out an attached one.
8. [integration] `findAttachedForThread(threadId, imageId)` answers the image when it is attached to a message of that thread.
9. [integration] `deleteIfUnattached(id)` on an unattached image answers true and removes the row; on an attached image it answers false and keeps the row.
10. [unit] The catalog entries for `thread.image.upload` and `thread.workspace.image.upload` have `approval.approvable` false.
11. [unit] The seeded `developer` role resolves `thread.image.upload` as granted, and the seeded `member` role resolves `thread.workspace.image.upload` as granted.
12. [integration] Migration `20261222091000_thread_image_upload_keys` on a `developer` role without the key appends `thread.image.upload` once, and running it again leaves the list unchanged.
13. [integration] The same migration leaves a `developer` role that holds `!thread.image.upload` unchanged.
14. [integration] The same migration appends `thread.workspace.image.upload` to a `member` role that lacks it.

### US-004

1. [integration] `POST /projects/:slug/thread-images` by a project member holding `thread.image.upload`, with a 1 KB PNG body and `Content-Type: image/png`, answers 201 with `mime: 'image/png'` and `sizeBytes` equal to the body length.
2. [integration] After that upload a `ChatImage` row exists whose `uploaderId` is the caller, `projectId` the project's id, `attachedAt` null and `sha256` the hex SHA-256 of the body.
3. [integration] `POST /thread-images` by a user holding `thread.workspace.image.upload` with a valid PNG answers 201 and stores a row whose `projectId` is null.
4. [integration] `POST /projects/:slug/thread-images` by a project member whose role lacks `thread.image.upload` (a viewer) answers 403, and by a developer answers 201.
5. [integration] An upload of 3,932,161 bytes answers 413 with message key `threads.imageTooLarge`.
6. [integration] An upload of SVG bytes sent with `Content-Type: image/png` answers 415 `threads.imageType`.
7. [integration] An empty body sent with `Content-Type: image/png` answers 415 `threads.imageType`.
8. [integration] After the refused uploads of AC5 to AC7 no `ChatImage` row exists for the caller and the artifact store holds no `thread-images/` object for them.
9. [integration] A caller holding 20 unattached images gets 429 `threads.imageQuota` on the next upload.
10. [integration] A caller whose 20 images are all attached may still upload (201).
11. [integration] A JPEG uploaded with `Content-Type: image/png` is stored with `mime: 'image/jpeg'`.
12. [unit] `ThreadImagesService.upload` whose `ChatImageRepository.create` rejects calls `ArtifactStore.delete` with the stored key and rethrows.
13. [integration] The permission contract over the booted app reports no `ungated-approvable-write` violation for the two upload routes.

### US-005

1. [integration] A send to `POST /projects/:slug/threads/:id/messages` with `text: 'see this'` and `imageIds` [A, B] (both uploaded by the sender in that project) answers 201, and A and B are then attached to the new message at `position` 0 and 1 with a non-null `attachedAt`.
2. [integration] That send's answered message has `images` listing A then B, each with `expired: false`.
3. [integration] A send with `imageIds` to a thread whose session is RUNNING on a runner advertising `threadImages` creates a `THREAD_INPUT` command whose payload `images` lists `{ id, mime, sha256, sizeBytes }` for A then B.
4. [integration] A send with `imageIds` and no live session creates a job whose `findThreadAssign` answers `initialMessage.images` listing A then B.
5. [integration] A send without `imageIds` creates a `THREAD_INPUT` payload with no `images` key.
6. [integration] A send with empty `text` and one valid image id answers 201.
7. [integration] A send with empty `text` and no `imageIds` answers 400 `threads.input`.
8. [integration] A resend with the same `clientMessageId` and different `imageIds` answers 200 with the first message and its first images, and the second set of images stays unattached.
9. [integration] A workspace send to `POST /threads/:id/messages` with an image uploaded through `POST /thread-images` answers 201 and attaches it.
10. [integration] `GET /projects/:slug/threads/:id/messages` answers a message without images with `images: []`.
11. [integration] The same list answers an image whose `expiredAt` is set with `expired: true`.


### US-006

1. [integration] A send with an image uploaded by another user answers 400 `threads.imageInvalid`.
2. [integration] A send with an image already attached to another message answers 400 `threads.imageInvalid`.
3. [integration] A send with an image whose `expiredAt` is set answers 400 `threads.imageInvalid`.
4. [integration] A project-thread send with an image uploaded through `POST /thread-images` (workspace, `projectId` null) answers 400 `threads.imageInvalid`.
5. [integration] A send with an unknown image id answers 400 `threads.imageInvalid`.
6. [integration] After any refused send of AC1 to AC5 the thread has no new message and no new command.
7. [integration] A send whose images total 15,728,641 bytes answers 400 `threads.imagesTooLarge`.
8. [integration] After that refusal none of the named images is attached.
9. [integration] A send with 11 image ids answers 400 `threads.input` with `reason: 'images'`.
10. [integration] A send with a duplicated image id answers 400 `threads.input` with `reason: 'images'`.
11. [integration] Two concurrent sends to two different threads of the sender that name the same image: exactly one answers 201 and the other answers 400 `threads.imageInvalid`.
12. [integration] A send into a thread of project B naming an image the same sender uploaded in project A answers 400 `threads.imageInvalid`.
13. [integration] A workspace-thread send naming an image the sender uploaded in a project answers 400 `threads.imageInvalid`.

### US-007

1. [unit] `threadCapabilityMisfit` for a SESSION thread with `images: true`, on a runner that serves its backend and has no `threadImages`, answers `'thread_images'`.
2. [unit] `threadCapabilityMisfit` for the same thread on a runner with `threadImages: true` answers null.
3. [unit] `threadCapabilityMisfit` for a SESSION thread without `images` on a runner with no `threadImages` answers null.
4. [unit] A new test asserts `THREAD_MISFIT_ORDER` equals `{ project_threads: 1, workspace_threads: 1, thread_modes: 2, thread_backend: 3, thread_images: 4, thread_write: 5 }`.
5. [unit] A thread whose backend no runner serves and which has `images: true` answers `'thread_backend'`, not `'thread_images'`.
6. [unit] `placementThreadOf` for a `ThreadAssign` whose `initialMessage.images` has one ref answers a `PlacementThread` with `images: true`, and for one without images answers no `images` property.
7. [unit] `MISFIT_REASONS` includes `thread_images`.
8. [integration] A send with images to a thread whose session is RUNNING on a runner without `threadImages` answers 409 `threads.imagesUnsupported`, and the thread has no new message and no new command.
9. [integration] A send with images and no live session, when the only enabled thread-capable runner lacks `threadImages`, answers 409 `threads.imagesUnsupported`.
10. [integration] A send without images to a thread whose session is RUNNING on a runner without `threadImages` answers 201 as today.
11. [integration] `PlacementService.placeJob` for a queued THREAD job whose initial message has images skips a runner without `threadImages` and assigns it to a runner with `threadImages: true`.
12. [integration] A runner sync from a runner without `threadImages`, with a queued THREAD job whose initial message has images, does not assign that job to it.

### US-008

1. [integration] `GET /projects/:slug/threads/:id/images/:imageId` for an attached image by a member holding `thread.read` answers 200 with the stored bytes and `Content-Type` equal to the stored `mime`.
2. [integration] The same response carries `X-Content-Type-Options: nosniff`, `Content-Disposition: inline` and `Cache-Control: private, max-age=86400`.
3. [integration] The same route with an image attached to a different thread answers 404 `threads.imageNotFound`.
4. [integration] The same route with an unattached image answers 404 `threads.imageNotFound`.
5. [integration] The same route with an expired image answers 410 `threads.imageExpired`.
6. [integration] The same route under another project's slug, for a thread of this project, answers what that project's message list route answers for the same thread id (404).
7. [integration] `GET /threads/:id/images/:imageId` for an image attached to the caller's own workspace thread answers 200 to a user holding `thread.workspace.read`.
8. [integration] The same workspace route for another user's workspace thread answers what the workspace message list answers for that thread (404).
9. [integration] The workspace route answers 403 to a user without `thread.workspace.read`.

### US-009

1. [integration] `GET /fleet/runner/jobs/:jobId/thread-images/:imageId?leaseEpoch=<current>` by the runner holding that RUNNING THREAD job, for an image attached to a message of the job's thread, answers 200 with the stored bytes as `application/octet-stream`.
2. [integration] The same request with a stale `leaseEpoch` answers 409.
3. [integration] The same request by a different runner answers 409.
4. [integration] The same request for a job in state COMPLETED answers 409.
5. [integration] The same request for a job that is not a THREAD job answers 404.
6. [integration] The same request for an image attached to another thread answers 404.
7. [integration] The same request for an expired image answers 410.
8. [integration] The route is refused (403) for a user principal.

### US-010

1. [unit] With `THREAD_IMAGE_RETENTION_DAYS` unset and `NODE_ENV` not `test`, the retention config's `threadImageDays` is 90; with `0` it is null.
2. [unit] `ThreadImageRetentionProcessor` carries the system-writer key `system.thread-image.retention`, and its cron expression is `45 5 * * *`.
3. [unit] A run with `threadImageDays` 90 deletes the stored object of an image attached 91 days ago and marks it expired.
4. [unit] The same run leaves an image attached 89 days ago untouched.
5. [unit] With `threadImageDays` null the attached pass deletes nothing.
6. [unit] The run deletes the row and then the object of an unattached image created 25 hours ago, and keeps one created 23 hours ago.
7. [unit] When `deleteIfUnattached` answers false for a stale image (it was attached meanwhile), the run does not delete its object.
8. [unit] When `ArtifactStore.delete` rejects for one attached image, that image is not marked expired and the next image in the batch is still processed.
9. [unit] When the first batch is full (200 rows), the next `findExpirable` call is made with `afterId` equal to the last id of that batch.
10. [unit] When `findExpirable` keeps answering full batches, the pass stops after 50 calls and logs one warning naming the pass.

### US-011

1. [unit] The `THREAD_INPUT` command handler given `{ messageId, text, images: [ref] }` with a well-formed ref answers `{ result: 'ok' }`.
2. [unit] The handler given an `images` entry whose `mime` is `image/svg+xml` answers `{ result: 'rejected', detail: 'invalid payload' }`.
3. [unit] The handler given 11 image refs answers `{ result: 'rejected', detail: 'invalid payload' }`.
4. [unit] The handler given an image ref whose `sha256` is not 64 lowercase hex characters answers `{ result: 'rejected', detail: 'invalid payload' }`.
5. [unit] The handler given empty `text` and one well-formed ref answers `{ result: 'ok' }`.
6. [unit] `parseAssign` given a SESSION thread whose `initialMessage.images` holds one well-formed ref answers a parsed ASSIGN whose `thread.initialMessage.images` equals that ref.
7. [unit] `parseAssign` given an `initialMessage.images` entry with `sizeBytes` 3,932,161 refuses the ASSIGN with detail `initialMessage`.
8. [unit] `NaxCapabilityProbe`'s report includes `threadImages: true`.
9. [unit] `ServerClient.getThreadImage({ jobId: 'j1', leaseEpoch: 2, imageId: 'i1' })` GETs `/fleet/runner/jobs/j1/thread-images/i1?leaseEpoch=2` with the runner bearer and answers the body bytes.
10. [unit] `ServerClient.getThreadImage` throws when the response status is 409.

### US-012

1. [unit] `prepareTurnImages` given two refs and a fetcher answering their bytes answers `{ ok: true }` with two attachments in ref order, each with `mimeType` equal to the ref's `mime` and `data` equal to the base64 of its bytes.
2. [unit] `prepareTurnImages` given a fetcher whose bytes hash differently from `ref.sha256` answers `{ ok: false, reason: 'An image did not match its checksum; resend the message.' }`.
3. [unit] `prepareTurnImages` given a fetcher that rejects answers `{ ok: false, reason: 'An image could not be fetched; resend the message.' }`.
4. [unit] A `THREAD_INPUT` with images on a run whose session answers `acceptsImages()` true calls `threadImages.fetch` with the job id, the lease epoch and each image id, then calls `session.send(text, { images })` with the two attachments.
5. [unit] A `THREAD_INPUT` without images calls `session.send(text)` with no second argument and never calls `threadImages.fetch`.
6. [unit] A `THREAD_INPUT` with images on a session whose `acceptsImages()` answers false never calls `threadImages.fetch` and never calls `session.send`.
7. [unit] In that case the writer receives a `turn_start` and then a `turn_end` with the same `turnId`, `status: 'errored'`, `costUsd: 0` and `error.message` `This model does not read images; pick a model that does or resend without them.`
8. [unit] A `THREAD_INPUT` with images on a session that has no `acceptsImages` method is refused the same way.
9. [unit] After a refused turn the run is still RUNNING, and a following `THREAD_INPUT` without images is accepted (`{ result: 'ok' }`) and calls `session.send`.
10. [unit] A `THREAD_INPUT` whose image fetch rejects writes a `turn_end` with `status: 'errored'` and `error.message` `An image could not be fetched; resend the message.`, and never calls `session.send`.
11. [unit] `ThreadJobRun.start` with an ASSIGN whose `initialMessage` has one image calls `session.send(text, { images })` with that image on the initial turn.
12. [unit] The writer receives `input_consumed` for the message before the refused turn's `turn_start`.

### US-013

1. [unit] `checkImageFile` given a `image/png` file of 1,000 bytes answers null.
2. [unit] `checkImageFile` given an `image/svg+xml` file answers `'type'`.
3. [unit] `checkImageFile` given an `image/png` file of 3,932,161 bytes answers `'tooLarge'`.
4. [unit] `uploadThreadImage(api, '/projects/p/thread-images', file)` calls `api.postRaw('/projects/p/thread-images', file, file.type)` and answers its `ThreadImageDto`.
5. [unit] `useApi().postRaw('/x', blob, 'image/png')` sends a POST to `/x` whose body is the blob and whose `Content-Type` is `image/png`.
6. [unit] `ThreadImageAttach` given a pasted PNG uploads it and then emits `update:images` with `['<returned id>']`.
7. [unit] `ThreadImageAttach` emits `busy` true while an upload is in flight and false after it settles.
8. [unit] `ThreadImageAttach` given an SVG file shows the `fleet.threads.images.refused.type` text and makes no upload call.
9. [unit] `ThreadImageAttach` holding 10 images refuses an 11th without an upload call.
10. [unit] Removing a chip in `ThreadImageAttach` emits `update:images` without that id.
11. [unit] An upload that fails shows the API error on its chip, and `update:images` never includes that file.
12. [unit] The en and zh locales both define `fleet.misfit.thread_images`.

### US-014

1. [unit] `ThreadComposer` with an attached image id `i1` and text `hi` calls `send('hi', ['i1'])` on Enter.
2. [unit] `ThreadComposer` with an attached image and empty text sends, calling `send('', ['i1'])`.
3. [unit] `buildThreadMessageSchema({ hasImages: false })` refuses an empty draft and `buildThreadMessageSchema({ hasImages: true })` accepts it.
4. [unit] `ThreadComposer` disables sending while `ThreadImageAttach` reports `busy` true.
5. [unit] After a successful send `ThreadComposer` clears the text and the attached images.
6. [unit] A paste event carrying an image file on the composer's textarea triggers an upload to the `uploadPath` prop.
7. [unit] The thread controller's `send('hi', ['i1'])` POSTs `{ text: 'hi', clientMessageId, imageIds: ['i1'] }` to the thread's messages path.
8. [unit] The thread controller's `send('hi')` POSTs a body with no `imageIds` key.
9. [unit] The thread controller's optimistic echo of a send has `images: []`.
10. [unit] The project thread page renders the composer with `uploadPath` `/projects/<slug>/thread-images`, and the workspace thread page with `/thread-images`.
11. [unit] `ThreadComposer` with `canUploadImages` false renders no attach button, and a paste carrying an image file makes no upload call.
12. [unit] The project thread page passes `canUploadImages` false to the composer when the viewer lacks `thread.image.upload`.

### US-015

1. [unit] `ThreadMessage` with `imageBasePath` `/projects/p/threads/t/images`, for a user message with images `[A, B]`, renders two `<img>` elements whose `src` are `/api/projects/p/threads/t/images/A` and `/api/projects/p/threads/t/images/B`, with `loading="lazy"`.
2. [unit] Clicking a thumbnail opens a dialog showing the same image's `src`.
3. [unit] An image with `expired: true` renders the `fleet.threads.images.expired` text and no `<img>`.
4. [unit] A message with `images: []` renders no thumbnail row.
5. [unit] `ThreadTimeline` passes its `imageBasePath` to each rendered `ThreadMessage`.
6. [unit] The project thread page renders `ThreadTimeline` with `imageBasePath` `/projects/<slug>/threads/<id>/images`, and the workspace thread page with `/threads/<id>/images`.

### US-016

1. [unit] `firstMessageBody('  ', [])` answers null.
2. [unit] `firstMessageBody('', ['i1'])` answers `{ text: '', clientMessageId, imageIds: ['i1'] }`.
3. [unit] `firstMessageBody('hi')` answers a body with no `imageIds` key.
4. [unit] The project new-thread page, after a successful create, POSTs the first message with the attached image ids to `/projects/<slug>/threads/<id>/messages`.
5. [unit] The workspace new-thread page renders `ThreadImageAttach` with upload path `/thread-images` and posts its ids with the first message.
6. [unit] The project new-thread page does not render `ThreadImageAttach` when the viewer lacks `thread.image.upload`.
