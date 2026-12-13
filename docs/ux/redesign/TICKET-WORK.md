# Ticket work experience

Phase 2 follows [guided dispatch](./GUIDED-DISPATCH.md). A ticket should answer three questions at a glance. What is happening? What can I do next? Where are the discussion, execution history and changes?

## Layout

Keep the title and Edit on one line where space allows. Put work guidance below the metadata in a wrapping strip with one primary link. Keep Fix PR and manual dispatch secondary. Below it, use a compact switcher for available runs, discussions and pull requests. Default to runs when present and preserve the selected view across refreshes. Show only populated views. Keep description, merged activity, mobile action jump and sticky properties in place. Editing hides work actions.

## Decisions

| Evidence | Suggested action |
| --- | --- |
| Active job | View progress for the newest active job |
| Latest failed execution | Inspect the failure before retrying |
| Completed implementation with a linked PR | Review or fix an open PR, view the result for a merge |
| Completed plan awaiting implementation | Implement through its owning discussion or prefilled dispatch |
| Published spec in a linked discussion | Open that discussion to plan |
| Other live discussion | Continue in the thread |
| Fresh ticket | Write a spec |
| Closed ticket | Keep history and result links available, suppress new work |

Use real job states and matched PR URLs. A path alone cannot establish publication. A completed run cannot close a ticket. The lifecycle rail remains independent. Preserve existing project permissions, repository checks and dispatch confirmation. Only show links to safe external PR URLs. Label the discussion list as recent because the endpoint is paginated.

## Data and validation

Use one permission-aware snapshot for rows and guidance. Debounce job events, refresh on resync and unlink, reject out-of-order responses, retain authorized rows on transient failure and offer retry without guessing a next step. Keep the ticket usable during a failure. No schema or API changes.

Cover active, failed, merged, discussion and plan paths, partial reads, permission loss and event refresh. Check both locales, keyboard navigation, a narrow viewport, title wrapping and unlinking. Run web checks and browser regressions before opening a separate PR.
