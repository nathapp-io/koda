# Mocks: visual drafts with comments, and design before development

Date: 2026-12-23.
Status: approved by the owner 2026-12-23 (build order 1, 2, 4, 5, 3). Sections 5.9, 6.3 and 7 were added after the builder check.
Amended 2026-12-23 while planning feature 1 (see "Planning amendments" below).

## 1. Intent

Talking about a screen in text is slow and lossy. A thread agent should be able to show what it means as an
HTML mock, people and agents should be able to answer by commenting on a spot in that mock, and the agent
should revise it in numbered versions until someone approves it.

The second half is the direction of development. Today everything koda hands to an implementer is text (spec,
PRD, acceptance criteria). Text pins down backend behaviour well and a screen badly, so UI work lands last and
needs the most rework. An approved mock must travel with the spec into the flow, so the screen is agreed
before code is written ("visualise first, then develop").

User rulings (2026-12-23):

| # | Ruling |
|:--|:--|
| M-1 | Mocks are for communication first; comments are required. |
| M-2 | Comments serve both people and agents: people discuss, and the open comments can be handed to the agent, which may also reply and resolve. Built so the agent loop ships first. |
| M-3 | Add a design-first direction: visualise first, then develop. |
| M-4 | Firmness is "asked at approval": starting a flow for a UI-changing spec with no approved mock shows a notice once and lets the person proceed. It is not a gate. |
| M-5 | A mock is shown live in a locked frame on koda's own domain (approach A in section 4). |
| M-6 | The PRD review step checks that every mock the spec names survives into the PRD (section 6.4). |
| M-7 | Live edit: a comment can go straight to the agent, which edits the mock in response (section 5.9). |
| M-8 | The work is broken into several specs (section 7). |
| M-9 | A mock keeps its sample data in one marked block, added with feature 5 (section 6.1a). Mocks ship with scripts on for now (section 5.4, "What the frame cannot stop"). |

Everything else in this document is Claude's call unless marked as a ruling.

### Planning amendments (2026-12-23)

Found while reading the tool executor for the `mocks-core` plan; both are Claude's calls.

- **WORKSPACE threads move to their own later feature (6).** The executor's tool scope is binary: a project
  tool in a WORKSPACE thread must name a project, and a workspace tool is refused in other threads. A
  project-less mock fits neither, so it needs an executor change of its own. Features 1 to 5 cover REPO and
  PROJECT threads. Where this document says "any thread kind" or describes `mock.workspace.*`, read it as
  feature 6. A workspace mock could never reach development anyway (6.1).
- **Publishing and editing a mock are not approval-gated.** They run directly once the caller holds
  `mock.create`, which is a non-approvable key like `thread.image.upload`. A gated write would put the HTML
  in an approval request and stop every revision for a click, which would also rule out live edit. The mock
  tools are offered to threads only, never through the MCP catalog.

### Build amendments (mock-comments, 2026-12-24)

Changed while building feature 2; all are Claude's calls. Sections 5.1, 5.2 and 5.5 below are updated to match.

- **Comment bodies are plain text, not Markdown.** A Markdown body can hold text the viewer does not show
  (HTML comments, link definitions, titles) while the agent reads the raw body. The person who presses Send
  must see exactly what the agent will read, so the viewer shows the body as written. Invisible and
  direction-control characters are removed when a comment is saved.
- **Two comment tools, not three.** The agent protocol allows 32 tools and REPO and PROJECT threads already
  offered 26. Resolving is folded into the reply tool. The thread now offers exactly 32; a later feature that
  needs an agent tool has to merge or retire one.
- **A sent comment can go back to unsent.** It does when its text is edited, when a person replies to it
  while it is open, when a person reopens it, or when the message that carried it was discarded or failed.
  An agent's reply or resolve never does this. Section 5.5 has the rules.
- **A send can wait for approval.** When the sender's message needs approval, the comments show as waiting
  and become sent when the message is delivered.
- **The assistant is its own author type.** `authorType` and `resolvedByType` can be `ASSISTANT`, the thread's
  assistant acting for a person; the id is that person's. A thread tool call runs with the requester's
  identity, so without it the assistant's reply would be shown as the person's and would return the comment to
  unsent.

### Build amendments (mock-approval-manage, 2026-12-24)

Decided while planning and building feature 3; all are Claude's calls.

- **Only approval is gated.** A policy on `mock.approve` holds an agent's approval for a person to confirm (a person's own approval takes effect at once); `mock.manage` takes no policy, because rename, archive and restore are reversible and delete is confirmed in the web. Both keys have an own-row form.
- **Seeded roles.** Every seeded role that may publish its own threads gets `mock.approve.own` and `mock.manage.own`; roles with `*` have both; the seeded Agent role gets neither.
- **No agent tool and no CLI command.** An agent that holds the key approves over the HTTP route; `koda_list_mocks` shows the approved version.
- **Approval survives archive.** It cannot be changed until the mock is restored.
- **An approved mock can be deleted.** The refusal for the approved mock of an unmerged feature arrives with feature 5.
- **Rename changes the title only.** The slug stays.
- **Delete removes rows first, then bytes.** The rows go in one audited transaction; the stored documents are removed afterwards, best-effort, with each failure logged.
- **Restore counts against the limit of 200 active mocks per thread.**
- **The project list is paged at 50**, newest change first, without versions.
- **`mock.manage` also deletes another author's comment**, softly, as the author's own delete does.
- **A withdrawal is tied to the version the person confirmed** (`?version=`, else 409 `mocks.approvalChanged`).
- **A request that could not run is refused before it is held** for approval.
- **A manager's delete of a comment is audited under `mock.manage`.**
- **Management lives in the viewer.** Rename, archive, restore and delete (5.7) are in the viewer's Manage menu; the project Mocks page lists only.

### Build amendments (mock-publish, 2026-12-24)

Decided while planning and building the first half of feature 5; all are Claude's calls unless marked otherwise.

- **Feature 5 is two plans.** `mock-publish` (6.1, this block) and then `mock-flow-checks` (6.1a, 6.2, 6.3 and target repositories).
- **The worktree records a digest, not a list.** The digest is over `<slug>\t<sha256>` lines sorted by slug, so re-approving identical bytes is not a change.
- **The set** is every ACTIVE mock of the thread with an approved, unexpired version, for every worktree of the thread; target repositories come with `mock-flow-checks`.
- **The runner fetches each file by id** over a lease-fenced route (`runner.mock.read`), checks its hash before writing anything, and never parses the mock.
- **The `published` line echoes the digest of the set the runner was sent,** with a skip reason beside it when that set was not committed; the API records only a digest it sent for that worktree, job and lease.
- **Skip `unsupported`:** the runner cannot write mocks, so no set was sent (recorded by the API).
- **Skip `fetch_failed`:** a file of the set could not be read from the API.
- **Skip `checksum_mismatch`:** a file did not have the recorded length and hash.
- **Skip `unsafe_path`:** the mocks directory or a target in it is not a real directory or file inside the worktree.
- **Skip `not_committed`:** the publish's commit does not hold every file of the set, as when the repository ignores `.nax/`.
- **Skip `too_many_paths`:** the changed paths with the mocks would not fit the `published` line.
- **Skip `write_failed`:** a filesystem error while writing the files.
- **A publish removes only its own thread's mocks (#772):** a committed file is this thread's when every commit that
  touched it since it was added names this thread alone on its `Koda-Thread:` lines. Any other committed mock is put back as committed and
  left out of the publish. Commits the agent made itself (no thread line, on no remote) do not count, so neither a mock
  nor a change they bring is published. This prevents accidents; it does not stop an agent that forges the line. A mock with the same file name as one in the set is still replaced.
