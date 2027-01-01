# SPEC: Web UX round 4 leftovers

UI impact: changes

## Summary

Seven small corrections to the web app, the parts of the Round 4 audit findings R4-8, R4-15, R4-16, R4-18, R4-22 and R4-26 that are still true in the code: Requeue is no longer offered for thread jobs, which the API always refuses, the SearXNG address form gets the shared form styles, the invite list tells pending from expired invites, people who may list users get e-mail suggestions when they add a member, a thread explains a closed session and missing actions, a thread's flows and published commit carry useful facts and links, and Dispatch on a ticket follows a finished plan.

## Motivation

The audit `docs/ux/redesign/AUDIT-2026-11.md` of 2026-12-11 lists these rows as open. A check of the code on 2027-01-01 found that other work fixed most of each row. What is left:

- A crashed thread job shows **Requeue**, and the API answers every such request with 409 (R4-22).
- The SearXNG address field in the project settings is a bare browser input with a bare button (R4-18).
- The invite list shows accepted, cancelled and expired invites like pending ones, with **Resend** and **Cancel**. The API refuses both for an accepted or cancelled invite (R4-26).
- Adding a member needs the exact e-mail address, also for an admin who may list all users (R4-26).
- On a thread with a closed session nothing says when a mode change takes effect, and somebody who did not create the thread sees no publish actions and no reason (R4-16).
- A thread's flow is a link that reads only "Completed". "Published 1 paths" is wrong, and the commit is not linked (R4-15).
- **Dispatch** on a ticket always proposes a plan, also when a plan is finished, and a person who has no spec is not offered to write one from the ticket (R4-8).

## Design

### Background

Applies to: background.

The owner decided on 2027-01-01: member suggestions are only for people who hold the global permission `user.read`, with no new API access; and the controls of a thread with a closed session stay, with an explanation. A closed session only means that the last run ended. Sending a message starts a new one, and Plan and Run need a thread without an active job, so hiding the controls would take away the normal next step.

### Common rules

Applies to: all stories.

Only `apps/web` changes. Every new text is an i18n key in `i18n/locales/en.json` and `i18n/locales/zh.json`. Text from an agent, a runner or a user is interpolated, never rendered as markup.

### The mock

Applies to: US-002, US-003, US-004, US-005, US-006, US-007.

The mock is `.nax/features/web-ux-round4-leftovers/mocks/screens.html`. Where the mock and this text differ, this text decides.

### Requeue (US-001)

`canRequeueJob` in `lib/fleet-jobs.ts` is the one rule that the job page and `FleetRunInspector.vue` share.

- Baseline: it refuses the command `PHASE`, and accepts `THREAD`.
- Target: it refuses `PHASE` and `THREAD`. Every other rule stays.

The job page already links to the thread of a thread job, where a new message starts a new run.

### The SearXNG address form (US-002)

The form `web-url-form` in `components/SettingsWebCard.vue` uses what the select above it uses: `FORM_LABEL_CLASS` on the label and `FORM_FIELD_CLASS` on the input, both from `lib/form-control.ts`, and the shared `Button` component for **Save**. The input stays a native `input` with its `data-testid`, its value and its `input` event, like the other fields of the settings cards since the fix of R4-18: this is a deliberate exception to the preference for Shadcn primitives. An invalid address sets `aria-invalid` and `aria-describedby` on the input, which names the error text; that `role="alert"` paragraph gets the id `web-base-url-error`.

### The invite list (US-003)

`GET /projects/:slug/invites` already answers a `status` of `PENDING`, `EXPIRED`, `ACCEPTED` or `CANCELLED`, where `EXPIRED` is worked out on read. `components/ProjectInvitesPanel.vue` does not use it yet. Target:

| Status | In the list | Text | Actions |
|---|---|---|---|
| `PENDING` | yes | `Expires {date}`, as today | Resend, Cancel |
| `EXPIRED` | yes | the chip `Expired` with the test id `invite-expired-<id>`, and `Expired {date}` instead of `Expires {date}` | Resend, Cancel |
| `ACCEPTED`, `CANCELLED` | no | | |

The chip has the key `projects.invites.expired` (`Expired`), the date line `projects.invites.expiredOn` (`Expired {date}`). The order of the API stays. When no row is left, the panel shows the existing text `projects.invites.empty`. After a resend that succeeded the list is read again, because a resend makes an expired invite pending. When that read fails, its error is toasted and the new link stays on screen.

