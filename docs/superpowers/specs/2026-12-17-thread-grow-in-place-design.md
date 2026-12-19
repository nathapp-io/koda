# Thread redesign: grow in place, one approval, responsive sessions

Status: APPROVED by the owner 2026-12-17

## 1. Why

On 2026-12-16 the owner asked a PROJECT thread on koda-prod (v0.5.13, runner-prod, native `openai/gpt-6.3-astra`)
to "bundle tickets into one nax run". The conversation (screenshots `koda-jobflow-01..04`) went wrong in four ways:

1. The agent proposed a `RUN` with `koda_dispatch_job`. Nothing told it that RUN needs a committed
   `.nax/features/<f>/prd.json`, so the approved job failed at checkout (`no prd.json at ref`, $0).
2. The thread never heard that the job failed. The only note it gets is the dispatch outcome ("approved and done:
   ... ASSIGNED", `request-outcome-note.ts`). The owner had to ask.
3. Told to "proceed jobflow", the agent knew the steps but could not take them: a PROJECT thread is read-only
   (`thread-input.ts:79`), flows start only from a REPO thread with a published spec (API: `fleet-flows.service.ts:318-329` via
   `repoThreadFields`; web: `apps/web/lib/fleet-flow-start.ts`), and no
   assistant tool starts a flow. It told the owner to create the spec file on GitHub by hand.
4. The thread page is a `max-w-5xl` column with its own `max-h-[58dvh]` transcript scroller (double scrollbar), and
   the native scrollbar is white in dark mode (no `color-scheme` in `globals.css`).

The owner's verdict: the thread model is too strict to be useful, and threads feel unresponsive.

Measured on koda-prod (all 7 THREAD jobs ever): queue wait was 0 s in 6 of 7; one job waited **648 s** on 12-14
because two *idle* sessions held both thread slots (`threadCapacity` 2) until their 15-minute idle timeout.
Assign-to-running is 2-5 s. Turn duration and time-to-first-token are recorded nowhere.

## 2. Goals

- **G1 One thread, start to PR.** A conversation that starts at the project level can grow into repo work (spec,
  flow, PR) in the same thread, without choosing a repo and feature up front.
- **G2 Talk first, approve once.** The agent discusses or asks spec questions when needed, drafts the spec visibly,
  and the owner approves the spec and the spend in one step. After that the flow runs unattended and only comes
  back for decisions only the owner can make, or when the cap runs out.
- **G3 The agent knows the pipeline and reports outcomes.** It never proposes a job that cannot succeed, and it
  hears and reports every job and flow outcome it started.
- **G4 Responsive.** An idle session never makes another thread wait. Turn timings are recorded so "slow" can be
  answered with numbers.
- **G5 Readable.** The draft spec is a rendered document next to the chat; the page uses the full width with one
  scrollbar and a themed dark scrollbar.

## 3. Non-goals

- Moving ACP or nax onto the API host, or removing the runner. The runner stays the execution host (it holds git
  credentials, the logged-in ACP CLIs and bash; the API container holds the database and secrets).
- Native chat run by the API itself. A possible later "talk-only" fast path, not part of this work.
- Changing the flow engine's steps (SPEC_REVIEW -> PLAN -> PRD_REVIEW -> RUN -> REVIEW -> RULE -> FIX) or its
  decision rules.
- WORKSPACE threads: unchanged except where shared code forces a touch.

## 4. Anti-goals (would be a failure even if it works)

- The agent can spend money without the owner's one approval (dispatch, flow start and requeue stay gated).
- Two places to follow for one piece of work (a child thread the owner must open to see progress).
- An idle browser tab blocking someone else's thread.
- A spec that reaches PLAN without the owner having seen the version that was approved.

## 5. Approaches considered

| Approach | Trade-off | Verdict |
|---|---|---|
| **1. Grow in place** — a thread owns 0..n worktrees, opened by the agent when needed | One conversation; agent can lint the spec against real code. Biggest change: Plan/Run/Publish/Discard and prune assume one repo per thread. | **Chosen by the owner** |
| 2. Spawn child REPO threads | Reuses everything; but splits the conversation into two threads and two agent sessions | Rejected (anti-goal: two places) |
| 3. API commits the spec via the GitHub App, no worktree | Smallest; but no writable tree to check the spec, GitHub-App-only, no workspace for later work | Rejected; fallback if time-boxed |

Also rejected at the architecture level: removing the runner (agents with bash and git credentials would share the
API container with the DB and secrets; ACP CLIs are logged in on the host) and API-native chat (second agent loop,
native backend only).

## 6. Design

### 6.1 Thread model: kind becomes where it starts, not what it may do

- A thread starts as PROJECT (no worktree) or REPO (one worktree opened on the first turn, as today). Both may hold
  **0..n worktrees**, at most one per repo of the project, each on `feat/<feature>` from the repo's default branch
  (or a given base).
- A worktree is opened by the agent with a new tool, `koda_open_worktree(repo, feature, baseRef?)`. Opening is
  free (no approval): it is local disk on the runner and spends nothing.
- With a worktree open, the thread may write inside it. The existing modes still apply per thread: `read` (no
  writes), `ask` (each write asks), `full`. **Owner ruling:** a PROJECT thread may now use ask/full; the existing
  permission keys `thread.mode.ask` / `thread.mode.full` decide who may switch.
- Runner disk layout keeps today's shared store and moves worktrees under the thread:
  `workspace/<owner>/<repo>.git` (shared, unchanged) and `threads/<threadId>/worktrees/<repo>/` (one per opened
  repo). The read-only project-code mirrors stay for repos without a worktree.
- Everything that today reads "the" repo of a thread (`repoThreadFields`, Plan, Run, Publish, Discard, stale banner,
  prune, move, PR status) is generalised to "the worktree for repo X". A REPO thread is the one-worktree case.

### 6.2 Conversation to approval

1. **Discuss when needed.** If the request leaves open something that changes what gets built, the agent asks
   first, one question at a time. The owner can say "let's discuss first" at any time; it stays in discussion until
   told to draft. Project threads get the brainstorming and spec-writing skills by default (today every thread
   on koda-prod has `skills: []`), so the agent follows the same process used by hand.
2. **Draft visibly.** The agent writes the spec into the worktree (`.nax/features/<f>/spec.md`), runs
   `nax spec lint`, and the spec panel (6.5) shows it. Each agent or owner edit is a new version. Nothing is
   committed or pushed and nothing is spent yet.
3. **One approval.** "Approve & start flow" in the spec panel (or the agent's new `koda_start_flow` tool, which
   proposes the same thing) creates one approval covering: the spec version shown, the feature list, the cost
   cap, and the flow. On approval koda publishes the spec (commit + push of `feat/<f>`, today's publish path) and
   creates the flow from the thread (today's `POST /projects/:slug/threads/:id/flows`, now allowed for a thread
   with a published worktree, not only REPO threads; the gates to widen are `fleet-flows.service.ts:318-329` and
   web `flowStartState`).
   - The approval reuses `ApprovalRequest` (a new variant on the flow-start route gate); the spec-panel button and
     `koda_start_flow` create the same request. It pins each feature's spec **content hash** and the cap. An edit
     to any pinned spec after the request is created marks it stale and it must be approved again (anti-goal 4).
4. **Multi-repo.** One feature per repo. `FleetFlow` is keyed to one `repoId` (`schema.prisma:1597`), so a bundle
   that spans repos becomes **one flow per repo**, all created by the one approval (one card listing every repo,
   feature and the shared cap). No cross-flow dependency in this work; features inside one repo keep `dependsOn`.
5. **Later questions return to the thread.** When the flow reaches `WAITING_ANSWER`, the question is posted into
   the originating thread and the agent relays it; the owner's answer in the thread is recorded through the
   existing `POST /projects/:slug/flows/:flowId/answers`, and the flow resumes.
6. **Default cost cap $10** for a new thread (today `maxCostUsd ?? 5` in `thread-input.ts`); the flow approval
   shows its own cap, defaulting to $10 as well.

### 6.3 The agent knows the pipeline

- `koda_dispatch_job` description states the order: a spec must be committed before PLAN, a PRD before RUN; and
  that a bundle of tickets should go through the flow (`koda_start_flow`), not raw dispatch.
- **Pre-check before approval:** the tool refuses, with a reason the agent can act on, a RUN whose ref has no
  `.nax/features/<f>/prd.json`, or a PLAN whose `planFrom` does not exist at the ref. The check runs before an
  approval card is created, so the owner never approves a job that cannot start.
- Where (assistant's call): the API checks through the repo host's contents API with the GitHub App token it
  already mints (no runner round trip). If the check itself cannot run (host error), the card is still created and
  says "not pre-checked"; the runner's checkout check stays as the backstop.

### 6.4 Job and flow outcomes come back

- When a job started from a thread (dispatch, requeue, flow step) reaches a terminal state, a system note is posted
  to that thread: command, feature, state, reason, cost, PR link. Flow step changes and `WAITING_ANSWER` /
  `COMPLETED` / `STOPPED` are posted the same way.
- **Owner ruling (option C):** routine progress (a step started or passed, a job assigned) is a plain system note
  and starts no agent turn. An agent turn is started, reopening the session if it is closed, only for:
  a job or flow step that **failed, crashed or was cancelled**; a flow **question for the owner** (`WAITING_ANSWER`);
  and flow **completion** (with the PR link). That turn is billed to the thread's cost cap like any other turn and
  needs no separate approval. If the thread's cap is exhausted, the note is posted and no turn starts.

### 6.5 Spec panel (owner chose layout A)

Mockup: `.superpowers/brainstorm/71393-1797484479/content/spec-view-layout.html`, option A.

- Wide screen: chat on the left, spec panel on the right, both visible. Narrow screen: the panel becomes a
  full-screen sheet opened from a "Spec" button in the thread header.
- Tabs: **Spec** (rendered markdown), **Changes** (diff between versions), **Source** (raw file), **Flow** (step
  progress after approval).
- **Ask** on any section or acceptance criterion quotes it into the composer.
- **Edit** uses the existing `MarkdownEditor` (Write / Preview); the owner's edit becomes the next version and the
  agent sees it on its next turn.
- **Open questions** (from the discussion or spec review) are pinned at the top in amber.
- **Approval bar**: repo(s), feature count, cost cap, flow steps, "Approve & start flow".
- One panel per worktree feature; a multi-repo bundle shows a feature switcher.

### 6.6 Responsiveness

- **A slot counts a running turn, not an open session.** An idle session releases its slot at once (it may keep
  its process warm while capacity allows, but a queued thread always wins); the next message resumes it
  (`resume` already exists; measured 2-5 s). Today's `releaseIdleThread` (#652) only frees the single oldest idle
  session under pressure; this replaces "slot = session" with "slot = turn".
- Semantics (assistant's call): placement counts only sessions with a turn running or starting. Idle sessions
  stay warm while the runner is under capacity and are closed immediately (oldest idle first, as many as needed)
  the moment a queued thread would otherwise wait. The worktree belongs to the thread, not the session: it
  survives a session close. Whether a resumed session reuses the job/lease or starts a new THREAD job is left to
  the builder; the measured cost of a resume (2-5 s) is the budget.
- Raise runner-prod's `threadCapacity` from 2 once slots count turns (value is an admin setting; builder proposes).
- **Record turn timings** per turn: turn started, first text, ended (and queue wait for the job). Shown in the
  thread's Costs/details area and queryable for latency analysis.
- Show an immediate "starting agent" state when a message needs a session start.

### 6.7 Thread page layout

- Remove the `max-w-5xl` cap on both thread pages (`pages/[project]/threads/[id].vue`, `pages/threads/[id].vue`);
  the page uses the full width, split with the spec panel when one is open.
- The transcript fills the viewport height; one scrollbar for the conversation, not a nested `58dvh` box inside a
  scrolling page.
- `color-scheme: dark` under `.dark` and a thin themed scrollbar (`globals.css`).

### 6.8 Worktree cleanup (owner approved 2026-12-17)

Today the runner prunes only archived threads (daily, `thread-prune.ts`, even with unpublished edits), skill caches
unused for 30 days and project-code mirrors after 14 days. Threads that are never archived keep their worktree
forever. With 0..n worktrees per thread:

1. **Feature done -> worktree removed.** When a worktree's feature PR is merged or closed (and its flow, if any, has
   ended), the runner removes that worktree and the local `feat/<f>` branch. The thread stays; opening the worktree
   again starts fresh.
2. **Archive removes all of a thread's worktrees** (as today), but archive first warns when any worktree has
   unpublished changes ("pulse: 3 files not published"): publish, discard, or archive anyway.
3. **Idle and clean -> removed after 14 days** untouched (same TTL as the mirrors). Reopening costs seconds, loses
   nothing.
4. **Unpublished work is never deleted automatically.** An idle worktree with local changes is kept; the thread shows
   a "draft not published" banner with Publish and Discard. Only the owner (or a confirmed archive) removes it.
   - "Unpublished" means what `git status` shows: tracked changes and untracked files. **Gitignored files do not
     count** (#702 R-L6): a clean, pushed worktree whose only local files are ignored (build output, `node_modules`,
     scratch under an ignored path) is removed with them. Thread worktrees hold specs and docs, which are tracked or
     untracked, never ignored; anything that must survive belongs in a tracked or untracked path.
   - A worktree directory its clone no longer registers (the clone was wiped or re-cloned) is kept with its
     `thread.json` entry and never reported removed (#702 R-L1). The next session's prepare moves it aside as the
     hidden sibling `.<name>.orphaned-<ms>` instead of deleting it. Orphan copies are not pruned on their own: they
     stay (and count toward the runner's disk usage) until the archive prune removes the thread's whole directory.
     That is deliberate: they exist only because a clone was wiped under unpublished work. An empty directory or a
     stray file at the worktree path is a failed add's leftover and is removed as before.
5. **Shared store hygiene:** `git worktree prune` after removals and a periodic `git gc` on
   `workspace/<owner>/<repo>.git`.
6. **Disk visibility:** the runner reports worktree disk usage; the runner page shows it with a warning threshold
   (builder picks the value).

Out of scope: deleting remote `feat/<f>` branches (the repo's "delete branch on merge" setting covers it).

## 7. Constraints

- Approvals: dispatch, requeue, flow start and pre-approval stay human-gated (`ApprovalRouteGate`); no new path
  spends money without one approval.
- Permissions follow koda's configurable keys; new tools and routes get keys like their neighbours.
- Runner memory budget on the owner's Mac (koda-prod runner shares the host); idle processes must not grow without
  bound.
- Old runners: a runner without the new capability keeps the current behaviour; placement reports a misfit rather
  than failing silently (existing capability pattern).
- Data migration: existing REPO threads map to one worktree (DB migration). On disk the runner moves a thread's
  worktree lazily, only when no session of that thread is open, at the next session start; a `git worktree move`
  keeps uncommitted edits. Never re-create over a worktree with local changes.

## 8. Calls made by the assistant (owner may override)

- Opening a worktree needs no approval (no spend).
- Brainstorming and spec-writing skills attached to project threads by default.
- One feature per repo in a multi-repo bundle.
- Runner disk layout `threads/<id>/worktrees/<repo>/`.
- Spec versions are kept per thread (for the Changes tab), not committed until approval.
- Multi-repo bundle = one flow per repo under one approval (6.2.4).
- Approval pins spec content hashes; any later edit makes it stale (6.2.3).
- Slot = running turn; idle sessions closed on demand; worktree outlives the session (6.6).
- Dispatch pre-check runs in the API via the host contents API (6.3).
- Lazy on-disk migration with `git worktree move` (7).

## 9. Left to the builder

- Storage of spec versions and the approval's pinned version (DB row vs file snapshot).
- Exact `threadCapacity` default and keep-warm policy.
- Where turn timings live (columns on the turn/message vs a timing table) and how they render.
- Story split and order (suggested: 6.6 + 6.7 + 6.3 + 6.4 first, independent of the worktree model; then 6.1; then
  6.2 + 6.5).
