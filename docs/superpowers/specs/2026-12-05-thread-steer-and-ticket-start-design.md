# Steer a running turn, and start a thread from a ticket: design

Date: 2026-12-05. Gaps G2d (steer) and G7 / D9 (ticket to thread) in the koda + nax coding-agent gap SSOT.
Status: draft, builder-checked, awaiting approval.

## 1. Intent

Make a koda thread the natural place where work starts and is steered, so a person does not drop to nax chat or a
terminal to do either.

- **Ticket start.** A person reading a ticket can start a thread on it in one click, with the ticket already in
  the first message, instead of copying it by hand.
- **Steer.** A person watching a turn go the wrong way can say "use X instead" without stopping it. Today a send
  during a turn is refused ("A turn is running. Stop it to send a new message."), so the only choices are to wait
  or to stop and lose the turn's momentum.

User decisions (2026-12-05):
- Bundle = ticket start + steer. D12 (runner gone) and the other open decisions are left out.
- Ticket start: **approach A**, a button and a pre-filled new-thread form. No stored link.
- Steer: **approach B**, steer when the agent can take it, otherwise the message waits and runs as the next turn,
  so no message is ever lost and every agent behaves the same from the person's side.

## 2. Goals, non-goals, anti-goals

Goals
- A "Start thread" button on the ticket page opens the new-thread form with the title and first message filled
  in from the ticket.
- While a turn runs, the send box stays usable on every thread backend.
- On a native thread, a text message sent during a turn steers that turn (the agent reads it at its next step).
- A message that cannot steer (an ACP thread, a message with images, an old runner, or a turn that ended before
  the agent took it) waits and starts the next turn by itself when the current turn ends.
- The transcript shows, for each such message, whether it steered the turn, is waiting, or started the next turn.
- A waiting message can be discarded before it starts.

Non-goals
- A stored ticket-thread link, a thread list on the ticket, or ticket status changes (ruling R3-15: ticket links
  stay hints).
- Steering ACP agents (the ACP adapter has no steer; they get the waiting path).
- Editing a waiting message (discard and resend).
- Steering a turn from another thread, a flow, or the koda assistant tools.
- Any nax change.

Anti-goals (a failure even if it works)
- A message that is accepted and then silently dropped. Every message ends in exactly one of: steered, started a
  turn, discarded by the person, or refused with a reason shown.
- A message that both steers a turn and runs again as the next turn.
- Waiting messages running out of order, or a waiting message starting while a turn still runs.
- A waiting message bypassing a send check (cost cap, budget pause, runner offline, approval) that a normal send
  would face.

## 3. What exists today (checked in code 2026-12-05, koda main `ec12ee5e3`, nax-agent 0.95.5)

Ticket side
- `apps/web/pages/[project]/tickets/[ref].vue` has a Dispatch button: shown with `fleet.job.dispatch`, a fleet
  repo in the project and a linkable ticket status; its link comes from `ticketDispatchQuery` in
  `apps/web/lib/fleet-ticket-links.ts`, which also has `ticketFeatureSlug`.
- `apps/web/pages/[project]/threads/new.vue` creates a thread (`thread.create` permission) and has title, repo,
  feature and `firstMessage` fields; the first message is sent right after create (R3-27). It reads no query
  parameters today.

Steer side
- API: `sendRefusal` (`apps/api/src/fleet/threads/thread-send-rules.ts`) refuses a send with `turnRunning` while a
  message is `pending`/`streaming` or the thread job is QUEUED/ASSIGNED. The send path is in
  `prisma-chat-thread.repository.ts`; a send to a live session becomes a `THREAD_INPUT` command.
- Runner: `ThreadJobRun.command()` (`apps/runner/src/thread/thread-job-run.ts`) answers `turn_running` to a
  `THREAD_INPUT` during a turn ("no input queue", B3-R5). Turns call `session.send(text)`, or
  `session.send(text, input)` when the turn carries images.
- Protocol: `THREAD_COMMAND_TYPES` in `packages/fleet-protocol/src/threads.ts`; `FLEET_PROTOCOL_VERSION = 4`;
  threads need runner protocol >= `THREAD_MIN_PROTOCOL_VERSION` (4, defined in
  `apps/api/src/fleet/threads/thread-send-rules.ts`).