### Member suggestions (US-004)

New `composables/useMemberSuggestions.ts`:

```ts
export interface MemberSuggestion { email: string; name: string | null }

export function useMemberSuggestions(listedEmails: () => readonly string[]): {
  suggestions: Ref<MemberSuggestion[]>
  search(text: string): void
}
```

`search` trims the text. With fewer than 2 characters, or without the global permission `user.read` (from `useGlobalPermissions`), it empties `suggestions` and sends nothing. Otherwise it waits 300 ms after the last call, with `createDebouncer` from `lib/debounce.ts`, and reads `GET /admin/users` with the query `{ email: <text>, size: '20' }`. That route matches a part of the e-mail address, not the name.

The answer is a page, `AdminUserPage` of `composables/useAdminUsers.ts`. From its `records` it first drops those with `disabled` true and the addresses in `listedEmails()`, compared without case, and then keeps the first 8. Only the answer to the latest `search` counts. When the scope of the composable ends, for example because the panel is unmounted, a waiting read is cancelled.

`ProjectMembersPanel.vue` imports the composable explicitly from `~/composables/useMemberSuggestions`, because the test harness provides only a closed list of auto-imports. The input keeps its `id`, its label and `v-model="newEmail"`, which a test pins, so the panel watches `newEmail`. It calls `search` on each change of `member-add-email`, passes the e-mail addresses of its listed rows, and renders the suggestions as a `datalist` with the id `member-add-suggestions`, which the input names in `list`. Each `option` has the address as its value and the name as its text. The pattern is the `datalist` in `components/fleet/missions/MissionStartForm.vue`. Typing an exact address works as before.

### Closed sessions and missing actions (US-005)

A closed session only means that the last run ended, and sending a message starts a new one. So the controls stay and are explained, never hidden.

- `ThreadModeControl.vue` shows the text `Applies from the next run.`, key `fleet.threads.mode.nextRun`, test id `thread-mode-next-run`, when `sessionLabel(thread)` is `closed`, the thread is not archived and `allowed` is not empty. The buttons work as before.
- New `showCreatorOnlyNotice(thread, worktree, isCreator): boolean` in `lib/thread-handoff.ts`: true when `showWorktreeActionBar` would be true for the creator and the viewer is not the creator. `ThreadActionBar.vue` then shows, in place of the bar, the text `Only the person who started this thread can publish, plan or run from here.`, key `fleet.threads.handoff.creatorOnly`, test id `thread-action-creator-only`.

### Flows and the published commit of a thread (US-006)

`ThreadFlowsPanel.vue` shows for each flow, in the style of `pages/[project]/flows/index.vue`:

- the link to the flow, with the class `text-link` and the text of `flowTitle(flow)`, or the state's text when that is null;
- the state with the dot of `flowStateDotClass`;
- the spend as `<spent> / <cap>`, both through `formatUsd` of `lib/fleet-jobs.ts`;
- a `time` element with the raw `createdAt` as its `datetime` and the text of `dateTime` from `useLocalDates`.

`writeMarkerView` answers the key `fleet.threads.handoff.marker.publishedOne` for a `published` result with exactly one path: `Published 1 path as {sha}`. Texts under `fleet.threads.handoff` hold no pipe and no at sign. Every other number keeps the key `published`.

New `commitHref(prUrl: string | null, sha: string): string | null` in `lib/thread-timeline.ts`. koda knows the address of a repository only through the address of its pull request, so the link is made from that:

| `prUrl` | Answer |
|---|---|
| `https://<host>/<owner>/<repo>/pull/<number>` | `https://<host>/<owner>/<repo>/commit/<sha>` |
| `https://<host>/<group path>/-/merge_requests/<number>` | `https://<host>/<group path>/-/commit/<sha>` |
| anything else, `http:` included, or a `sha` that is not 7 to 64 hexadecimal digits | null |

The `write` entry of `ThreadTimelineEntry` gains `commitHref: string | null`: for a `published` result that of its own worktree's `prUrl`, otherwise null. `ThreadTimeline.vue` passes it to `ThreadWriteMarker.vue` as the prop `commitHref`. With an address the marker shows the link `View commit`, key `fleet.threads.handoff.markerCommit`, test id `thread-write-marker-commit`, which opens in a new tab with `rel="noopener noreferrer"`.

### Dispatch from a ticket (US-007)

