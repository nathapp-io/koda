# Unified run history

Phase 3 follows [ticket work](./TICKET-WORK.md). Use the project Fleet route as the shared history for dispatches, schedules, threads and ticket-linked work. Keep existing job URLs, the project sidebar and the dashboard.

## What the page should answer

- What is running and what needs help? Put All, Active, Needs attention, Failed and Completed first. Keep exact states and repository, runner and requester controls in more filters. Allow filtering by schedule, thread or ticket association. A job can have several associations. An absent association does not prove a manual dispatch.
- What happened? Group feature and command with repository, runner, requester, queued time, elapsed execution time, cost, current phase and approval badge. Stack rows at phone widths. Keep running jobs first within the current page.
- What can I do? Open a job directly or inspect one row for ticket links, output, retry, cancellation and PR review. Reuse job permissions and confirmation semantics. Never imply a pending cancellation approval succeeded. Keep links to the originating thread, schedule and repository when authorized. Move repository configuration below history.

## Contracts and tradeoffs

The existing list API paginates 20 rows and accepts one exact state. Apply active and attention groups and association filters before counting and pagination. Active follows the existing state machine. Needs attention includes failed, crashed and escalated jobs and pending fleet approval asks. Failed and Completed are exact states. Combine with existing filters by intersection. Preserve project scope, deterministic ordering and existing clients.

Keep D460 from the [ticket design](../../superpowers/specs/2026-10-06-fleet-c9-ticket-work-products-design.md). Summary responses include a ticket count and omit ticket arrays and configuration details. Fetch only the selected job on demand. Never fetch detail for every row. Refresh on fleet jobs, approvals and resync. Discard late responses. Provide retry and a way to clear empty filters. Do not change execution, pricing, approval policy or data schema.

## Verification

Cover grouped queries, pagination, overlapping links, live updates, stale requests, action permissions, unsafe PR URLs, empty results and English and Chinese labels. Check browser navigation, narrow widths and keyboard access. Regenerate OpenAPI, run API and web checks, review the diff and monitor the dedicated PR.
