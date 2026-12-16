# Koda Web UI/UX audit program

**Single source of truth for audit order, scope, decisions and progress.** Started 2026-12-16 on main at c774a679c. The [redesign plan](../redesign/MASTER-PLAN.md) owns implementation history. Link existing work and [prior findings](../redesign/AUDIT-2026-11.md) by ID where available. Reproduce on the current build before carrying findings forward.

## Resume here

**Initial review covered all 47 features.** No feature is queued or verified. Each tracker records the remaining checks. Blocked means at least one required verification step remains, including authenticated end-to-end testing on a named build. [Browser evidence and limits for 09–47](browser/README.md).

Continue verification with [15 Repository configuration](15-repo-config/AUDIT.md) for draft loss, [28 Knowledge base](28-kb/AUDIT.md) for results arriving out of order, [30 Code intelligence](30-code-intel/AUDIT.md) for failed lookups and [37 Invitation acceptance](37-invitation/AUDIT.md) for silent validation. Replay pending requests across [09 Flows](09-flows/AUDIT.md), [44 Outbox](44-outbox/AUDIT.md) and the earlier supervision features. Follow each feature’s Next session checklist. Keep one active row during verification.

**Live verification started.** [First koda-test pass](live/2026-12-16-koda-test.json) on v0.5.13 at 4f5ebe1f6 reproduced 06-01, 11-01, 12-01, 40-01 and 46-01. Empty sign-in validation passed in both languages. These partial checks leave feature scores and open counts unchanged.

## Where to update

The master index owns feature order, page coverage, status and score. Each linked AUDIT.md owns that feature’s findings, evidence, fixes, retests and dated handoffs. Create it when work starts. Keep future program-wide decisions here. Reference shared findings by ID from affected features.

Use headings like `### 07-01 · P1 · Summary`. Append ` · Closed` after documented closure and remove it on reopening. Update the index counts from the feature tracker. The checker validates counts, IDs and page assignments.

## Coverage and order

Each row owns one user goal across its entry points. Page stems are relative to apps/web/pages with .vue omitted and P standing for [project]. A dash in Pages means an embedded or shared feature. Other dashes mean unassessed. Open counts run P0 through P4. Run `node docs/ux/audits/check.cjs` from the repository root for current totals and missing or duplicate page ownership. Reconcile new dialogs, tabs, role gates and navigation links manually at intake and after each release. Split independently completable work into additional stable IDs. Preserve existing IDs.