- **When mocks cannot be written the publish still succeeds without them;** the mocks directory is then left out of the commit in every mode.
- **With no set sent, publish behaves exactly as before the feature.**
- **A skip never withholds Start** (ruling M-4): the bar shows a line, and for every known reason a secondary "Publish again".
- **A mock-only change is publishable,** also in a read-mode thread.
- **The committed check is presence in the commit,** not a byte comparison.
- **Compatibility:** the capability flag is `threadMocks` and the protocol version is unchanged; an older runner publishes without mocks.
- **The implementer can read the files** (the "Builder: confirm" question of 6.1, answered by reading nax 0.96.18, not by a run). A `.naxignore` entry for `.nax/` narrows nax's own scans, changed-file lists and review diffs (`utils/path-filters.ts`); it is not consulted by the file read tool, which refuses nax's config files and credentials but no other path under `.nax/` (`agents/nax-owned-writes.ts`, nax-agent `tools/read.ts`). An ACP backend reads with its own tools, which were not checked.
- **Open: the mock files are not in the PR reviewer's diff or required files** (what the nax source shows; read, not run). `nax bot review` leaves `.nax/` out of both, whatever `.naxignore` says (`utils/nax-owned-paths.ts`, `workflow/git.ts`). When the pull request changes one feature's `spec.md` (a thread publish does), the reviewer is given that spec as the intent, and the spec names the mock paths because the thread instructions now tell the agent to write them into each story. Whether the reviewer then opens the mock files has not been checked by a run.
- **Open: the REVIEW step takes no text input.** It runs `nax bot review <pr>`; the REVIEW step passes no text of its own; the paths reach the reviewer through the spec, in the case above. Whether the reviewer then opens the mock files has not been checked by a run.
- **Open: deleting the approved mock of a published, unmerged feature is not refused yet** (5.7).
- **Open: a mock can stay in the branch after its approval is withdrawn.** If a publish commits mocks but its result line never arrives (a cancel during the pull-request step, or a git error after the commit), and the approval is then withdrawn, no later publish sends a set, so the file stays until another mock is approved. Follow-up: remember that a set was ever sent to the worktree and send the empty set in that case.
- **Open: mocks are fetched one after another while the repository lock is held;** a slow API can make other publishes of the same repository answer busy. Follow-up: one overall deadline, or skip files whose bytes already match.
- **Open: the committed check is presence in the commit,** not a byte comparison.

### Build amendments (mock-flow-checks, 2026-12-24)

What was built for the second half of feature 5 (6.1 target repositories, 6.1a, 6.2 and 6.3); all are Claude's calls.

- **The `UI impact` value** is stored on the spec version and mirrored on the worktree; drafts from before this feature read as "line missing".
- **Only fenced code hides the line** (an indented code block or an HTML comment does not); a closing fence must be a bare fence line.
- **The value used at Start** is the published spec's.
- **The record.** A flow records `uiMockGap` and `uiMockGapAcked`; both thread start paths and the start tool record them, and nothing refuses a start.
- **The acknowledgement** is `ackNoMock: true` on the start body, sent when a person presses Start anyway.
- **A re-pin or a re-ask.** A flow's mock record is refreshed whenever the flow is re-pinned or sent back to approval on a republished spec; a flow that keeps running keeps its record.
- **The flow page line** is neutral ("Without a committed approved mock") in every state, because the API exposes no "ever started" fact.
- **The sentences** say "no approved mock is committed with it" (the design had "has no approved mock"), because the gap is about what is committed.
- **Target repositories** are edited from the viewer's Manage menu only, not the approve dialog.
- **The mock set is per worktree.** Ids of repositories that have no worktree in the thread are ignored, and the default applies when none of the chosen ones has one. (Changed 2026-12-24: a removed worktree keeps its say, see Open points.)
- **Narrowing** a mock removes its file from a repository at that repository's next publish.
- **A flow feature snapshots its mock paths** at creation only when the committed set is current.
- **The PRD review prompt** lists the paths under "Mocks committed on this branch:" with "(named in the spec)" or "(not named in the spec)" by a text match.
- **Prompt limits.** Spec stories are not parsed, at most 20 paths are listed, and the verdict instructions are never cut.
- **koda's own check** runs after the PRD review settles and its edits are applied, reads the PRD from the forge, and records the spec-named paths the PRD lacks.
- **The check is advisory.** It stops nothing, is not retried, and keeps the previous list when a later check fails.
- **The instructions** also ask for the `UI impact:` line near the top of the spec and for a mock's sample data in one `mock-data` block.
- **6.2 "Builder: confirm", by reading (nax 0.96.17, spec skills 0.5.1):** `nax spec lint` checks only its machine-extracted sections, story dependencies and story count, and has no rule that rejects or reads a `UI impact:` line; the spec-review skill has no such rule either. Neither was run on a spec carrying the line.
- **6.3 "Builder: confirm":** the API reads the PRD from the forge, at the head the flow builds from (the one the PRD-edit code uses).

Open points:

