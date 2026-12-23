---
"@nathapp/koda-api": patch
"@nathapp/koda-web": patch
---

People can now comment on a thread's mocks. In the mock viewer, press Comment and click an element inside the mock, or comment on the whole mock. Open comments on elements are drawn on the mock as numbered pins. A comment is plain text: it is shown as typed, with no formatting. You can reply, resolve and reopen comments, and edit or delete your own. The thread shows how many comments are open on each mock.

"Send to agent" posts the open comments that were not sent yet into the thread as one message (up to 50 at a time). A sent comment goes back to unsent when it is edited, answered by a person or reopened, so the agent gets it again. The agent can read the comments, reply to them and resolve them with `koda_list_mock_comments` and `koda_reply_mock_comment`, and revise the mock. If your own thread messages need approval, so does a send, and the comments are marked as sent once it is approved.

One new permission, `mock.comment`. The seeded Developer role gets it on upgrade, and roles that hold every permission already have it. A custom role that names permissions one by one needs it added by hand.

Comment text is cleaned of control, invisible and direction-changing characters before it is stored or sent to the agent.

This release includes four database migrations.