- nax-agent 0.95.5 public API: `AgentSession.steer?(text): SteerResult`, where `SteerResult` is
  `accepted` (with `steerId` and `applied: Promise<boolean>`), `unsupported` or `no_turn`. `applied` resolves
  `false` when the turn ended with the steer still pending (finished, stopped, cancelled, failed). Steer is text
  only. The ACP adapter (`nax-agent-acp`) does not implement it.
- `ChatMessage.status` is `pending | streaming | complete | cancelled | errored | timed_out | interrupted`.
- `ChatThread.backend` (immutable JSON) says whether a thread is native or an ACP agent.
- The name `queuedTurn` / `QueuedTurnDto` is already taken (a thread job waiting for runner placement). This
  design calls its state **waiting** to avoid a clash.

## 4. Approaches considered

Ticket start
- **A (chosen): button + pre-filled form.** Web only. Reuses the Dispatch pattern.
- B: also store the ticket on the thread and list threads on the ticket. Schema + API; not worth it while ticket
  links are hints (R3-15).

Steer
- A: native steer only; a message the turn did not take is marked "not delivered" for the person to resend;
  ACP keeps the refusal. Cheapest, but it loses messages from the person's point of view and keeps ACP threads
  behind.
- **B (chosen): steer, else wait.** Native steers; anything that cannot steer waits and starts the next turn.
  Uniform across backends; costs a server-side waiting state.
- C: wait only, no steer. Simple, but it cannot correct a turn that is going wrong, which is the point.

## 5. Design

### 5.1 Ticket start (web only)

- The ticket page gets a **Start thread** button next to Dispatch. Shown when the person has `thread.create` in
  the project, threads are enabled, and the ticket status is linkable (`isLinkableTicket`). It does not need a
  fleet repo (a PROJECT thread is valid).
- The link is `/<project>/threads/new?ticket=<REF>`. The new-thread page reads `ticket`, validates it with
  `normalizeTicketRef`, loads the ticket through the existing ticket API, and pre-fills:
  - **title**: `<REF>: <ticket title>`;
  - **first message**: the ticket ref and title, its description, and a link to the ticket page, as plain
    Markdown, so the agent has the whole ticket. The thread message limit is 32,768 characters
    (`thread.dto.ts`); a longer description is cut to fit, with a line saying it was shortened and pointing to
    the ticket link, so the first message never fails on length *(builder-check call)*;
  - **feature** (REPO threads): `ticketFeatureSlug(ref, title)`, the same slug Dispatch proposes.
  Every field stays editable. A missing, unreadable or invalid ticket leaves the form as it is today with a short
  note; it never blocks creating a thread.
- If the project has exactly one fleet repo, the form keeps its current repo default behaviour; this design does
  not change repo selection.

### 5.2 Steer and waiting messages

Message states. A user message sent while a turn runs gets one of two new statuses on `ChatMessage`:
- `steering`: handed to the running native turn; not yet taken.
- `waiting`: will start the next turn.
It then ends as:
- `steered`: the turn took it (`applied` resolved `true`). Final.
- a normal turn message (`pending` then `streaming`, `complete`, and so on) when it starts the next turn.
- `discarded`: the person removed it while it was waiting. Final.

Send path (API), when `sendRefusal` would answer only `turnRunning`:
- Every earlier check in `sendRefusal` (disabled, archived, cost cap, budget pause, runner offline, runner
  outdated, closing) still refuses first, exactly as today.
- If the thread already has `waiting` messages, the new message also waits, behind them, so messages always
  reach the agent in the order they were sent *(builder-check call)*.
- Else, if the thread is native, the message is text only, the session is live (RUNNING job, no close), and the
  pinned runner's protocol version supports steering, the message is stored as `steering` and a new
  `THREAD_STEER` command (`{ messageId, text }`) goes to the runner.
- Otherwise the message is stored as `waiting`. No command is sent.
- Message-send approval (`thread.message.send` pending approval) works as today: the message enters steer or
  wait only once approved, judged against the thread's state at that moment.

Runner, on `THREAD_STEER`:
- Calls `session.steer(text)`.
  - `accepted`: ack `ok`. When `applied` resolves, the runner writes a thread line `steer_result`
    `{ messageId, applied: boolean }`.
  - `no_turn` or `unsupported`: ack `ok` and write `steer_result { messageId, applied: false }` straight away.
