---
"@nathapp/koda-api": minor
"@nathapp/koda-web": minor
"@nathapp/koda-runner": minor
---

Publishing a thread's worktree now commits the approved version of each of the thread's mocks as `.nax/features/<feature>/mocks/<slug>.html`, and approving a newer version makes the worktree unpublished again. When the mocks cannot be written the publish still succeeds, and the thread says why they were left out. This release adds two database migrations (`20270206090000_worktree_mock_set`, `20270207090000_thread_turn_mock_set`). Runners must be updated to write mocks (capability `threadMocks`); an older runner still publishes without them.
