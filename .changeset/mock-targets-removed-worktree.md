---
"@nathapp/koda-api": patch
"@nathapp/koda-web": patch
---

A mock with no chosen repositories no longer falls to the thread's other repositories when the one repository whose spec says it changes UI is closed, for example after its pull request merged. A repository that is no longer open in the thread still counts, both as having said `UI impact: changes` and as a chosen target. A repository that already received a mock this way has the file removed at its next publish by a runner that writes mocks. The Manage menu now offers Target repositories with a single open repository when the thread has a closed one.
