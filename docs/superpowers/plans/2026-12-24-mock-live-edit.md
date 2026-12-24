# mock-live-edit Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A switch in the mock viewer that sends each comment to the thread's agent as it is saved, holds comments while a turn is running and sends them as one message when it ends, shows that the agent is working, and follows the new version when it arrives.

**Architecture:** Live edit is a web behaviour over what exists. The comment send route learns to send only the caller's own comments. The mock answer learns whether its thread has an open turn. A small pure state machine in the web decides, on each saved comment and each thread change, whether to send, hold or do nothing; a composable runs it. "Follow latest" switches the version on screen and restores the frame's scroll position through two new, numbers-only frame messages.

**Tech Stack:** NestJS 12 / Vitest (api), Nuxt 4 / Vue 3 / Jest / Playwright (web). The runner and the protocol package are not changed.

**Spec:** `docs/superpowers/specs/2026-12-23-mock-artifacts-design.md`, section 5.9 (ruling M-7). This is feature 3 of 6. Not in this plan: two people live-editing one mock at once beyond what the thread queue already does; keystroke-level updates; workspace threads (feature 6).

**Branch:** `feat/mock-live-edit`, cut from `main` after `mock-flow-checks` is merged.

## Global Constraints

- Batch sending stays the default. The switch is per viewer and per mock, off by default, remembered in the browser only.
- The switch is offered only to someone who may send a message in the mock's thread (the same rule "Send to agent" uses) and may comment, on a mock that is not archived in a thread that is not archived. Everyone else comments as before.
- With the switch on, saving a comment sends it through the SAME path as "Send to agent": one ordinary thread message, sent by the commenter, with the same permission checks, the same approval gate, the same text format, and the comments marked sent the same way. Nothing new on the agent side.
- Only the live editor's own comments are sent by live edit. Other people's unsent comments are never swept in.
- While the thread has an open turn (a message in flight, or queued input), saved comments are held in the web and sent as ONE message when the turn ends. Live edit never sends more than one message per turn end, so it cannot fill the thread's queue of five queued inputs.
- Turning the switch off sends nothing further; held comments stay as open, unsent comments. Leaving the page does the same.
- A send that is refused or held for approval is never retried in a loop: at most one automatic attempt per thread change, and none while a request is held for approval.
- Every comment a person saves stays saved whatever the send does. A failed send never loses or duplicates a comment.
- The page never sends comment text, author names or any other koda data into the frame. The two new frame messages carry numbers only.
- The frame's sandbox stays exactly `allow-scripts`, the content policy stays the first element, and `buildMockSrcdoc` still neither parses nor rewrites the mock. The page accepts a frame message only from that frame's `contentWindow` and validates every field.
- Cost stays visible: the thread's running cost and cap are shown beside the switch while it is on.
- This repository is public: no local paths, private links, deployment hostnames or real people's names in code, tests, fixtures or docs.
- API strings in `apps/api/src/i18n/{en,zh}`; web strings in `apps/web/i18n/locales/{en,zh}.json`. No emojis. No `console.log`. Never bare `bun test`. After a controller or DTO change run `bun run generate` and commit `openapi.json`.

## Decisions this plan makes beyond the spec