| ID | Feature | Pages | Required journey and embedded surfaces | Status | Open | Score |
|---|---|---|---|---|---|---|
| 01 | [Threads](01-threads/AUDIT.md) | threads/index threads/new threads/[id] P/threads/index P/threads/new P/threads/[id] | Find and pin a conversation, choose audience, model and access, compose, attach, steer, review, stop, move, publish and resume | Blocked | 0/1/3/0/0 | — |
| 02 | [Inbox and approvals](02-inbox/AUDIT.md) | approvals P/approvals | Filter by scope, inspect frozen changes and expiry, decide or reject, reconcile outcomes with Threads after refresh | Blocked | 0/1/4/0/0 | — |
| 03 | [Ticket board](03-board/AUDIT.md) | P/index | Scan lanes, filter, page, open and create tickets, recover from interrupted creation | Blocked | 0/2/4/1/0 | — |
| 04 | [Ticket detail](04-detail/AUDIT.md) | P/tickets/[ref] | Change status, recover from rejected transitions, edit properties, comment, watch, inspect activity, start work and return from a linked run | Blocked | 0/2/5/0/0 | — |
| 05 | [Dispatch](05-dispatch/AUDIT.md) | P/fleet/dispatch | Choose ticket, repository, runner, spec and cost limits, confirm once and recover from refusal | Blocked | 0/3/4/0/0 | — |
| 06 | [Run history](06-history/AUDIT.md) | P/fleet/index | Filter jobs, compare status and navigate back without losing position | Blocked | 0/3/4/0/0 | — |
| 07 | [Run inspector](07-inspector/AUDIT.md) | P/fleet/jobs/[id]/index | Follow story graph, progress, rulings, approvals, retries and results | Blocked | 0/3/3/0/0 | — |
| 08 | [Log viewer](08-logs/AUDIT.md) | P/fleet/jobs/[id]/logs | Follow live logs, pause, filter, copy and reconnect after interruption | Blocked | 0/1/6/1/0 | — |
| 09 | [Flows](09-flows/AUDIT.md) | P/flows/index P/flows/[id] | Start from thread, inspect steps, answer questions and recover a stalled flow | Blocked | 0/1/0/0/0 | — |
| 10 | [Dashboard](10-dashboard/AUDIT.md) | index projects/index | Handle empty workspace, find urgent work, return to project and check redirect | Blocked | 0/0/0/1/0 | — |
| 11 | [Project setup](11-setup/AUDIT.md) | projects/new | Create project, handle pending creation and finish setup checklist | Blocked | 0/0/2/0/0 | — |
| 12 | [Project settings](12-project-settings/AUDIT.md) | P/settings | Edit defaults, dispatch, knowledge, memory, VCS and web settings, confirm destructive changes | Blocked | 0/1/2/0/0 | — |
| 13 | [Membership](13-membership/AUDIT.md) | — | Invite, revoke and change member roles from project settings, verify access changes | Blocked | 0/0/2/1/0 | — |
| 14 | [Repositories](14-repositories/AUDIT.md) | P/repos admin/fleet/repos | Add, import and connect repositories, validate reachability, review rules and overrides | Blocked | 0/0/1/0/0 | — |
| 15 | [Repository configuration](15-repo-config/AUDIT.md) | P/fleet/repos/[id]/config | Edit files, preserve unsaved work, preview diff, create configuration PR and inspect status | Blocked | 0/1/0/0/0 | — |
| 16 | [Agents](16-agents/AUDIT.md) | agents P/agents | Find, create and assign agents, inspect readiness, roles and deletion consequences | Blocked | 0/0/1/0/0 | — |
| 17 | [Models and access](17-models/AUDIT.md) | admin/fleet/model-access | Check availability, distinguish defaults from explicit choices and verify picker feedback after access changes | Blocked | 0/0/1/0/0 | — |
| 18 | [Provider keys](18-provider-keys/AUDIT.md) | admin/fleet/provider-keys | Compare project and global keys, replace or revoke with masked feedback | Blocked | 0/0/1/0/0 | — |
| 19 | [Runner registry](19-runners/AUDIT.md) | admin/fleet/runners | Enroll, edit capabilities and diagnose offline or incompatible runners | Blocked | 0/0/1/0/0 | — |
| 20 | [Fleet credentials](20-credentials/AUDIT.md) | admin/fleet/credentials | Identify credential scope, change bindings and recover from invalid configuration | Blocked | 0/0/0/0/0 | — |
| 21 | [Fleet overview](21-fleet-overview/AUDIT.md) | admin/fleet/index P/fleet/overview | Compare capacity, availability and drill into affected jobs across scopes | Blocked | 0/0/0/1/0 | — |
| 22 | [Budget policies](22-budgets/AUDIT.md) | admin/fleet/budgets P/fleet/budgets | Set limits, understand usage and overrides, recover paused jobs | Blocked | 0/0/1/0/0 | — |
| 23 | [Schedules](23-schedules/AUDIT.md) | P/fleet/schedules/index P/fleet/schedules/[id] | Choose timing and timezone, preview next run, pause and inspect history | Blocked | 0/0/1/0/0 | — |
| 24 | [Analytics](24-analytics/AUDIT.md) | admin/fleet/analytics P/fleet/analytics | Compare date ranges, units, empty charts, totals and accessible alternatives | Blocked | 0/0/0/0/0 | — |
| 25 | [Project search](25-search/AUDIT.md) | P/search | Search, refine, handle no matches, navigate results and restore query | Blocked | 0/0/1/0/0 | — |
| 26 | [Navigation](26-navigation/AUDIT.md) | — | Exercise sidebar, mobile drawer, breadcrumbs, project switcher, command palette, deep links and browser history | Blocked | 0/0/0/1/0 | — |
| 27 | [Labels](27-labels/AUDIT.md) | P/labels | Create, recolor, rename and remove labels without relying on color | Blocked | 0/0/1/0/0 | — |
| 28 | [Knowledge base](28-kb/AUDIT.md) | P/kb | Add document, follow indexing, search and assess results and verdicts | Blocked | 0/1/1/0/0 | — |
| 29 | [Memory](29-memory/AUDIT.md) | P/memory | Inspect provenance and project scope, filter and review available actions | Blocked | 0/0/1/0/0 | — |
| 30 | [Code intelligence](30-code-intel/AUDIT.md) | P/code-intel | Check repository selection, indexing progress, stale data and unavailable states | Blocked | 0/1/0/0/0 | — |
| 31 | [Timeline](31-timeline/AUDIT.md) | P/timeline | Scan chronology, distinguish actors and open the relevant work | Blocked | 0/0/1/0/0 | — |
| 32 | [Skills](32-skills/AUDIT.md) | admin/skills | Add sources, inspect sync and verify project skill selection | Blocked | 0/0/1/0/0 | — |
| 33 | [MCP and tool settings](33-tools/AUDIT.md) | — | Configure project tools, review pending tools and explain unavailable prompts or resources | Blocked | 0/0/1/0/0 | — |
| 34 | [Approval policies](34-policies/AUDIT.md) | admin/approval-policies P/approval-policies | Compare inherited rules, edit scope and understand who will decide | Blocked | 0/0/1/0/0 | — |
| 35 | [Notifications](35-notifications/AUDIT.md) | notifications settings/notifications | Use bell and list, mark read, follow deep links and change delivery preferences | Blocked | 0/0/0/0/0 | — |
| 36 | [Sign-in and registration](36-sign-in/AUDIT.md) | login register | Create account, authenticate, handle validation and second factor, restore intended destination | Blocked | 0/0/0/0/0 | — |
| 37 | [Invitation acceptance](37-invitation/AUDIT.md) | invite/[token] | Check signed-out and signed-in paths, wrong account and expired invitation | Blocked | 0/1/0/0/0 | — |
| 38 | [Password recovery](38-password-recovery/AUDIT.md) | forgot-password reset-password/[token] | Request reset, handle expired or used links and return to sign-in | Blocked | 0/0/1/0/0 | — |
| 39 | [Account](39-account/AUDIT.md) | settings/account | Edit profile, manage sessions, two-factor setup and recovery codes | Blocked | 0/0/0/1/0 | — |
| 40 | [User administration](40-users/AUDIT.md) | admin/users | Create users, inspect status, change access and handle insufficient privileges | Blocked | 0/0/1/0/0 | — |
| 41 | [Roles](41-roles/AUDIT.md) | admin/roles | Review permission matrix, edit bindings and confirm impact | Blocked | 0/0/1/0/0 | — |
| 42 | [Security administration](42-security/AUDIT.md) | admin/security | Review policy state, changes and lockout prevention using test identities | Blocked | 0/0/1/0/0 | — |
| 43 | [Audit log](43-audit-log/AUDIT.md) | admin/audit | Filter events, inspect actor and outcome and retain context on return | Blocked | 0/0/1/0/0 | — |
| 44 | [Outbox](44-outbox/AUDIT.md) | admin/outbox | Identify failed delivery, inspect details and check recovery feedback | Blocked | 0/1/0/0/0 | — |
| 45 | [Service objectives](45-objectives/AUDIT.md) | admin/slos | Interpret thresholds, missing observations and breach status | Blocked | 0/0/1/0/0 | — |
| 46 | [Shared design system](46-design-system/AUDIT.md) | — | Review typography, density, tokens, controls, dialogs, notifications, theme and locale across audited features | Blocked | 0/0/1/0/0 | — |
| 47 | [Application recovery](47-recovery/AUDIT.md) | — | Exercise error.vue, permission loss, session expiry, offline recovery, not found and unsaved navigation | Blocked | 0/0/0/0/0 | — |

