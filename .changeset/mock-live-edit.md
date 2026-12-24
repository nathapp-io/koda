---
'@nathapp/koda-api': minor
'@nathapp/koda-web': minor
---

Live edit in the mock viewer. A switch sends each of your comments to the thread's agent as you save it, and holds them
while the agent is working so that they go as one message. A sent comment shows that the agent is working on it, and
"Follow latest" shows the new version as it arrives, keeping the scroll position.

The comment send route takes an optional `{ mine: true }`, and a mock reports whether its thread has an open turn.
A comment edited while it is being sent is no longer marked sent with the older text.
Includes the migration `20270212090000_mock_comment_last_actor`.