New `readyPlan(runs: readonly TicketFleetJobDto[]): TicketFleetJobDto | null` in `lib/ticket-next-step.ts`: the newest completed `PLAN` by `queuedAt`, or null when there is none or when a completed `RUN` was queued after it. `ticketNextStep` has this rule inline today and uses the function instead; its answers do not change.

`ticketDispatchQuery` in `lib/fleet-ticket-links.ts`:

- Baseline: `ticketDispatchQuery(ticket)` always answers a `PLAN`.
- Target: `ticketDispatchQuery(ticket, plan: TicketFleetJobDto | null = null)`. Without a plan the answer is as today. With one it is `{ command: 'RUN', repoId, feature, tickets }` from the plan and the ticket, and `ref` with the plan's `resultBranch` when that is not null.

The ticket page passes `readyPlan(runs.value)` and imports `readyPlan` from `~/lib/ticket-next-step`; its import line from `~/lib/fleet-ticket-links` stays word for word, because a test pins it. A viewer who may not read the runs has none, so gets a `PLAN` as today.

On `pages/[project]/fleet/dispatch.vue` the spec field gets a link `Write a spec from {ref}`, key `fleet.dispatch.writeSpec`, test id `dispatch-write-spec`. It shows when the command is `PLAN`, a ticket is chosen, no spec is chosen and the viewer holds `thread.create`. It leads to `ticketThreadStartLink(slug, <first chosen ticket>)`, the new-thread page that already fills in the ticket's title and description.

### Failure Handling

Applies to: US-003, US-004, US-006.

- A failed read of member suggestions leaves no suggestions and deliberately shows no error, because the field works without them (US-004).
- A failed read of the invites after a resend is toasted, and the new link stays (US-003).
- A pull request address of an unknown form gives no commit link (US-006).

## Out of Scope

- Changes to the API, the CLI, the runner, `openapi.json` or the permission catalog.
- Hiding the mode switcher, Start flow or the auto-approve card on a thread with a closed session.
- Letting somebody other than the creator publish, plan or run from the thread page, whatever the API would allow them.
- Suggestions for people without the global permission `user.read`, suggestions by name, and suggestions in the invite form.
- Listing global Owners and Admins among the members, and fewer controls in a member row.
- Showing that an invited address already belongs to a member, and a history of accepted and cancelled invites.
- A commit link for a thread without a pull request, whose payload does not carry the address of its repository.
- A different Dispatch proposal for a ticket whose run is finished or whose pull request is merged. It stays a plan, for a follow-up.
- Dismissing a failed job from the dashboard, and the repeated "Status update" rows of a job's timeline.
- Styling the buttons of the MCP server card.
- Hiding Requeue for a mission review job, which the web cannot tell from another review.
- Hiding Requeue while a budget is paused. The API answers 409 then, and its message is toasted as today.
- All other rows of the Round 4 audit.
- Updating `docs/ux/redesign/AUDIT-2026-11.md`, the guides and the changeset file. A person does that after the run, no story does.
- US-003 only: pending invites that fall outside the 200 newest invites the API answers.

## Stories

Seven stories, one capability: the web app stops offering what does not work and says why something is missing.

### US-001: Stop offering Requeue for thread jobs

Workdir: `apps/web`

No dependencies.

Refuse thread jobs in the shared rule.

### US-002: Style the SearXNG address form

Workdir: `apps/web`

No dependencies.

Use the shared form classes and the shared button.

### US-003: Tell pending from expired invites

Workdir: `apps/web`

No dependencies.

Use the status the API answers, and read the list again after a resend.

### US-004: Suggest accounts when adding a member

Workdir: `apps/web`

No dependencies.

Add the composable and the suggestions of the e-mail field.

### US-005: Explain a closed session and missing actions

Workdir: `apps/web`

No dependencies.

Add the two texts to the thread page.

### US-006: Show what a flow and a publish are about

Workdir: `apps/web`

No dependencies.

Extend the flows panel and the publish marker.

### US-007: Dispatch a ticket from its finished plan

Workdir: `apps/web`

No dependencies.

Follow the plan in the ticket's Dispatch link, and offer to write a spec on the dispatch page.

### Context Files

**US-001**
- `apps/web/lib/fleet-jobs.ts` — the shared rule
- `apps/web/components/fleet/FleetRunInspector.vue` — its second user
- `apps/web/tests/lib/fleet-jobs.spec.ts` — the existing cases
- `apps/web/tests/pages/fleet-job-detail.spec.ts` — mounts the job page
- `apps/web/tests/components/fleet-run-inspector.spec.ts` — mounts the inspector