1. **`POST projects/:slug/mocks/:mockId/comments/send` accepts an optional body `{ mine: true }`.** With it, only open unsent top-level comments whose author is the caller are sent. Without a body the route behaves exactly as today. Cost if wrong: live edit also sends the person's older unsent comments on the same mock, which is the intent of "the live editor's own comments".
2. **`MockDto.threadTurnOpen: boolean`** says whether the mock's thread has a message in flight or queued input, read with the thread's existing open-message statuses. The viewer already re-reads the mock on thread events, so no new stream is needed.
3. **"Agent is working on this"** is derived in the web: a comment that is sent, open, and has no reply by an agent or the assistant created after it was sent, while `threadTurnOpen` is true. No new field per comment.
4. **The switch's memory is `localStorage`,** key `koda.mock.live.<mockId>` holding the user id it was turned on by; another user on the same browser starts off.
5. **"Follow latest" is a second switch, shown only while live edit is on, on by default.** When a newer version appears it becomes the version on screen. The width preset is page state and is kept. The scroll position inside the frame is kept through two new frame messages (Decision 6).
6. **Two frame messages, numbers only.** Frame to page: `{ type: 'scroll', x, y }` (integers 0..10,000,000), sent by koda's helper at most ten times a second. Page to frame: `{ type: 'restoreScroll', x, y }`, sent once after a new document reports ready. A mock's own script can forge the first; the only effect is where its own next version is scrolled to.
7. **The held set lives in page memory only.** A reload forgets what was held; the comments are still there as open, unsent comments and the "Send to agent" button still works.
8. **One instruction sentence is adjusted:** when a message lists mock comments, change what each asks with `koda_edit_mock`, reply to the comment in one line, and resolve it if the change answers it.

## Review Focus

1. **A storm:** ten comments saved in two seconds with the switch on, some during a running turn. Exactly one message per turn end, no comment sent twice, none lost. Tests in Task 2.
2. **Refusals while live:** the send answers held-for-approval, thread busy, queue full, cost cap, archived, or a network error. The switch shows why, nothing loops, the comments stay saved. Tests in Task 2.
3. **Someone else's comments:** another person's unsent comments on the same mock are not sent by a live editor's save, and the count in the batch "Send to agent" button stays correct. Tests in Task 1 and Task 2.
4. **A frame that lies about scroll:** forged, huge, negative, non-numeric or flooding `scroll` messages. The page clamps or ignores them and never throws. Tests in Task 4.
5. **Version switching under the person's hands:** a new version arrives while a composer, a reply draft or an edit draft is open, or while comment mode is picking an element. Nothing typed is lost and no pick lands on the wrong version. Tests in Task 3.

---

### Task 1: API: send only my comments; say whether a turn is open

**Files:**
- Modify: `apps/api/src/fleet/mocks/mock-comment-send.service.ts`, `mock-comments.service.ts` (and its repository read of open unsent comments), `mock-comments.controller.ts`, `dto/mock-comment.dto.ts`, `mock-read.service.ts`, `dto/mock.dto.ts`, the thread repository read used for the open-turn fact, `apps/api/src/fleet/threads/thread-instructions.ts`, `openapi.json`
- Test: unit specs beside each; additions to the mock comment send integration spec

**Interfaces:**
- The send route takes an optional body `SendMockCommentsDto { mine?: boolean }` (only `true` narrows; anything else that is not a boolean is 400 on the existing input key). `MockCommentSendService.send(project, mockId, options?: { mine: boolean })`.
- With `mine`, the comments read for the send are those whose `authorType` and `authorId` are the caller's (a person: `USER` and their id; an agent principal: `AGENT` and its id). The idempotency key, the text, the approval path and the marking are unchanged. `mocks.nothingToSend` when the caller has none.
- `MockDto.threadTurnOpen: boolean`: true when the thread has a message whose status is one of the open statuses the thread code already defines (`THREAD_OPEN_MESSAGE_STATUSES`, which covers in-flight and queued input; confirm and name the constant in the report). One query per mock read, none per list row: the thread and project list answers carry `false` and say so in the field description.
- The instruction sentence of Decision 8 replaces the matching part of the mock block.

- [ ] **Step 1: Failing tests:** `mine` sends only the caller's comments and leaves another person's unsent; without the body both are sent as today; `mine` with none of the caller's is `mocks.nothingToSend`; a non-boolean `mine` is 400; `threadTurnOpen` for a thread with an in-flight message, with queued input, and idle.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Integration: two people comment; the first sends with `mine`; one message carries only their comment, the second person's stays unsent and is carried by a later plain send.
- [ ] **Step 5:** `bun run generate`; unit suite and the integration specs. Expected: PASS.
- [ ] **Step 6:** Commit `feat(api): send only your own mock comments, and say when the thread has an open turn`

