# Project repository management

Phase 5 of the [workflow redesign](./GUIDED-DISPATCH.md).

## Problem

The project table hides configuration behind the repository name. A user must find the same repository in the global registry to check access or adjust automation. On a phone, identity, import status and dispatch occupy different parts of a wide table.

## Interaction

1. Keep the project Repositories destination. Give each repository a labelled row that stacks on narrow screens. Show provider, host, default branch, review state and issue import activity together. Filter loaded rows by name, host or branch and keep pagination available.
2. Provide explicit Configuration and Dispatch links with the repository selected. Keep existing URLs. Respect project permissions for each action.
3. Check access only on request. Distinguish unchecked, checking, awaiting approval, failed requests and actual forge results. Never probe on mount, expansion, registration or filtering.
4. Expand automation in place for connected repositories. Reuse the admin controls for auto-review, detected checks, unprotected branches and comment commands. Keep existing confirmation and approval flows. Read instance defaults only when needed. Never show secret generation, rotation, deletion or instance settings in the panel.
5. Keep issue import controls visible for authorized readers. Disable writes until settings arrive. Offer retry after a failed read without hiding repositories.

## Boundaries and verification

The project list requires project `fleet.repo.read`. The global registry is never loaded here. Registration, live checks and automation retain their existing global permissions. Import actions keep their project VCS permissions. No changes to APIs, schedules, secrets or data storage.

Test restricted users, approval responses, project changes, failed imports, pagination and filtering. Check keyboard controls, localized labels, desktop and phone widths. Use a stubbed forge response to exercise checks without contacting a real provider.