- A steer for a turn that is stopping or closing gets `applied: false`.

API, on `steer_result`:
- `applied: true`: the message becomes `steered`.
- `applied: false`: the message becomes `waiting`, keeping its original order (by `seq`).
- A missing `steer_result` (the runner died, the job ended) is treated as `applied: false` when the job's turn or
  session ends, so a `steering` message never stays stuck.

Starting the next turn:
- A **flush** starts one new turn from the thread's `waiting` messages. It runs whenever the thread has `waiting`
  messages and nothing in flight (no `pending`/`streaming` message, no `steering` message, no QUEUED/ASSIGNED
  thread job). It is checked on every event that can make that true: a turn's assistant message reaching any
  final status (`complete`, `cancelled`, `errored`, `timed_out`, `interrupted`), a `steer_result` that turns a
  message `waiting`, and the end of the thread job or session. So a `steer_result` that arrives after its turn
  ended still leads to a flush *(builder-check call)*.
- The flush uses the normal send path: if the session is closed or the job has ended, it starts or resumes the
  thread job exactly as a send to an idle thread does today; it never sends to a closing session *(builder-check
  call)*.
- The flushed turn takes all waiting messages, in `seq` order, joined into one input (each keeps its own row in the
  transcript). Images on waiting messages go with that turn.
- The start goes through the same checks as a normal send. If a check refuses, the waiting messages end
  `errored` with the refusal reason, as a refused send does today, and the person can resend.
- This applies after a Stop and after a failed or timed-out turn too: a person who stops a turn usually has the
  correction waiting *(builder-check call: every final status triggers a flush)*.

Limits and other actions
- At most 5 messages per thread can be `steering` or `waiting` at once; a sixth answers 409 with a clear reason.
- A `waiting` message can be discarded by its author (new endpoint, same permission as sending). A `steering`
  message cannot (it may already be taken).
- While any message is `steering` or `waiting`, the thread counts as having a turn in flight for publish, mode
  change, discard and handoff checks, so none of them run between a turn and its queued follow-up.

Protocol
- `THREAD_STEER` added to `THREAD_COMMAND_TYPES`; `steer_result` added to the thread lines. Protocol version goes
  to 5. The API sends `THREAD_STEER` only to runners at 5 or later; an older runner's thread gets the waiting
  path, so mixed fleets keep working.

Web
- The composer stays enabled during a turn. Its hint says what will happen: "Steers the running turn" on a native
  thread with text only, "Runs after this turn" otherwise.
- In the transcript, a `steering` message shows "Steering...", a `steered` one "Steered the turn", and a `waiting`
  one "Waiting for this turn to end" with a Discard action. A discarded message shows as such.
- The refusal copy "A turn is running. Stop it to send a new message." is no longer shown for sends; it stays
  for the other actions that still refuse during a turn.

## 6. Constraints

- No nax change; nax-agent stays at 0.95.5 or later.
- No stored ticket link (R3-15). No new human gate (11-09 ruling): waiting messages start by themselves.
- Runner and API ship together in one koda release; the protocol bump keeps an older runner usable.
- Permissions follow the existing thread send permission; no new permission key.

## 7. Left to the builder

- The exact wording and Markdown layout of the ticket first message, within 5.1.
- How waiting messages are joined into one turn input (separator), as long as order is kept and each message is
  recognisable to the agent.
- Where in ingest the turn-end hook lives, and how the "missing steer_result" sweep is triggered (job end, session
  end, or both).
- Migration details for the two new message statuses and the discard endpoint's route and DTO.
- Story split for the nax workflow run.

## 8. Calls made without the user (check while reading)

- Stop does not hold waiting messages: they start as the next turn (5.2).
- All waiting messages start one turn together, not one turn each (5.2).
- At most 5 messages `steering` or `waiting` per thread (5.2).
- A new message waits behind existing waiting messages instead of steering past them (builder check).
- A flush runs on any event that leaves the thread with waiting messages and nothing in flight, including a late
  `steer_result` and a closed session; it uses the normal send path and checks (builder check).
- A ticket description too long for one message is cut, with a note and the ticket link (builder check).