- For a running flow, "named in the spec" is judged against the latest published spec, not the flow's own.
- The check's forge read is awaited, so a slow forge can hold up other flows in the same tick.
- An empty missing-list does not say whether a check ran.
- The notice wording differs from the one the owner saw in the design.
- SETTLED 2026-12-24 (owner took the builder's recommendation). Before: when the only repository whose spec says
  `changes` (or the only named target) was removed, the default fell back to every live worktree, so a UI mock could be
  published to a repository whose spec says `none`, most often right after the first repository's pull request merged.
  Now a removed worktree keeps its say: its `changes` still counts when deciding whether any spec changes UI, and a
  list that names it is still a list. The mock no longer falls to the other repositories by that removal alone; it
  still reaches one that a person aims it at, or (with no list) one whose own spec says `changes`. The Manage menu
  offers "Target repositories" with a single open repository when the thread has a closed one, so a person can aim
  the mock there. Leaving `none` worktrees out of the fallback was not taken: a single-repository thread whose spec
  says `none` would silently lose its approved mock. A worktree that already received such a mock has the file
  removed at its next publish by a runner that writes mocks.
  Known gap, accepted: when the removed repository is opened again its old row is deleted and the new one declares
  nothing until its first draft arrives, so for that while a mock with no list falls to every live worktree again.
- The `UI impact` value also decides the default mock targets, so a line the parser reads as missing can widen where a
  mock goes.

### Build amendments (mock-live-edit, 2026-12-24)

What was built for feature 3 (section 5.9, ruling M-7); all are Claude's calls.

- **The switch** is per viewer and per mock and is remembered in the browser. It is offered only to someone who may
  comment and may send in the thread, on a mock and a thread that are not archived. It turns itself off when that stops
  being true, with a line saying the comments are saved if some were still waiting to be sent.
- **What a live send carries.** It uses the "Send to agent" route with `{ mine: true }`: the unsent comments the person
  wrote, and those they were the last person to reply to, edit or reopen. Two new columns on `MockComment` record that
  last person; only people are recorded, not agents.
- **What counts as a save:** a new comment, a reply to an open comment, an edit of an open top-level comment, or a
  reopen by the person. An edit of your own reply, and a reply to or edit of a resolved comment, send nothing.
- **Changed while being sent.** A comment a person edits, replies to or reopens while its send is in flight stays
  unsent and travels with the next send: the send marks a comment only if it has not changed since it was read. This
  holds for people only (see the open points). The send answers how many as `changed`, so the web reports the message
  as delivered rather than lost.
- **Nothing to send** answers success with zero sent, so the web can tell it from a refusal. Every other failure is
  shown as not sent, and the comments stay saved.
- **An open turn.** Comments saved while the thread has an open turn are held in the page and sent as one message when
  it ends. A send into a running turn is queued by the API in any case, which is the backstop when the page's view is
  stale.
- **Approval.** Nothing more is sent while a live send is held for approval, and the wait is tied to the comments that
  send covered. A rejected request leaves the status "waiting" until the switch is turned off, or the comments are sent
  another way, resolved or deleted.
- **Off and on again.** While a send made before the switch was turned off is unanswered, nothing new is sent.
- **The open-turn fact** is `MockDto.threadTurnOpen`; a list answer always carries `false`.
- **"Agent is working on this"** is derived in the web (sent, open, no agent or assistant reply since, turn open). It can
  overstate when the open turn is about something else.
- **"Follow latest"** is on by default while live edit is on. A new version is shown at once unless a composer is open,
  a reply or edit box has typed text or the focus, or an element is being picked. A step back made by hand is respected
  until a newer version arrives.
- **Scroll position** travels in two numbers-only frame messages (`scroll`, `restoreScroll`), rate-limited, restored
  once after a new document's `ready`, and only for a followed switch. A mock's script can forge its own position;
  nothing else uses the value. The sandbox, the content policy and the document builder are unchanged.
- **The agent instruction** for a message that lists mock comments: change what each asks, reply to it in one line, and
  resolve it when the change answers it.

Not built, or different from section 5.9:

- "Only the live editor's own comments are sent" is wider: a comment by someone else goes too when the editor was the
  last to reply to, edit or reopen it, and the editor's older unsent comments on the mock go along.
- The held comments are page memory only: a reload or leaving the page forgets that they were waiting. They stay saved
  and unsent.
- The viewer has no stop control of its own; a turn is stopped from the thread, as before.
- The cost beside the switch comes from the thread's own cost and cap fields, and is hidden while they cannot be read.

Open points:

- The web's API client has no request timeout: a send caught across an off and on of the switch that never answers
  blocks live sends, showing "Sending…", until the page is reloaded. The comments stay saved, and "Send to agent" still
  works unless the send is hung on the server.
- Turning the switch off and on, or reloading, forgets an approval wait. A person cannot reach this today, because a
  person's own send is not held.
- "Agent is working on this" also shows while the message is only queued, and during a turn about something else.
- If the live event stream stops for good, a held comment waits until a reload or a plain send.
- An agent principal that edits its own comment over the API while that comment is being sent can still have it marked
  sent with the older text.
- A duplicate delivery is still possible for an agent principal's overlapping held sends (true before this feature).
- Only the window's scroll position is kept, not that of a scrolling container inside the mock.
- A turn started from another surface is learned late by the viewer, so a live send may be queued behind it.
- A comment started at the instant a followed version is selected is anchored to the new version while its frame is
  still loading.

### Build amendments (mock-workspace-threads, 2026-12-24)

What was built for feature 6, mocks in WORKSPACE threads; all are Claude's calls.

- **Project id.** A workspace mock keeps its thread's home project id in `Mock.projectId`; the thread's kind decides who
  reaches it.
- **Keys.** Four new global keys `mock.workspace.read`, `.create`, `.comment` and `.manage` (none
  approvable), seeded on the global `member` role; there is no `mock.workspace.approve`.
- **Sending comments** requires both `mock.workspace.comment` and `thread.workspace.message.send`, and goes through the
  workspace message route's gate.
- **Audit.** Entries for a workspace mock carry no project id and use the workspace key, so no project's log shows them.
- **Tool scope `thread`.** A third scope: offered to every thread kind, no `project` argument, refused outside a thread;
  the six mock tools use it and pick their key from the thread's kind.
- **Routes** are under `threads/:id/mocks`, and the mock must belong to that thread or the answer is 404.
- **Web.** The workspace viewer is `/threads/:id/mocks/:mockId`; the workspace thread page shows mock cards and a
  "Mocks" block.
- **One viewer component**, `MockViewer.vue`, takes a `MockApi` that says where a mock lives and what it offers.

**Privacy.** Only the thread's creator reaches a workspace thread's mocks, comments and content. A key alone is never
enough, an admin's included. In a workspace thread, an agent's tools reach only that thread's mocks; a project thread's tools still reach its project's mocks by id, but never a workspace mock. Every project
surface (lists, the Mocks page, the ticket card, project mock routes, the project audit log) answers a workspace mock
as it answers a mock that does not exist.

Not built, or different from what the design said about workspace threads:

- The project id is not null: the thread is stored under its creator's home project, and the scope decides.
- Approval, target repositories, publishing to a repository and the flow checks are not available for workspace mocks:
  a workspace thread has no checkout.
- The thread page has no side panel, so its list is a block above the transcript, not a tab beside the spec.

Open points:

- A workspace comment send that is held for approval stores the mock's title and the comment text in the approval
  request, readable by whoever can decide global approval requests. Only an agent-created workspace thread can reach
  this, and typed workspace messages behave the same.
- `mock.workspace.create` is used only by tools; no route declares it.
- The mocks list on a thread page is not re-read while the live stream is down (project threads behave the same).
- Moving a workspace mock into a project is not built.
- The stored tool-call record of a workspace thread carries the home project id, and a publish or edit result there
  holds the mock's slug. It is read only to replay a call of the same job.
- A WORKSPACE thread is now offered 32 tools, the protocol's limit: another workspace tool needs one removed or the
  limit raised.
- The audit log records a workspace mock's writes by id, with the actor: a publish with its version and byte size, a
  comment added, edited, deleted, resolved or reopened with its length, a send with its comment count and message id, a
  rename, archive, restore or delete (the last with its number of versions). No entry has a project, title, slug or
  content, so whoever can read the global audit log learns that a private mock exists and its sizes, though nothing of
  what it says.

## 2. Goals, non-goals, anti-goals

Goals
- An agent in any thread kind (REPO, PROJECT, WORKSPACE) and on any backend (native, ACP) publishes a mock and
  later versions of it.
- A person opens the mock from the thread, sees it running, switches versions, and pins comments to elements.
- Comments have replies and a resolved state. Agents read, reply to and resolve them through tools.
- "Send to agent" turns the open comments into a thread turn; the agent answers with a new version.
- Live edit: with it on, each comment is sent as it is saved, and the viewer follows the agent to the new
  version.
- A version can be approved. The approved version is the one development follows.
- Mocks are managed: listed per project, renamed, archived, deleted. A mock made in a thread that has a ticket
  appears on that ticket.
- The approved mock is committed beside the spec when the thread publishes, the spec refers to it, and the
  implementer and the PR reviewer can read it (see Build amendments, mock-publish: open points).
- Starting a flow without an approved mock, for a spec that changes UI, is noticed and recorded.

Non-goals
- People authoring or uploading mocks by hand. Only agents create versions (a person asks an agent).
- Mock kinds other than one self-contained HTML file (no multi-file sites, images, PDFs, Figma imports).
- Mocks that load outside resources (fonts, images, scripts, APIs). Everything is inline.
- Comparing the built screen with the mock by rendering both. The reviewer reads code against the mock's HTML (see Build amendments, mock-publish: open points).
- A server-side or runner-side browser, and stored screenshots or thumbnails.
- Public or unauthenticated share links.
- koda CLI commands for mocks (follow-up; the agent tools cover agents).
- A hard gate on flows, and any automatic judgement by koda of whether a change "is UI" beyond what the spec
  declares (section 6.2).

Anti-goals (a failure even if it works)
- A mock that can act as the person viewing it: read koda cookies or storage, call the koda API, navigate the
  koda page, open windows, or submit forms.
- Mock bytes that a browser renders as a page when their URL is opened directly.
- Comment text or any other koda data readable by the mock's own script.
- Mock HTML travelling in a `FleetCommand` row or a stream line (the command channel stays small).
- The design-first notice turning into a block, or firing on backend-only work.
- A comment silently lost when a new version no longer has the element it was pinned to.

## 3. Constraints found in the code (main `acab9beee`)

- **Byte storage exists.** `ArtifactStore` (`put(key, stream, { maxBytes, expectedSha256 })`, `get`, `stat`,
  `delete`; `LocalDiskArtifactStore`) holds job bundles and thread images. `ChatImage` is the model of a row
  that outlives its bytes.
- **Versioning has a precedent.** `ThreadSpecVersion` stores numbered drafts per `ThreadWorktree`
  (`SPEC_VERSION_KEEP = 50`, 256 KiB cap), uploaded by the runner at the end of a turn
  (runner: `apps/runner/src/thread/thread-spec-upload.ts`; API: `runner-thread-spec-version.service.ts`).
- **Two kinds of agent tools.** Runner-side tools act on the worktree (`apps/runner/src/thread/tools`:
  `write_doc`, `delete_doc`, ...). Server-side `koda_*` tools are described in
  `apps/api/src/fleet/assistant/koda-tool-descriptors.ts`, proxied by the runner
  (`tools/koda-proxies.ts`, `ServerClient.callKodaTool`), executed on the API, and replay-safe by
  (`jobId`, `toolCallId`). They work in every thread kind and on ACP backends through the tool host.
- **`write_doc` is Markdown-only** and limited to `docs/` and `.nax/features/<feature>/`
  (`isAllowedThreadDocPath`). Nothing is committed until Publish.
- **Publish, then start.** `ThreadSpecApprovalBar.vue` drives two steps per worktree: Publish (a PUBLISH job
  on the runner commits the worktree's documents on `feat/<feature>`) and Start flow (the bundle route creates
  `FleetFlow` rows). The spec koda reads is always `.nax/features/<feature>/spec.md`.
- **A thread may carry a ticket** (`ChatThread.ticketId`, set once at create).
- **Served bytes are treated as hostile already.** The thread-images design names "served so that a browser
  could run it (SVG, sniffed HTML)" as an anti-goal. The web app reaches the API through the Nuxt proxy
  (`apps/web/server/api/[...].ts`) with httpOnly cookies, so anything under `/api/...` is same-origin with the
  session.
- **One hostname per deployment.** No headless browser in the API or runner
  images; Playwright exists only as a web dev dependency.
- **Permissions are keys** (`thread.*`, `thread.workspace.*`), with seeded roles as data. Write actions record
  actor type and id, and approval as its own fields (permission and approval redesign, 2026-10-18).
- **Live updates** are content-free events fanned out from an outbox (`live/live-event.ts`).

## 4. Approaches

The shaping choice is how a mock is shown and commented on without being able to act as the viewer.

- **A. Live mock in a locked frame (chosen, ruling M-5).** One self-contained HTML file in the artifact
  store. The web page fetches it as data and renders it in a sandboxed frame with scripts allowed and
  everything else denied, plus a content policy that forbids all network. A helper added at display time
  reports clicked elements for pinning. Works on one hostname; the mock stays interactive; pins attach to
  elements and can follow them across versions. Cost: no outside resources.
- B. Mocks on their own hostname. Outside resources become possible, at the cost of a second hostname,
  certificate and proxy rule on every deployment, for protection the locked frame already gives.
- C. Pictures only. The runner renders the mock to an image and people comment on the image. Nothing runnable
  reaches a browser, but interaction is lost and every runner needs a headless browser (memory the Mac hosts
  do not have to spare).

A second choice, Claude's call: **how the agent hands the HTML over.**

- **Server-side `koda_*` tool (chosen).** The agent calls `koda_publish_mock` with the HTML. Works in every
  thread kind including ones with no checkout, each version is a deliberate act, and koda decides which
  version reaches the repository.
- Runner-side file plus upload, like the spec. The agent writes `mocks/x.html` into the worktree and the
  runner uploads it at turn end. Needs no publish change, but only works where a worktree exists, and
  whatever is latest in the worktree gets committed whether or not it was approved.

## 5. Design, part 1: mocks and comments

### 5.1 Data

`Mock`

| Field | Notes |
|:--|:--|
| `id` | cuid |
| `projectId` | the thread's project; null for a mock made in a WORKSPACE thread (as `ChatImage.projectId`) (built differently: the home project's id is kept, see Build amendments, mock-workspace-threads) |
| `threadId` | the thread it was made in; kept when the thread is archived |
| `ticketId` | copied from the thread at create; null when the thread has none |
| `title` | 1..120 chars; editable |
| `slug` | derived from the title at create, unique per thread, never changed (it becomes a file name in 6.1) |
| `createdByType`, `createdById` | USER or AGENT, no foreign key (as on `ChatThread`) |
| `status` | ACTIVE or ARCHIVED |
| `latestVersion` | highest version number |
| `approvedVersionId` | nullable |
| `approvedByType`, `approvedById`, `approvedAt` | who approved the current approved version |
| `createdAt`, `updatedAt` | |

