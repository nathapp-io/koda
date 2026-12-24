---
'@nathapp/koda-api': minor
'@nathapp/koda-web': minor
---

Mocks in workspace threads. The agent of a personal (workspace) thread can now publish and revise mocks, and its creator
opens them from the thread, comments on them, sends the comments to the agent, and renames, archives, restores and deletes
them. A workspace mock is private: only the thread's creator reaches it, whatever keys another person holds, and it
appears on no project page. It cannot be approved or published to a repository, because a workspace thread has no
checkout.

Four new global permissions, `mock.workspace.read`, `mock.workspace.create`, `mock.workspace.comment` and
`mock.workspace.manage`: on upgrade the seeded global Member role gets all four, roles that hold every permission already
have them, and a custom role needs them added by hand. The mock tools take no `project` argument, in a workspace thread as
in any other. This release includes one database migration, `20270213090000_mock_workspace_keys`, and the web and API must be
deployed together.
