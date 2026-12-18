# Thread spec panel and one-approval flow start (feature 4)

Status: DRAFT, awaiting owner approval (2026-12-18); builder check done, owner rulings folded in

Feature 4 of the approved redesign `2026-12-17-thread-grow-in-place-design.md` (sections 6.2 and 6.5), narrowed by
the owner on 2026-12-18. Features 1 to 3 are merged (#672, #673, #674, fix #676).

## 1. Why

A PROJECT thread can now open worktrees and draft a spec in them (feature 3), but the owner cannot see the draft
until it is published, and starting the flow is still a REPO-thread-only route with one approval per repository.
The goal G2 of the redesign ("talk first, approve once") needs two things: the draft spec visible next to the chat,
and one approval that starts the work on every repository the conversation touched.

## 2. Goals

- **Visible draft.** As soon as a worktree of the thread has a spec, it is readable beside the chat, including after
  the session closed or while the runner is offline.
- **Ask about any part.** The owner can quote a section or acceptance criterion into the composer in one click.
- **One approval.** One card lists every repository, its feature, its own cost cap and the total, and approving it
  starts one flow per repository.
- **What you approve is what runs.** The card pins each repository's published commit; a newer publish makes the card
  stale.

## 3. Non-goals

- **Editing the spec in the panel** (owner ruling 2026-12-18: read-only plus Ask; Edit later). No path from the API
  writes into a runner worktree in this feature.
- A cost cap shared across flows (owner ruling: one cap per repository, shown on one card with the total).
- Changing the flow engine, its steps or its decision rules.
- WORKSPACE threads. REPO threads keep their current Start flow; the panel also shows their single worktree's spec.

## 4. Anti-goals

- A flow starts on a commit the owner did not approve.
- Money is spent without the one approval (publish stays free and ungated; flow start stays approval-gated).
- The panel shows a version as "approved" when a newer draft or publish exists without saying so.

## 5. Approaches considered

### 5.1 Where the panel reads the draft from

| Approach | Trade-off | Verdict |
|---|---|---|
| **Runner uploads changed `spec.md` at turn end; API keeps numbered versions** | New upload route and table; works offline, gives history for Changes, catches edits from any tool | **Chosen** |
| API asks the runner when the page opens | New API-to-runner request path; only while the runner is online; no history | Rejected |
| Push every draft to GitHub, read it from there | Pushes work in progress on every edit; noisy branch | Rejected |
| `write_doc` line carries the content | 64 KiB line limit; misses edits made with other tools in ask/full | Rejected |

### 5.2 Publish and approval order (owner ruling 2026-12-18: B)

| Approach | Trade-off | Verdict |
|---|---|---|
| A. Approve the draft hash, publish after, then start | Nothing reaches GitHub before approval; needs a new "wait for publish, then start" step with its own failures | Rejected |
| **B. Publish first (free), then one approval pinning each published commit** | Reuses the gated flow start and respec; `feat/<f>` exists on GitHub before approval | **Chosen** |

### 5.3 Cost cap (owner ruling 2026-12-18: per repository)

Each flow keeps its own `costCapUsd` (today's field); the card shows every cap and their total. A shared cross-flow
budget was rejected: new spend accounting for a case most bundles (single repo) never hit.

## 6. Design

### 6.1 Spec versions

- New table `ThreadSpecVersion`: `id`, `worktreeId` (FK `ThreadWorktree`, cascade), `version Int` (1.. per
  worktree), `content Text`, `sha256 String`, `bytes Int`, `jobId String?` (the turn's job), `createdAt`;
  `@@unique([worktreeId, version])`. A version is stored only when its hash differs from the worktree's latest.
- **Upload.** At the end of every turn (after the agent's turn finishes, before the runner reports it), the runner
  reads `<worktree>/.nax/features/<feature>/spec.md` for each worktree of the session, hashes it, and for each whose
  hash differs from the last one it sent in this session or that the API last acknowledged, calls a new runner route
  `POST /fleet/runner/jobs/:jobId/thread-spec-versions?leaseEpoch=<n>` with `{ repoId, sha256, content }`. Fenced like
  the other runner thread routes (threads enabled, lease, RUNNING THREAD SESSION job). Content over 256 KiB is not
  sent; the route answers `too_large` for a body that claims more, and the panel says the spec is too large to show.
  A missing file sends nothing. A failed upload is logged and retried at the next turn end; it never fails the turn.
- The API stores a new version only when `sha256` differs from the worktree's latest version (idempotent on retry).
- Capability `threadSpecVersions` on the runner; an older runner uploads nothing and the panel shows only the
  published spec (read through the forge contents API at `publishedSha`, the same reader the dispatch pre-check uses).
- REPO threads upload the same way (their single worktree).

### 6.2 Reading versions

- `GET /projects/:slug/threads/:id/worktrees/:repoId/spec-versions` lists `{ version, sha256, bytes, createdAt }`,
  newest first; `GET .../spec-versions/:version` answers the content. Same read permission as the thread.
- The thread DTO's worktree gains `specVersion: { latest: number | null, published: number | null }`, where
  `published` is the version whose `sha256` equals the hash of the spec at `publishedSha` (recorded when the
  `published` write line folds: the runner's publish already reads the committed file, so the `published` line gains
  the spec's `sha256`).

### 6.3 Publish first, then one approval

- **Two visible steps (owner ruling 2026-12-18).** While any included worktree has unpublished changes
  (`writtenPaths` not empty, or a latest version newer than the published one), the approval bar's button reads
  **"Publish specs"** and runs today's Publish for each such worktree (live into a running session, else a PUBLISH
  job; free and ungated). Once every included worktree is published, the same button reads **"Approve & start
  flow"** and creates the card. There is no background step that waits for a publish and then creates a card.
- **`koda_start_flow`** never publishes: when an included worktree is unpublished it refuses with
  `unpublished: <owner/name, ...>` and the descriptor tells the agent to ask the owner to publish from the spec panel.
- **The card** is one `ApprovalRequest` on a new route variant `rest:fleet-thread-flow.bundle` (key
  `fleet.flow.create`), created through `ApprovalRouteGate.run` like today's thread flow create. Its input pins, per
  repository: `repoId`, `feature`, `specPath`, `specSha` (the worktree's `publishedSha`), `costCapUsd` (default 10),
  and the shared `roles`. The card renders every repository, feature, cap and the total.
- **The card is the one approval (G2).** Today a thread flow needs two: the gated create, then each created flow
  opens its own `fleet.flow.start` ask (`FleetFlowsService.create` -> `askStart`, critical, human floor) unless a
  pre-approval tick covers it. The bundle request therefore uses key **`fleet.flow.start`** (critical, human floor:
  an agent can propose but never approve it), and its executor creates every flow **already approved**: a new create
  path that sets `approvalMode` to a new value `BUNDLE` and `approvalRequestId` to the bundle request, and does not
  call `askStart`. The approval policy evaluates the card's **total** cap.
- **Approving** runs that executor in one transaction. It re-reads each worktree and refuses the **whole** bundle
  (nothing is created) as `stale` when any worktree's `publishedSha` no longer equals its pinned `specSha`, or as
  `busy` when any repository already has a live flow for this thread. A refusal posts a thread note naming the
  repository and reason, and the owner starts again, which creates a new card.
- **One live flow per (thread, repository).** Today it is one per thread: `lockThreadEntry` refuses a second with
  `fleet.flows.threadBusy` and `findLiveForThread` (`take: 1`) feeds `respec`, which drops a publish for any other
  repository. The rule moves to the pair: `findLiveForThread(threadId, repoId)`, `threadBusy` per repository, and
  `respec` looks up the live flow of `event.repoId`. The web flows panel lists every live flow of the thread.
- **PROJECT threads** become eligible: `ThreadsService.lockForFlow` (`threads.service.ts:167`) stops refusing a
  PROJECT thread with `threads.notRepoThread` and takes the worktree's `repoId` explicitly (a PROJECT thread has no
  `repoId`), as `lockForFlowTransition` already does; `lockThreadEntry` resolves the worktree with that `repoId`.
  Every flow of a bundle uses the thread's `runnerId` as `pinnedRunnerId`, as today. One worktree is one feature, so
  each flow's `features` is the single `{ feature, specPath }` of its worktree. The single REPO-thread route keeps
  working unchanged for REPO threads.
- **Staleness is checked on the published commit only.** The stored versions drive the panel and its "draft newer
  than published" warning; they never gate the card. A thread on an old runner (no versions) can still start a
  bundle from its published specs.
- **`koda_start_flow` input** (assistant tool, PROJECT and REPO threads): `{ repos?: [{ repo, costCapUsd? }] }`;
  without `repos` it covers every worktree of the thread that has a spec. A `repo` that names no worktree of the
  thread is refused with a reason the agent can act on. It creates the same card. Permission and requester rules follow `koda_dispatch_job`. Its
  descriptor says to use it, not raw dispatch, to start work on a drafted spec.
- **Roles** default as today's REPO-thread Start flow does.

### 6.4 Spec panel (layout A, read-only)

```
| chat ...                     | [sandbox: feat/x v] Spec Changes Source Flow |
|                              | ! Open questions (amber)                     |
|                              | ## Acceptance criteria                       |
|                              |  AC-1 ...                          [Ask]     |
| [composer]                   | sandbox $10 | sandbox-b $10 | total $20      |
|                              |            [Approve & start flow]            |
```

- Shown when any worktree of the thread has a spec version or a published spec. Wide screens: a right-hand column
  beside chat; narrow screens: a full-screen sheet opened from a "Spec" button in the thread header.
- **Worktree switcher** when the thread has more than one worktree with a spec.
- **Spec**: rendered markdown of the latest version (existing sanitizer). **Source**: raw text. **Changes**: a diff
  between two chosen versions (default latest vs published). **Flow**: the thread's existing flows panel for that
  repository.
- **Ask** on each heading and each acceptance criterion line inserts a quoted block (`> AC-3: ...`) into the composer.
- **Open questions**: the `## Open Questions` section, if present, pinned at the top in amber.
- **Approval bar**: per repository, the feature, an editable cap (default 10), the total, and "Approve & start flow".
  The bar says when a draft is newer than the published spec ("v5 not published; starting will publish it") and when a
  pending card is stale.

## 7. Constraints

- Approval gating unchanged: flow start goes through `ApprovalRouteGate`; no new spend path.
- Runner memory: the upload reads one file per worktree at turn end; nothing is kept beyond the last hash per worktree.
- Old runners: no `threadSpecVersions` means no uploads; nothing else changes.
- Spec size: 256 KiB per version; versions are kept for the thread's life (cleanup feature later).
- Permissions: reading versions uses the thread's read rule; the bundle uses `fleet.flow.create`.

## 8. Calls made by the assistant (owner may override)

- Upload at turn end only for `.nax/features/<feature>/spec.md` of each worktree (not other docs).
- 256 KiB cap per version.
- Versions stored in the database (design 9: "storage of spec versions" left to the builder).
- "Open questions" read from a `## Open Questions` section.
- Roles default as today's Start flow; `koda_start_flow` permission and requester as `koda_dispatch_job`.
- Stale card: refused at approval execution, owner starts again (no in-place re-pin).
- Panel also serves REPO threads (one worktree); their old Start flow stays.

## 9. Left to the builder

- Story split and order (suggested: versions table + upload route + runner upload; read routes + DTO; PROJECT flow
  eligibility + bundle variant + executor; `koda_start_flow`; web panel tabs; Ask; approval bar; narrow sheet).
- Diff rendering library or a line diff of our own.
- Exact descriptor text for `koda_start_flow`.