### Task 2: Web: the switch, send on save, hold during a turn

**Files:**
- Create: `apps/web/lib/mock-live-edit.ts` (pure) and its spec, `apps/web/composables/useMockLiveEdit.ts` and its spec, `apps/web/components/fleet/mocks/MockLiveSwitch.vue` and its spec
- Modify: `apps/web/lib/mock-types.ts`, `apps/web/composables/useMockComments.ts` (a `send({ mine })` option), `useMockReview.ts` (tell live edit when the viewer saved a comment, a reply or an edit), `apps/web/pages/[project]/mocks/[id].vue`, test fixtures, i18n

**Interfaces:**
- `mock-live-edit.ts` (pure, no Vue): the state `{ on: boolean; held: boolean; attempt: 'idle' | 'sending' | 'waitingApproval' | 'refused'; refusal: string | null }` and one reducer `liveStep(state, event): { state; effect: 'send' | null }` for the events `turnedOn`, `turnedOff`, `saved` (the viewer saved something of their own), `threadChanged { turnOpen: boolean }`, `sendDone { kind: 'sent' | 'held' | 'nothing' | 'refused'; reason?: string }`. Rules: `saved` with no open turn and `attempt` idle gives `send`; `saved` during an open turn, or while sending or waiting for approval, sets `held`; `threadChanged` to no open turn with `held` and `attempt` idle or refused gives exactly one `send` and clears `held`; `sendDone held` sets `waitingApproval` and nothing further is sent until a `threadChanged` shows the comments were delivered (`unsent` of the viewer's own is zero) or the viewer turns the switch off and on; `sendDone refused` keeps `held` true and sends again only on the next `threadChanged`; `turnedOff` clears everything and never yields `send`.
- `useMockLiveEdit(slug, mockId, deps)` runs the reducer: reads and writes the `localStorage` key of Decision 4, calls `store.send({ mine: true })` for a `send` effect, feeds `threadChanged` from the mock's `threadTurnOpen` after each re-read, exposes `{ available, on, toggle, status }` where `status` is one of `'idle' | 'working' | 'holding' | 'waitingApproval' | 'refused'` with the refusal text.
- `MockLiveSwitch` props `{ available, on, status, refusal, costUsd, maxCostUsd }`: a labelled switch ("Live edit: send each comment as I save it"), one status line, and the cost ("$1.20 of $5.00") while on. Not rendered when `available` is false.

- [ ] **Step 1: Failing tests** for the reducer: every rule above; the storm of Review Focus 1 as a sequence of events yields exactly one `send` per turn end; each refusal of Review Focus 2; `turnedOff` mid-hold. For the composable: the storage key per user; a save by the viewer triggers a send with `mine`; a re-read with another person's unsent comment triggers nothing. For the component: hidden when unavailable; the status lines; the cost.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Strings under `fleet.mocks.live.*`.
- [ ] **Step 4:** Web unit suite, type-check, lint. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): send mock comments as they are saved, with a live edit switch`

### Task 3: Web: show the work, follow the latest version

**Files:**
- Modify: `apps/web/lib/mock-comment-view.ts` (the "working" rule), `apps/web/components/fleet/mocks/MockCommentItem.vue`, `MockCommentList.vue`, `apps/web/composables/useMock.ts` (follow), `useMockLiveEdit.ts`, `MockLiveSwitch.vue`, the viewer page, i18n
- Test: specs for each

**Interfaces:**
- `isAgentWorkingOn(comment, turnOpen: boolean): boolean` per Decision 3 (replies by `AGENT` or `ASSISTANT` authors count as the agent's).
- A comment for which it is true shows "Agent is working on this" in place of the "sent" tag.
- "Follow latest" (Decision 5): `useMock` gains `follow: Ref<boolean>`; when it is true and `newVersion` appears, the viewer selects it, UNLESS a composer, a reply draft or an edit draft is open or comment mode is picking: then the existing "v4 is ready" control is shown and the switch to it happens when the draft closes. The width preset is untouched.
- The switch for "Follow latest" sits beside the live switch and is shown only while live edit is on; turning live edit off returns version selection to the manual control.

- [ ] **Step 1: Failing tests:** the working rule (sent and open, no agent reply since, turn open: true; an agent reply after the send: false; turn closed: false; a resolved comment: false); follow selects the new version when idle and waits while a draft is open or a pick is in progress (Review Focus 5); follow off leaves the control as before.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Web unit suite, type-check, lint. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): show the agent working on a mock comment and follow the new version`