## Operating procedure

1. **Discover.** Confirm current revision, deployed build, feature flags, locale and authorized test identities. Read the row, existing report, [navigation](../navigation-map.md), [patterns](../component-patterns.md), [tokens](../design-tokens.md), [templates](../page-templates.md) and relevant redesign slice. Compare route files, actual navigation, component entry points and role gates. Assign newly discovered surfaces a row. Record where a journey starts, what success looks like and what must be preserved on failure.
2. **Audit.** Create NN-slug/AUDIT.md from [the template](TEMPLATE.md). Walk the primary task unaided, then test interruption, cancellation, recovery and alternate roles. Record steps, time to meaningful feedback, extra clicks, focus transitions and mistakes where measured. Compare the screen with underlying state and refresh. Distinguish reviewer judgments from observed user behavior. Use synthetic data, mask secrets and avoid production writes. Prefer controlled responses for deterministic errors.
3. **Review.** Lead with consequential issues. Give every finding a stable ID, evidence type, severity, affected role, reproduction, impact, proposed change and testable acceptance criteria. Include screenshots or a short before/after sketch for layout changes. Link a shared issue to one owning row and reference it from others. Record strengths to preserve. Present tradeoffs for review before changing product behavior.
4. **Remediate.** For approved findings record owner, linked change, regression test and target build. Fix the shared component once when appropriate. Include English and Chinese copy, keyboard behavior and responsive states. Track rejected or deferred work with rationale, decision maker and revisit trigger. Do not turn an unverified fix into a pass.
5. **Verify.** Replay original steps and adjacent flows on a named fixed build. Attach before/after evidence, test results and residual risks. Reopen regressions. Repeat the route check and update the index row and dated feature handoff together at every handoff. Keep progress here even if an issue tracker is unavailable.

### State and completion rules

