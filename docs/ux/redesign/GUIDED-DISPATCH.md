# Guided Fleet Dispatch and schedules

## Goal

A developer arriving from a ticket, repository, completed plan or PR can see what will run, where it will run and what it may cost before committing. Keep the project sidebar and the existing dispatch URL. This is the first slice of the workflow redesign. Ticket execution, combined run history, inbox, repository management, search and sidebar consolidation remain separate follow-ups.

## Design constraints

The [dispatch design](../../superpowers/specs/2026-09-29-fleet-s1-dispatch-design.md) uses repository and feature to exclude conflicting work. The [ticket design](../../superpowers/specs/2026-10-06-fleet-c9-ticket-work-products-design.md) requires a repository spec for planning. Keep both invariants. Leave execution, budget enforcement, permissions, approvals and conflict resolution on the server.

## Interaction

1. Choose Plan, Implement, Review PR or Fix PR at the top. Use a native selector on narrow screens and direct choices on wider screens. Preserve the existing Implement default and validated deep links. Show a short explanation and name the action on the submit button.
2. Preselect a repository only when the complete list has one choice. Show the effective default branch as a hint and omit a blank ref from the request. Never replace an unresolved explicit repository with another repository.
3. For Plan, put the spec picker before the editable feature. Allow manual paths when discovery fails or is incomplete. Derive a feature from a known spec or a linked ticket reference when possible. Respect prefilled and manual names. Drop stale spec selections when the repository or ref changes. For Implement show feature and optional tickets. For PR work ask for the PR number and exclude hidden fields from the request.
4. Keep spending and command permissions visible. Show recommended profiles and automatic placement in a compact expandable section. Open the section for validation errors. Keep manual pin and label selection mutually exclusive. Preserve the existing duplicate job link and explicit open-PR acknowledgement.
5. For an eligible Implement request, offer Schedule alongside the one-time action. Open the existing schedule editor with a copy of supported settings. Scheduling requires its own create permission. Tickets cannot be represented by schedules, so explain the limitation. No dispatch is sent when opening or saving a schedule. Keep existing cron presets, timezone preview, per-run cap, no-progress limit and approval handling. Cancelling returns to the unchanged dispatch form.
6. Share profile controls across both forms. Retain distinct validation and request mapping for one-time and recurring work. Never change existing schedules' repository or feature during editing.

## Layout and state

On wide screens put the task on the left and run settings with the submit actions on the right. Stack those groups at smaller widths. The selected action is exposed with aria-pressed. The profile and runner disclosure reports aria-expanded and leaves fields registered for validation. Labels, guidance and validation messages ship in English and Chinese.

For more than eight specs, show a case-insensitive path filter that retains the current selection and manual entry. Ignore stale discovery responses. Blank paths can follow the current feature until the user enters a custom path. A manually entered `.nax/features/<name>/spec.md` can also suggest the name. Manually entered names and deep links take precedence.

Both schedule creation and editing may return an approval request. Open the request in the project inbox and keep the pending record out of the schedule list. Only a completed save should show the success state. A user who can create but cannot list schedules stays on the dispatch page after saving.

## Follow-up designs

| Next area | First interaction to improve | Boundary to preserve |
| --- | --- | --- |
| Ticket execution | Show the next available action beside linked discussions, specs, jobs and PRs | Derive the action from actual state and permissions |
| Runs | Show standalone jobs and expandable flow stages together | Keep retries, orchestration and cost attribution distinct |
| Inbox and home | Group updates with time-sensitive approval requests | Marking an update read must never decide a request |
| Repositories | Put access checks, configuration and automation beside the project repository | Keep global credential controls administrative and live checks explicit |
| Project knowledge | Search documents, memory, code and tickets from one query | Authorize each source independently and identify partial results |
| Navigation | Expose the consolidated destinations after their workflows ship | Preserve deep links, keyboard access and the mobile drawer |

## Verification

Exercise deep links, switching actions and repositories, manual overrides, profile defaults, failed discovery, invalid placement, permission gates, ticket exclusions and schedule creation. Check English and Chinese labels, keyboard controls, mobile layout and actual API payloads. Run web tests, lint, type check, production build and focused Chromium journeys.