**US-002**
- `apps/web/components/SettingsWebCard.vue` — the form
- `apps/web/lib/form-control.ts` — the shared classes
- `apps/web/tests/components/settings-web-card.spec.ts` — mounts the card

**US-003**
- `apps/web/components/ProjectInvitesPanel.vue` — the panel
- `apps/web/composables/useProjectInvites.ts` — the status type
- `apps/web/tests/components/ProjectInvitesPanel.spec.ts` — mounts the panel
- `apps/web/tests/components/project-invites-role-keys.spec.ts` — its permission cases

**US-004**
- `apps/web/components/ProjectMembersPanel.vue` — the form
- `apps/web/composables/useAdminUsers.ts` — the shape of a user page
- `apps/web/lib/debounce.ts` — the debouncer
- `apps/web/components/fleet/missions/MissionStartForm.vue` — the datalist pattern
- `apps/web/tests/components/project-members-principals.spec.ts` — mounts the panel

**US-005**
- `apps/web/components/fleet/threads/ThreadModeControl.vue` — the mode switcher
- `apps/web/components/fleet/threads/ThreadActionBar.vue` — the actions of a worktree
- `apps/web/lib/thread-handoff.ts` — when the actions show
- `apps/web/lib/thread-view.ts` — `sessionLabel`
- `apps/web/tests/components/thread-action-bar.spec.ts` — mounts the bar

**US-006**
- `apps/web/components/fleet/threads/ThreadFlowsPanel.vue` — the flows
- `apps/web/components/fleet/threads/ThreadWriteMarker.vue` — the publish marker
- `apps/web/components/fleet/threads/ThreadTimeline.vue` — renders the marker
- `apps/web/lib/thread-timeline.ts` — the marker's data
- `apps/web/pages/[project]/flows/index.vue` — the style of a flow row

**US-007**
- `apps/web/lib/fleet-ticket-links.ts` — the Dispatch query
- `apps/web/lib/ticket-next-step.ts` — the inline plan rule
- `apps/web/pages/[project]/tickets/[ref].vue` — the Dispatch link
- `apps/web/pages/[project]/fleet/dispatch.vue` — the spec field
- `apps/web/lib/ticket-thread-start.ts` — the new-thread link

### Creates

**US-004**
- `apps/web/composables/useMemberSuggestions.ts` — the suggestions
- `apps/web/tests/composables/use-member-suggestions.spec.ts` — its tests

### Modifies

**US-004**
- `apps/web/tests/components/project-members-principals.spec.ts` — mounts `ProjectMembersPanel.vue` without a `useGlobalPermissions` double, which the panel now needs. Only that double may be added; every assertion stays.
- `apps/web/tests/components/project-members-remove-confirm.spec.ts` — the same missing double, the same limit.
- `apps/web/tests/components/project-members-r3-49.spec.ts` — the same missing double, the same limit.
- `apps/web/tests/components/project-members-disabled.spec.ts` — the same missing double, the same limit.
- `apps/web/tests/components/control-names-p3.spec.ts` — the same missing double, the same limit.
- `apps/web/tests/components/raw-select-height.spec.ts` — the same missing double, the same limit.
- `apps/web/tests/components/failed-vs-empty-states.spec.ts` — the same missing double, the same limit.

**US-006**
- `apps/web/tests/i18n/thread-handoff-marker-keys.spec.ts` — the test "AC-15: the marker subtree holds exactly the pinned kinds in both locales" lists five keys. Replacing invariant: the list also holds `publishedOne`, and `MARKER_KEYS` names `marker.publishedOne` and `markerCommit`.

**US-007**
- `apps/web/tests/pages/ticket-fleet-wiring.spec.ts` — the test "Dispatch shows for fleet.job.dispatch on an open ticket of a project with a fleet repo (D461, P2)" pins the source text `query: ticketDispatchQuery(current) }`. Replacing invariant: the page passes `readyPlan(runs.value)` as the second argument.

### Seams

None between stories: no story calls a symbol that another one adds. Within a story, US-004 AC-9, US-005 AC-6, US-006 AC-11 and US-007 AC-7 enter at the mounted component or page.

## Acceptance Criteria

### US-001