Queued → Active → Reviewed → Fixing → Retest → Verified. Use Blocked for missing prerequisites and leave a resume instruction. A feature can go straight from Reviewed to Retest when no fixes are needed. Only one Active row at a time. Reviewed requires evidence or a justified exclusion for every required journey. Pending tests stay visible. The reviewer maintains the ledger, the product owner decides behavioral changes and the implementer supplies fix evidence.

Verify only with all applicable checks complete, zero open P0/P1, at least 90/100 and explicit disposition for every lower priority issue. A newly reproduced regression reopens its row. Close the program once every row is verified and cross-feature checks pass. Publish the final coverage, remaining accepted risks and retest triggers here.

### Review matrix

- Exercise first use, returning and experienced users. Compare authorized, read-only, denied and administrative paths where applicable. Check deep links and browser navigation across roles.
- Cover 320, 390, 768, 1280 and 1440 CSS px, light and dark, English and Chinese, long content and 200% zoom. Use keyboard, pointer, touch, mobile keyboard and a screen reader. Record actual devices and browser versions. Distinguish emulation and desktop resizing from physical devices.
- Check discovery, navigation, visual hierarchy, copy, interaction, loading, empty, partial, success, errors, retries, offline/reconnect, stale data, large datasets and perceived performance. Test slow submissions, duplicate activation, interrupted work and permission changes. Apply WCAG 2.2 AA checks including contrast, reflow, names, focus order, status announcements and target size. Supplement automated checks with manual review.
- For agent work verify audience isolation, model and runner availability, permissions, cost and limits, queued versus running states, stop and retry, proposal versus execution and final outcome. Reconcile related events by stable IDs across reload and another tab. Record unavailable states without inferring success or denial.
- Test the main task across widths. Choose high-risk combinations for secondary cases and record the sampling rationale. Label evidence as live, isolated browser, automated test, source or hypothesis. Never infer full-page usability from component tests.

### Severity and scoring

P0 blocks critical work or risks irreversible harm. P1 materially compromises a core decision or task. P2 causes recoverable friction or confusion. P3 is a localized inconsistency. P4 is optional polish. Track confidence separately from severity. Escalate P0 immediately and prioritize P1 before cosmetic changes.

Rate each applicable dimension from 0 to 4 (blocked, major difficulty, recoverable friction, minor friction, clear completion). Calculate 100 × sum(weight × rating) / (4 × sum of applicable weights). Record why any dimension is inapplicable. Leave incomplete reviews unscored.

| Dimension | Weight |
|---|---:|
| Intent, completion and journey | 25 |
| Information architecture, hierarchy and copy | 15 |
| Interaction, feedback and state visibility | 15 |
| Error prevention and recovery | 10 |
| Accessibility | 10 |
| Responsive behavior | 10 |
| Visual and design consistency | 10 |
| Perceived performance | 5 |

### Cross-feature verification

After the relevant rows are reviewed, replay invitation → project setup → first ticket, ticket → dispatch → run → logs → ticket, thread → approval → outcome → inbox, notification → deep link → return, and model or permission change → affected action. Check identity, scope, preserved drafts, status wording, back navigation, focus and duplicate events. Record results here with build and links. All five journeys are pending.

## Decision and handoff log

- 2026-12-16 · Inventoried 60 Nuxt page files and added embedded workflows. Prioritized agent supervision and ticket work before administration. Began 01 with isolated browser evidence. No product changes approved or applied.
- 2026-12-16 · Advanced to 02 at user request. Recorded 20 isolated Inbox cases, five findings and 564 passing tests. Live expiry handling and cross-tab outcomes remain unverified. No product changes.
- 2026-12-16 · Advanced to 03 at user request. Logged seven findings from ten browser cases. No board reorder control found. Assigned status transition checks to 04. No product changes.
- 2026-12-16 · Advanced to 04 at user request. Ten isolated browser cases exposed seven findings. Prioritize held requests incorrectly reported as complete and stale edit payloads. Verify both against live data before closure.
- 2026-12-16 · Advanced to 05 at user request. Recorded seven Dispatch issues across ten browser cases and a separate timing experiment. Verify conflict classification, repeated approvals and result attribution before closure. No real jobs submitted.
- 2026-12-16 · Advanced to 06 at user request. Seven findings from ten Chromium cases. Recheck retry and cancellation in 07. Track the shared Select issue under [06-01](06-history/AUDIT.md) and verify related consumers in 46. The comparison changed only the in-memory fixture.
- 2026-12-16 · From [07 Run inspector](07-inspector/AUDIT.md) onward, keep session history in the feature tracker. The master index retains earlier handoffs for continuity.
- 2026-12-16 · Completed the initial isolated pass for 09–47. Added 39 linked trackers, 290 browser cases and 51 restricted entry checks. All rows await live verification. No production actions or fixes.