### Task 4: The frame keeps its scroll position across versions

**Files:**
- Modify: `apps/web/lib/mock-frame-protocol.ts`, `apps/web/lib/mock-frame-helper.ts`, `apps/web/components/fleet/mocks/MockFrame.vue`, the viewer page (pass the position on a followed switch), `apps/web/tests/browser/mock-frame-harness.ts`
- Test: `apps/web/tests/lib/mock-frame-protocol.spec.ts`, `tests/components/mock-frame.spec.ts`, new `apps/web/tests/browser/mock-frame-scroll.spec.ts`, and a case in `mock-frame-hostile.spec.ts`

**Interfaces:**
- `parseFrameMessage` accepts `{ type: 'scroll', x, y }` with integer `x` and `y` in 0..10,000,000 and nothing else on the object; anything else is ignored as today.
- The helper posts `scroll` on the document's scroll events, at most once per 100 ms, with captured DOM functions as its other messages use, and handles `restoreScroll { x, y }` from the page exactly once per document, after it has posted `ready`.
- `MockFrame` keeps the last valid position it received for the current document, exposes it to the page, and takes a prop `restoreScroll: { x: number; y: number } | null` that it sends after the next `ready`. The page sets it only for a switch made by "Follow latest"; a manual version change starts at the top as today.
- The page ignores `scroll` messages beyond ten a second per frame (drop, do not queue).

- [ ] **Step 1: Failing tests:** the parser for valid, negative, fractional, huge, string and extra-key messages; `MockFrame` keeps the last valid one and sends `restoreScroll` once after `ready`; in a real browser (Playwright, as the other frame specs): scroll a tall mock, switch to a second document with the position, the new document is scrolled there; a mock script that floods forged `scroll` messages does not slow the page or throw and the restore still uses the last value under the rate limit.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. The sandbox, the content policy and `buildMockSrcdoc` are not touched; assert that in the existing lockdown spec, which must pass unchanged.
- [ ] **Step 4:** Web unit suite and the browser specs (`test:browser`): the previous 65 pass unchanged, plus the new ones. Type-check, lint. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): keep a mock's scroll position when following a new version`

### Task 5: Journey, documents, gates

**Files:**
- Modify: `apps/web/tests/e2e/thread-mock.spec.ts`, `docs/superpowers/specs/2026-12-23-mock-artifacts-design.md`
- Create: `.changeset/mock-live-edit.md`

- [ ] **Step 1:** Extend the journey after its last step with a second mock (the first is archived by then): turn live edit on; save a comment; the thread receives one message that lists it (read through the same runner tool route the journey already uses to take commands); the comment shows as sent; turn the switch off and save another: nothing is sent and the batch button counts one. Every `toPass` has a timeout. Run it locally the way the earlier features did (a throwaway database with `migrate deploy`, a temporary Playwright config, both removed afterwards).
- [ ] **Step 2:** Design document: a "Build amendments (mock-live-edit)" block with Decisions 1 to 8 in one line each, and what section 5.9 asked for that was not built, if anything.
- [ ] **Step 3:** Changeset: minor for api and web; no migration.
- [ ] **Step 4: Gates,** each with its command and counts: `bun run lint`, `bun run type-check`, `bunx turbo test --concurrency=1` at the root; the mock integration specs through `bun run test:scoped`; the browser specs for the frame; the journey.
- [ ] **Step 5:** Commit `test(web): cover live edit in the mock journey`, `docs: record how live edit was built` and `chore: changeset for mock live edit`
