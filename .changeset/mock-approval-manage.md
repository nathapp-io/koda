---
"@nathapp/koda-api": minor
"@nathapp/koda-web": minor
---

People can now approve one version of a mock and manage their mocks. In the mock viewer, approve the version on screen or withdraw the approval; an approval policy can require a second approver, and an approved version keeps its document. The viewer's Manage menu renames, archives, restores and deletes a mock: an archived mock is read-only until it is restored, and a delete removes its versions, comments and stored documents for good. A new project Mocks page, linked in the sidebar, lists the project's mocks with filters for status, approval and open comments, and a ticket shows the mocks of its threads. Two new permissions, `mock.approve` and `mock.manage`: on upgrade the seeded Developer role gets both for mocks of the threads it created, roles that hold every permission already have them, and a custom role needs them added by hand; `mock.manage` also covers deleting another person's comment. Dropdown menus in the web, which did not open when clicked, now open. This release includes one database migration, `20270205090000_mock_approval`.