`MockVersion`

| Field | Notes |
|:--|:--|
| `id`, `mockId`, `version` | unique (`mockId`, `version`), starting at 1 |
| `storageKey` | `mocks/<mockId>/<version>` in `ArtifactStore` |
| `bytes`, `sha256` | as stored |
| `note` | the agent's one-line change note, 0..500 chars |
| `jobId`, `toolCallId` | the call that made it; unique together, so a replayed call returns the same version |
| `createdByType`, `createdById`, `createdAt` | |
| `expiredAt` | set when pruning removed the bytes |

`MockComment`

| Field | Notes |
|:--|:--|
| `id`, `mockId` | |
| `versionId` | the version it was written on |
| `parentId` | nullable; a reply points at a top-level comment (one level of replies) |
| `authorType`, `authorId` | USER, AGENT or ASSISTANT (the thread's assistant acting for a person; the id is that person's) |
| `body` | 1..4000 chars, plain text, shown as written (no Markdown); invisible and direction-control characters are removed on save |
| `anchor` | Json, nullable (a comment about the whole mock has none); section 5.5 |
| `resolvedAt`, `resolvedByType`, `resolvedById` | top-level comments only |
| `sentAt`, `sentMessageId` | set when "Send to agent" carried it into the thread; cleared when the comment returns to unsent (5.5) |
| `pendingSendId` | set while the send that carries it waits for approval |
| `sendSeq` | counts returns to unsent; part of the send's idempotency key, so unchanged text can be delivered again |
| `createdAt`, `editedAt`, `deletedAt` | soft delete keeps the reply chain readable |