1. [unit] `canRequeueJob` answers false for a job with the command `THREAD` in each of the states `CRASHED`, `FAILED` and `CANCELLED`, for a viewer with `canRequeue` true.
2. [unit] `canRequeueJob` answers true for a `CRASHED` job with the command `AGENT`, for the same viewer.
3. [unit] The mounted job page of a `CRASHED` job with the command `THREAD` renders no `fleet-job-requeue`, for a viewer with `fleet.job.requeue`.
4. [unit] The mounted `FleetRunInspector` of a `CRASHED` job with the command `THREAD` renders no `run-retry`, for a viewer with `fleet.job.requeue`.

### US-002

1. [unit] With the provider `searxng`, the mounted `SettingsWebCard` renders `web-base-url` with every class of `FORM_FIELD_CLASS`.
2. [unit] The label for `web-base-url` carries the classes of `FORM_LABEL_CLASS`.
3. [unit] The submit control of `web-url-form` is rendered by the shared `Button` component, shown by a registered `Button` double that receives `type` `submit`.
4. [unit] After submitting the address `ftp://search.lan`, `web-base-url` has `aria-invalid` `true`.
5. [unit] After submitting the address `ftp://search.lan`, `aria-describedby` of `web-base-url` is the id of the element that holds the error text.
6. [unit] With a valid stored address, `web-base-url` has no `aria-describedby`.

### US-003

1. [unit] `ProjectInvitesPanel` renders one `invite-row` for an invite with the status `PENDING`, with the text `Expires` and its date.
2. [unit] An invite with the status `EXPIRED` and the id `i2` renders `invite-expired-i2` with the text `Expired`.
3. [unit] The `invite-row-dates` of an `EXPIRED` invite reads `Expired` and the date, where that of a `PENDING` one reads `Expires` and the date.
4. [unit] An `EXPIRED` invite renders its `invite-resend-<id>`, for a viewer with `invite.resend`.
5. [unit] An `EXPIRED` invite renders its `invite-cancel-<id>`, for a viewer with `invite.cancel`.
6. [unit] An invite with the status `ACCEPTED` renders no `invite-row`.
7. [unit] An invite with the status `CANCELLED` renders no `invite-row`.
8. [unit] When the API answers only `ACCEPTED` and `CANCELLED` invites, the panel shows the text of `projects.invites.empty`.
9. [unit] After `invite-resend-i1` was used and the resend succeeded, the panel has called `load` of `useProjectInvites` once more than before.
10. [unit] When that `load` rejects, `invite-link` still shows the link of the resend.
11. [unit] When that `load` rejects, its message is toasted as an error.

### US-004

1. [unit] `search('ann')` by a viewer with the global permission `user.read` sends one `GET /admin/users` with the query `{ email: 'ann', size: '20' }` after 300 ms.
2. [unit] `search('an')` followed within 300 ms by `search('ann')` sends one request, for `ann`.
3. [unit] `search('a')` sends no request and empties `suggestions`.
4. [unit] `search('ann')` by a viewer without `user.read` sends no request.
5. [unit] A record with `disabled` true in the `records` of the answer is not in `suggestions`.
6. [unit] With `listedEmails()` answering `Ann@example.com`, the account `ann@example.com` is not in `suggestions`.
7. [unit] For an answer with 12 `records` of which the first 2 are disabled, `suggestions` holds the 3rd to the 10th.
8. [unit] When the answer to `search('ann')` arrives after that to a later `search('bob')`, `suggestions` holds the accounts of `bob`.
9. [unit] Typing `ann` into `member-add-email` of the mounted `ProjectMembersPanel`, for a viewer with `member.add` and `user.read`, renders one `option` per suggestion in `member-add-suggestions`, with the address as its value.
10. [unit] The input `member-add-email` has the attribute `list` with the value `member-add-suggestions`.
11. [unit] When the request rejects, `suggestions` is empty.
12. [unit] When the request of the mounted panel rejects, no error is toasted.
13. [unit] When the panel is unmounted within 300 ms of typing `ann`, no `GET /admin/users` is sent.

### US-005

