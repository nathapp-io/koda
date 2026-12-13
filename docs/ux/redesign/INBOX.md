# Unified inbox and approvals

Phase 4 follows [Run history](./RUN-HISTORY.md). Give people one Inbox in the sidebar, a way to switch between updates and decisions, and enough context to know where a request belongs before opening it.

## Navigation and permissions

Keep /notifications, /approvals and /{project}/approvals and their existing deep links. Open approvals first for a global decision maker and notifications for everyone else. Keep the bell, approval badge, project navigation, preferences and policy management. Use the existing global mayDecide check, including narrowed grants. Offer project shortcuts from visible pending counts and keep the current project explicit. Preserve project-only access without promoting a project grant to a global one.

The common header shows unread notifications separately from visible pending requests. A request the user raised can be pending without being theirs to decide. Never add counts together. Reuse the signed-in user's header data, avoid a new poller and clear refused counts. The approval engine and notification service have different ordering, access rules and lifecycles. Keep their lists independently paginated.

## Triage

- Notifications show category, readable time, unread and resolved state. Allow marking one item read without navigating and keep mark-all confined to notifications. Preserve safe internal destinations. Ignore late filter responses and recover when the last unread item leaves a page.
- Approvals lead with Pending in expiry order on each page. Offer all statuses and a server-side filter for the caller's own requests. Keep paging available beyond the first 100 pending requests. Show the project, requester, expiry, status and an explicit expand control. Keep the signed-in user's own requests distinct from requests awaiting review.
- Load detail only on demand. Preserve deep-linked rows and refresh settled outcomes, including when an open request disappears from Pending. Do not act from a stale or mismatched project panel. Decisions remain in the existing confirmation flow. Never decide in bulk.

## Verification

Test permission combinations, delayed responses, pages beyond the first, live settlement, unsafe links and project scoping. Check English and Chinese copy, desktop and phone widths, keyboard access and the existing notification and Fleet approval journeys. No API or schema changes.