Limits: 512 KiB per version (UTF-8 bytes); 50 versions kept per mock, oldest pruned first, the approved
version and any version that carries an unresolved comment are never pruned; 200 active mocks per thread.

### 5.2 Agent tools

Server-side `koda_*` tools, added to the descriptor set and offered in every thread kind:

| Tool | Does |
|:--|:--|
| `koda_publish_mock` | `{ title, html, mockId?, note? }`. No `mockId`: a new mock at version 1. With `mockId`: the next version of a mock in this thread. Answers `{ mockId, version, path }`. |
| `koda_edit_mock` | `{ mockId, edits: [{ oldText, newText }], note? }`. The next version, made by replacing text in the latest one. Each `oldText` must occur exactly once; if any edit does not apply, nothing is stored and the answer says which. Answers as `koda_publish_mock`. |
| `koda_list_mocks` | The thread's mocks: id, title, latest and approved version, open comment count. |
| `koda_get_mock` | `{ mockId, version? }`: the HTML of one version, fenced as data, so a later session can revise it. |
| `koda_list_mock_comments` | `{ mockId, open?, page?, commentId? }`: comments with id, version, author, anchor (the element name and its text), body, replies, resolved state. `commentId` reads one comment with all its replies. Fenced as data. |
| `koda_reply_mock_comment` | `{ commentId, body?, resolve? }`: reply, resolve, or both in one call. |

`koda_edit_mock` exists because a revision is usually small. Without it every change makes the model write
the whole file again, which is slow, costs the full output each time and lets untouched parts drift. Live
edit (5.9) depends on it. The instructions tell the agent to prefer it for a change to an existing mock.

`koda_publish_mock` and `koda_edit_mock` validate before storing: size, valid UTF-8, and that the text parses as an HTML document.
It does not try to strip scripts or outside references; the frame makes them harmless (5.4), and a rejected
publish for a stray `<link>` would cost a turn for nothing. The tool result does say when the document refers
to outside resources, as a fact the agent can act on.

A mock belongs to the thread it was made in. An agent in another thread cannot add versions to it.

The mock tools are scoped by the calling job's thread, not by a project argument. In a WORKSPACE thread the
catalog adds a `project` argument to project-scoped tools (`kodaToolDescriptorsFor`); the mock tools are
exempt from that, like `koda_my_projects`. A WORKSPACE-thread mock has no project, appears on no project page,
and is checked against the `mock.workspace.*` keys; a REPO or PROJECT thread's mock is checked against
`mock.*` in the thread's project. (A workspace mock does keep its home project's id; no project surface shows it. See
Build amendments, mock-workspace-threads.)

Thread instructions gain one short block (facts, not a workflow):
- a mock is one self-contained HTML file: inline CSS and scripts, no outside requests, images as data URIs;
- in a thread with repository access, read that repository's real styles and components first, so the mock
  shows something the codebase can build;