1. [unit] `ThreadModeControl` renders `thread-mode-next-run` for a thread with a `session` and a null `activeJob`, with `allowed` `['read', 'ask']`.
2. [unit] `ThreadModeControl` renders no `thread-mode-next-run` for a thread whose `activeJob` has the state `RUNNING`.
3. [unit] `ThreadModeControl` renders no `thread-mode-next-run` for a thread with a null `session` and a null `activeJob`.
4. [unit] `ThreadModeControl` renders no `thread-mode-next-run` with an empty `allowed`.
5. [unit] `ThreadModeControl` renders no `thread-mode-next-run` for a thread with an `archivedAt`.
6. [unit] The mounted `ThreadActionBar` with `isCreator` false renders `thread-action-creator-only` for a thread that shows the creator a `thread-action-bar`.
7. [unit] `ThreadActionBar` with `isCreator` true renders no `thread-action-creator-only`.
8. [unit] `showCreatorOnlyNotice` answers false for an archived thread and a viewer who is not the creator.
9. [unit] `showCreatorOnlyNotice` answers false for a worktree with a `removedAt` and a viewer who is not the creator.
10. [unit] `showCreatorOnlyNotice` answers false for a thread with the `sendRefusal` `disabled` and a viewer who is not the creator.

### US-006

1. [unit] `ThreadFlowsPanel` renders the link of a flow with the features `login` and `logout` with the text `login, logout`.
2. [unit] The link of a flow without features and with the state `COMPLETED` has the text `Completed`.
3. [unit] The row of a flow with the state `WAITING_ANSWER` shows the text `Waiting for answers` beside its link.
4. [unit] The row of a flow with `spentUsd` `1.5000` and `costCapUsd` `9.0000` shows `$1.50 / $9.00`.
5. [unit] The row of a flow has a `time` element whose `datetime` is the flow's `createdAt`.
6. [unit] `writeMarkerView` of a `published` result with one path answers the key `fleet.threads.handoff.marker.publishedOne`.
7. [unit] `commitHref('https://github.com/acme/app/pull/42', 'abcdef1234567')` answers `https://github.com/acme/app/commit/abcdef1234567`.
8. [unit] `commitHref('https://gitlab.lan/team/sub/app/-/merge_requests/7', 'abcdef1234567')` answers `https://gitlab.lan/team/sub/app/-/commit/abcdef1234567`.
9. [unit] `commitHref` answers null for each of the addresses null, `http://github.com/acme/app/pull/42`, `javascript:alert(1)` and `https://github.com/acme/app`.
10. [unit] `commitHref('https://github.com/acme/app/pull/42', '../x')` answers null.
11. [unit] The mounted `ThreadTimeline` of a thread whose two worktrees each published, and of which only the second has a `prUrl`, renders one `thread-write-marker-commit`, with the address made from that `prUrl`.
12. [unit] `thread-write-marker-commit` has the `target` `_blank` and the `rel` `noopener noreferrer`.
13. [unit] `buildThreadTimeline` answers a null `commitHref` for a `discarded` result of a worktree with a `prUrl`.

### US-007

1. [unit] `readyPlan` answers the newest by `queuedAt` of two completed `PLAN` jobs.
2. [unit] `readyPlan` answers null when a completed `RUN` was queued after the newest completed `PLAN`.
3. [unit] `readyPlan` answers the plan when a `FAILED` `RUN` was queued after it.
4. [unit] `readyPlan` answers null for a `PLAN` in the state `FAILED` only.
5. [unit] `ticketDispatchQuery` with a plan of the repository `r1`, the feature `feature-x` and the `resultBranch` `feat/x` answers `{ command: 'RUN', repoId: 'r1', feature: 'feature-x', ref: 'feat/x', tickets: 'WEB-3' }` for the ticket `WEB-3`.
6. [unit] `ticketDispatchQuery` with a plan whose `resultBranch` is null answers no `ref`.
7. [unit] On the mounted ticket page with a completed `PLAN` and a later `FAILED` `RUN`, the link `ticket-fleet-dispatch` has the command `RUN` in its query.
8. [unit] On the mounted ticket page without jobs, the link `ticket-fleet-dispatch` has the command `PLAN` in its query.
9. [unit] The mounted dispatch page with the query `command=PLAN&tickets=WEB-3` renders `dispatch-write-spec` with the target `{ path: '/koda/threads/new', query: { ticket: 'WEB-3' } }`, for a viewer with `fleet.job.dispatch` and `thread.create` in the project `koda`.
10. [unit] That page renders no `dispatch-write-spec` without `thread.create`.
11. [unit] That page renders no `dispatch-write-spec` once a spec is chosen.
12. [unit] That page renders no `dispatch-write-spec` with the command `RUN`.
13. [unit] That page renders no `dispatch-write-spec` with the command `PLAN` and no ticket.