- put `data-mock-id="<short-name>"` on the elements a person would point at; comments are pinned to them;
- say in the mock where the data is invented;
- where the spec names a committed mock in a story, it says there that the mock's `data-mock-id` attributes are
  comment anchors and are left out of the code built from it (#762: a live flow copied them into the page);
- when the request changes what a person sees, a mock before the spec is the expected first step.

### 5.3 The thread and the viewer

In the transcript, a successful `koda_publish_mock` call renders as a mock card (title, version, the agent's
note, open comment count, approved mark) instead of a plain tool chip. The card opens the viewer.

The viewer is a page of its own (deep-linkable, so a ticket and a notification can point at it):

```
┌ Inbox row  v3 ▾   [Approved v2]     [Comment] [Approve v3] [Send 2 to agent] [...] ┐
├──────────────────────────────────────────────┬─────────────────────────────────────┤
│                                              │ Open (2)   Resolved (4)             │
│   mock, running in the locked frame          │ ① WK · v3 · avatar                  │
│          ①                                   │   "drop the avatar"                 │
│                        ②                     │   └ agent: "done in v4?"            │
│                                              │ ② ...                               │
│   width: [390] [768] [1280] [fit]            │ From earlier versions (1)           │
└──────────────────────────────────────────────┴─────────────────────────────────────┘
```

- Version switch shows any stored version; a pruned version shows that it existed.
- Width presets resize the frame, so responsive behaviour can be judged.
- "Comment" turns on comment mode: the next click in the mock picks an element instead of using it.
- "Send to agent" is offered when the thread is ACTIVE and there are open comments not yet sent.
- The viewer follows live events: a new version or comment appears without a reload.

### 5.4 The locked frame

The mock is model output, shaped by repository text and by people's messages. Treat it as hostile.

- **The bytes are never a page.** The content route answers `application/octet-stream` with
  `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`. Opening its URL downloads a file.
- **The web page fetches the text and renders it through `srcdoc`** in
  `<iframe sandbox="allow-scripts">` and nothing more: no `allow-same-origin` (the frame gets an opaque
  origin: no koda cookies, storage or same-origin requests), no `allow-top-navigation`, `allow-popups`,
  `allow-forms`, `allow-modals` or `allow-downloads`.
- **A content policy is placed ahead of the mock's own markup**, as the first element of the document:
  `default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:;
  media-src data:; form-action 'none'; base-uri 'none'`. That blocks ordinary requests (fetch, images, scripts, styles, sockets, forms). It does NOT remove all network contact: see "What the frame cannot stop" below. A later policy in
  the mock can only tighten it.
- **The helper** is koda's own inline script, added by the web page after the policy. It is the only bridge:
  `postMessage` in both directions. The page accepts messages only when `event.source` is that frame's
  window, and treats every field as untrusted data with type and length bounds.
- **Nothing private goes in.** The page sends the frame anchors and pin numbers, never comment text, authors
  or any other koda data. Comment bodies are rendered by the page, outside the frame.
- The mock's script shares the frame with the helper and can fake a helper message. The worst it gains is a
  wrong element offered as a comment target, which the person sees before saving.

**The embedding page adds one more layer** (added while building `mocks-core`): the web app sends
`Content-Security-Policy: frame-src 'none'` on its pages. The mock cannot change a rule of the page that embeds
it, so a script, a meta refresh or a clicked link cannot navigate the frame to an outside address. A small
koda script inside the frame cancels link clicks, so an ordinary link does not turn the frame into a browser
error page.

**What the frame cannot stop** (measured in Chromium, 2026-12-23): a mock can still make a browser contact an
outside host when a person opens it, and a hostname can carry a little data.
- With scripts: WebRTC (a STUN packet to an address the script picks). The `webrtc` policy directive had no
  effect.
- Without any script: `<link rel="preconnect">` opens a socket and `<link rel="dns-prefetch">` triggers a
  name lookup, in a normal browser profile. Turning scripts off does not close this by itself.

What is exposed is what the agent put into the mock and anything a viewer types into it; never koda's cookies,
storage or API. A read-mode thread agent has no web access, so this is a way out a manipulated agent would not
otherwise have. Closing it needs script-free rendering AND removal of link hints from the document; with
scripts on, removal does not help, because a script can add them back. Owner ruling (2026-12-23): ship with
scripts on for now. Script-free by default with a per-view "run scripts" switch, plus link-hint removal, is
later work and should come before mocks are used on projects whose repositories or tickets carry outside
content.

Reviewed 2026-12-24 (owner took the builder's recommendation): scripts stay on, and the switch is not built
now. A frame without `allow-scripts` runs no script at all, so it would also stop koda's own helper (comment
anchors and pins, the link-click guard) and the mock's own rendering of its sample data block (section 6.1a).
A script-free view would therefore show most mocks empty and could not be commented on, and people would
switch scripts on to use it, which closes nothing. The condition above stands unchanged: revisit before mocks
are used on a project whose repositories or tickets carry outside content. Options seen then: a script-free
snapshot that koda renders from the mock, or a same-origin script-free frame that the page reads from outside;
both need their own security review.

Firefox 146, Playwright WebKit and Safari 26.5 were checked on 2026-12-24: the frame has an opaque origin, a
request from inside it is refused and the embedding page is unreadable from it, as in Chromium. The WebRTC and
link-hint measurements above were not repeated in those browsers.


### 5.5 Comments and anchors

An anchor is `{ mockElementId?, selector, text, x, y, frameWidth }`:
- `mockElementId`: the nearest enclosing `data-mock-id`, when there is one;
- `selector`: a structural path to the clicked element, as a fallback;
- `text`: the element's visible text, cut to 80 chars (what a reader and the agent see: `avatar: "WK"`);
- `x`, `y`: the click position inside the element, as fractions;
- `frameWidth`: the frame width when the comment was made.

Pins are drawn by the helper inside the frame, as numbers only. On a version other than the one a comment was
written on, the helper resolves `mockElementId` first, then `selector`; a comment whose element is not found
moves to "From earlier versions" in the side list, unpinned, with a link to the version it was written on. It
stays open until someone resolves it.

Resolving is explicit: a person or an agent resolves a comment. Publishing a new version resolves nothing by
itself. The agent's instructions say to resolve the comments a version addresses and reply to the ones it
does not.

**Send to agent.** Posts one ordinary message into the mock's thread, sent by the person who pressed it,
through the existing send path and its permission: a short line plus the mock id, and the list of open unsent
comment ids with their anchors and bodies. It marks those comments sent. The agent's reply is a normal turn.

Each entry in the message is one line, `<n>. [<id>] v<version>, <label>, by "<author>" (<authorRef>): <body>`,
with later body lines indented. Replies are not copied in: an entry with replies ends with a line that gives
the count and says to read them with `koda_list_mock_comments` and the comment id. The whole message stays
under 30,000 bytes. Quote-like characters in names and labels are replaced, so a name or an element's text
cannot imitate the start of another entry.

A sent comment returns to unsent, and so is carried by the next Send, when:
- its text is edited;
- a person replies to it while it is open;
- a person reopens it after it was resolved;
- the message that carried it was discarded or failed before the agent read it.

An agent's reply or resolve does not return a comment to unsent, so the two sides cannot bounce a comment
between them: every new message needs a person to press Send. When the sender's message needs approval, the
comments show as waiting until it is delivered.
Agents that hold the keys can also read comments at any time with `koda_list_mock_comments`, without a send.

### 5.6 Approval

- Approve marks one version as the mock's approved version; approving another version replaces it; the mark
  can be withdrawn. Each change records actor type and id and writes an audit entry.
- Open comments do not block approval. The viewer shows their count on the confirm.
- Approval is a permission (5.8), not a principal type. Whether an agent may approve follows the keys and the
  approval policy an admin sets, as everywhere else in koda.
- A workspace mock cannot be approved (see Build amendments, mock-workspace-threads).

### 5.7 Management

- **Project page "Mocks":** all mocks of the project, with thread, ticket, latest and approved version, open
  comments, last change; filters for status and "has open comments"; rename, archive, restore, delete.
- **Ticket page:** a "Mocks" card lists the mocks whose `ticketId` is this ticket, linking to the viewer.
- **Thread:** the cards in the transcript, and a "Mocks" tab beside the spec panel listing the thread's mocks.
- Archive hides a mock from default lists and makes it read-only. Delete removes rows and bytes, asks for
  confirmation, and is refused while the mock is the approved mock of a published, unmerged feature (6.1).
- Archiving a thread leaves its mocks readable and commentable between people; "Send to agent" and new
  versions stop, because there is no session to receive them.
- Workspace mocks (no project) are listed on the workspace thread only. (They keep a home project id, and are listed in
  a block on the thread page, not a tab; see Build amendments, mock-workspace-threads.)

### 5.8 Permissions, audit, live events

New keys, with the workspace twins the thread keys have (`mock.workspace.*`; built without an approve twin, and with
owning the thread required besides the key, see Build amendments, mock-workspace-threads):

| Key | Allows | Proposed seeded roles |
|:--|:--|:--|
| `mock.read` | list, view, read comments | every role that has `thread.read` |
| `mock.create` | publish a mock or a version | every role that has `thread.message.send`, and the Agent role |
| `mock.comment` | comment, reply, resolve; edit and delete own comments | as `mock.create` |
| `mock.approve` | approve and withdraw approval | every role that has `thread.publish` |
| `mock.manage` | rename, archive, restore, delete, delete others' comments | project admin, and the thread's creator for its own mocks |

Agent tool calls are checked against the calling principal's keys, as other `koda_*` write tools are.
Audit entries: publish, approve, withdraw, archive, restore, delete. Live events (content-free): mock
created, version added, comment changed, approval changed.

### 5.9 Live edit (ruling M-7)

Batch sending stays the default: comment freely, then send. Live edit is a switch in the viewer for the
moments when a person wants to steer the mock comment by comment.

- **The switch** is per viewer and per mock, off by default, remembered in the browser. It is offered only to
  someone who may send a message in the thread, because every comment then starts a paid turn. Everyone else
  comments as before; their comments wait for a send.
- **With it on, saving a comment sends it.** The comment goes into the thread through the same path as "Send
  to agent" (one message, sent by the commenter, marked sent). Nothing new on the agent side.
- **While a turn is running, comments collect.** A thread holds at most five queued inputs
  (`THREAD_QUEUED_INPUT_LIMIT`), so live edit must not send one message per comment into a busy thread. The
  web app holds comments saved during a running turn and sends them as one message when the turn ends.
  Comments by other people in that window are not swept in; only the live editor's own comments are sent.
- **The viewer shows the work.** Each sent comment shows "Agent is working on this" while its turn runs, then
  the agent's reply. A new version raises a "v4 is ready" control; with "Follow latest" on (the default while
  live edit is on) the viewer switches to it, keeping scroll position and frame width.
- **The agent edits, it does not rewrite.** The instructions for a comment turn are: change what the comment
  asks with `koda_edit_mock`, reply to the comment in one line, resolve it if the change answers it.
- **Stopping** is the thread's existing stop. Turning the switch off sends nothing further; held comments
  stay as open, unsent comments.
- **Cost stays visible.** The viewer shows the thread's running cost beside the switch, as the thread does.

Not included: the agent changing the mock while the person watches keystroke by keystroke (a version is
still the unit of change), and two people live-editing one mock at once (the second person's comments wait
their turn in the thread queue like any other message).

## 6. Design, part 2: mock into development

### 6.1 The approved mock is committed beside the spec

When a worktree is published, the publish (a PUBLISH job or the live session) also writes, for each ACTIVE mock
of the thread that has an approved version, the approved HTML to `.nax/features/<feature>/mocks/<slug>.html`, and removes files in that
directory whose mock is no longer approved, archived or deleted. They are committed with the spec.

- The publish (a job's assignment, or a live session's command) names each mock by id, slug, version, sha256 and
  byte count; the runner fetches each by id over a runner-authenticated, lease-fenced route, as it fetches thread
  images. No HTML rides in the command row.
- The file is the mock as stored, without the policy and helper the web page adds for display.
- `ThreadWorktree` records a digest of the mock set it last published (see Build amendments), so the approval bar can tell "published" from
  "an approved mock changed since": approving a newer version makes the worktree unpublished again, exactly as
  a newer spec draft does.
- Which worktrees get a mock is decided at each publish, from the thread as it is then, so a mock approved
  before any worktree exists, or before a later worktree was opened, is still written when that worktree
  publishes. Opening a worktree writes nothing. A worktree's record of the published mock set starts empty.
- A thread with one worktree: every approved mock goes into it.
- A PROJECT thread with several worktrees (from `mock-flow-checks`; until then every worktree gets every mock):
  a mock goes into the worktrees it targets. `Mock.targetRepoIds`
  (a list, empty by default) stores the choice, editable from the viewer menu
  (see Build amendments, mock-flow-checks).
  While the list is empty the default applies: the worktrees whose spec says `UI impact: changes`, or every
  worktree when none says so. This keeps a web-screen mock off an unrelated backend repository's branch
  without anyone having to narrow it by hand.
- A WORKSPACE or checkout-less thread has nowhere to commit to. Its mocks stay conversation only.
- A flow that is already running keeps the files it started with.

The thread instructions tell the agent, when it writes the spec and approved mocks exist, to name the mock
path in each story it covers ("matches `.nax/features/<feature>/mocks/inbox-row.html`"). From there the
implementer and the PR reviewer read the file like any other file of the repository: no nax change, no new
prompt plumbing. The fleet REVIEW job's input states the mock paths of the feature as a fact.
(The REVIEW input is not built, and the files are not in the PR reviewer's diff: see Build amendments, mock-publish:
open points.)

Builder: confirm that a nax implementer session and the review job can read
`.nax/features/<feature>/mocks/*.html` (ignore files, context engine exclusions, the reviewer's file scope).
If either cannot, that is a finding to bring back, not something to work around quietly.
(Answered under Build amendments: the implementer can; the review job is a finding.)

### 6.1a The mock's sample data is one marked block (ruling M-9, 2026-12-23)

A mock invents its data. Scattered through markup, that data is useless to anyone but the eye. Kept in one
place, it also tells the implementer what the screen expects to receive.

- **Convention.** A mock keeps its sample data in one block,
  `<script type="application/json" id="mock-data">{ ... }</script>`, and its own script renders the screen
  from that block. The browser does not execute a JSON script block, so the frame's policy is unaffected, and
  the block counts toward the 512 KiB limit like the rest of the file.
- **States are data too.** Where the screen has loading, empty and error states, the block carries a named
  sample for each (for example `{ "states": { "default": {...}, "empty": {...}, "error": {...} } }`) and the
  mock offers a small switch between them. No request mocking library is involved: a service worker cannot
  register in the locked frame, and the frame blocks requests anyway.
- **Instruction line.** With this feature the thread instructions gain one sentence: keep the sample data in
  the `mock-data` block and render from it. Until then a mock without the block is still valid; nothing
  refuses it.
- **What the implementer may conclude.** The block is a sample, not a contract. It shows field names, nesting
  and realistic values for the screen. The spec is still what binds: where a story names the mock, it says
  whether the data comes from an existing API (name it) or a new one (the spec defines it; the block is its
  example). The PRD review (6.3) treats a mock path and its data block as one reference.
- **What koda does with it.** Nothing at publish time beyond storing the file. When the approved mock is
  committed (6.1), the file carries its block with it; no separate fixture file is written. Extracting the
  block into a test fixture is the implementer's choice.

Not included: validating the block against an API schema, generating types or fixtures from it, and any
request mocking (MSW or similar) inside a mock. Request mocking belongs to tests of the built screen, which is
the web app's own test set-up and outside this design.

### 6.2 Asked at approval (ruling M-4)

The spec declares its own UI impact with one line near the top: `UI impact: none` or `UI impact: changes`.
The thread instructions tell the agent to write it. koda reads it from the latest spec draft of the worktree.
(At Start the published spec's value counts: see Build amendments, mock-flow-checks.)

Parse rule: within the first 40 lines of the spec, outside code fences, the first line matching
`UI impact: none` or `UI impact: changes` (case-insensitive, surrounding whitespace and a leading `- ` or
`**` emphasis ignored). Anything else, including an unknown value, counts as "line missing". The value is
stored on the spec version when the draft is uploaded, so the bar and the default in 6.1 read a column, not
the text. Builder: confirm that `nax spec lint` and the spec-review skill accept this line in a spec; if
either rejects it, bring that back.
(Answered under Build amendments, mock-flow-checks.)

At Start flow, for each worktree in the bundle:

| Spec says | Approved mock committed | What the bar shows |
|:--|:--|:--|
| `none` | any | nothing |
| `changes` | yes | nothing |
| `changes` | no | "This spec changes UI, and no approved mock is committed with it." with **Start anyway** |
| line missing | yes | nothing |
| line missing | no | "This spec does not say whether it changes UI, and no approved mock is committed with it." with **Start anyway** |

- The notice is shown once per start, in the bar, as part of the existing start step. It never disables Start.
  (The single-flow start dialog shows it too: see Build amendments, mock-flow-checks.)
- (#765, 2026-12-24) A second notice, for the opposite miss: an approved mock is committed and the published
  spec does not name its path, so nothing points the implementer at it. The bar, the single-flow start dialog
  and the start tool's card say "An approved mock is committed, and the published spec does not name its path." with each
  path. It is said only: no acknowledgement, no changed button, nothing recorded on the flow, and Start is
  never disabled. koda works it out on the thread detail read only (the committed set against the published
  spec text, the same substring test as the PRD check in 6.3). The notice is not shown while the worktree has
  something to publish, since a newer draft may already name the path.
- The API does not refuse. The bundle route accepts an acknowledgement flag and records on each `FleetFlow`
  whether it started with a UI-changing (or undeclared) spec and no approved mock, so later analysis can see
  whether skipping the mock costs rework. (The single-flow route and the start tool record it too: see Build
  amendments, mock-flow-checks.)
- An agent that starts a flow through a tool gets the same sentence in the tool result, as a fact.

### 6.3 The mock survives into the PRD (ruling M-6)

The link from mock to implementer is text: the spec names a mock path in a story, and `nax plan` writes the
PRD from the spec. If the planner drops that reference, the implementer never opens the file and nobody
notices. The flow's PRD_REVIEW step already compares the PRD with the spec and can carry PRD edits
(feature `fleet-flow-prd-edits`), so the check lives there.

- The step's input states, as facts: the mock paths under `.nax/features/<feature>/mocks/` that are committed
  on the branch, and which stories of the spec name each one. (A text match says only whether the spec names
  each path: see Build amendments, mock-flow-checks.)
- The review reports a spec story that names a mock whose PRD story does not, and restores the reference as
  a PRD edit, the same way it restores any other content the planner lost. This is a fidelity finding, not a
  new kind of stop.
- A committed mock that no spec story names is reported as a minor: it may be intended (a mock of the
  overall direction), so it never stops the flow.
- koda also verifies it mechanically after the step: every mock path named in the spec text appears in the
  PRD text. A miss after the review's edits is recorded on the flow feature and shown on the flow page.
  Builder: confirm where the API can read the PRD text after PRD_REVIEW (the step's result, or the bundle);
  if it cannot, keep the review-side check and bring the mechanical one back as a finding.
  (Answered under Build amendments, mock-flow-checks.)

### 6.4 What this does not do

The reviewer compares code with the mock's HTML (see Build amendments, mock-publish: open points). Nothing renders the built screen and compares it with the
mock; that needs the built app running somewhere and is a later piece of work.

## 7. Build order: six features (ruling M-8; the sixth added while planning)

Each is one feature: its own spec, review, plan, run and PR. An earlier one is useful without the later ones.

| # | Feature | Contains | Needs |
|:--|:--|:--|:--|
| 1 | `mocks-core` | `Mock` and `MockVersion`, the `mock.read` and `mock.create` keys, `koda_publish_mock`, `koda_edit_mock`, `koda_list_mocks`, `koda_get_mock`, the content route, the locked frame, the viewer with version switch and width presets, the thread card and Mocks tab, live events, the instruction block (5.1 to 5.4, parts of 5.8) | none |
| 2 | `mock-comments` | `MockComment`, the helper and anchors, pins, the side list, replies and resolve, carry-over between versions, the three comment tools, "Send to agent", `mock.comment` (5.5) | 1 |
| 3 | `mock-live-edit` | the live switch, send on save, holding comments during a turn, working state, follow latest (5.9) | 2 |
| 4 | `mock-approval-manage` | approve and withdraw, the project Mocks page, the ticket card, rename, archive, restore, delete, pruning, audit entries, `mock.approve` and `mock.manage` (5.6, 5.7) | 1 |
| 5 | `mock-into-development` | publish writes approved mocks, target worktrees, the `UI impact:` line, the start notice and its record, the REVIEW input, the PRD survival check, the `mock-data` block convention and its instruction sentence (section 6) | 4 |

| 6 | `mock-workspace-threads` | mocks in WORKSPACE threads: a thread-scoped tool scope in the executor, the `mock.workspace.*` keys, the workspace routes and viewer | 2 |

Order: 1, 2, 3 give the conversation loop; 4 and 5 give the design-first direction. 4 does not need 2 or 3,
so after 1 the two lines can go in either order. Chosen (owner, 2026-12-23): 1, 2, 4, 5, 3 (6 last, added by the planning amendment), which reaches "visualise first,
then develop" before the convenience of live edit.

## 8. Left to the builder

- Route shapes and the project/workspace routing of the new endpoints, following the thread-images routes.
- How the mock card is derived in the transcript (from the tool call's stored result, or a message kind).
- The exact helper protocol, the selector algorithm, and how pins track scrolling and resizing.
- Whether `Mock.slug` needs a suffix rule beyond "unique per thread".
- Prune scheduling (reuse the retention sweep that handles thread images).
- i18n keys, empty states, and the mobile layout of the viewer (side list becomes a sheet).
- Whether the tool-call route's body limit needs raising for a 512 KiB document inside JSON.

## 9. Prior art considered

From memory of these products, not re-read for this document:
- Claude artifacts and v0: a model writes a self-contained page shown in an isolated frame, with versions.
  Taken: the single-file rule, versions as the unit of revision.
- Figma and Vercel preview comments: comments pinned to a spot, a side list, resolve, and "comment mode" as a
  toggle so the design stays usable. Taken: all four. Vercel anchors to DOM elements rather than pixels, which
  is why its pins survive a redeploy; taken as `data-mock-id` first, selector second.
- Not taken: free-floating pixel pins (they break on resize), and public share links.
