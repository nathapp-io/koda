---
"@nathapp/koda-api": minor
"@nathapp/koda-web": minor
---

**A fleet flow now carries the tickets it delivers.**

- **Start with tickets:** tell the thread agent which tickets to bundle, or pick them in the Start flow dialog or the approval bar. The approval card lists them, and says when the spec names a ticket that is not on the list. Without a choice, the ticket of the thread is used.
- **Tickets follow the work:** they go in progress when the run starts, stops and questions are comments on them, and one merge moves all of them to Verify fix. A person still confirms the fix.
- **Fewer tickets made by koda:** a flow without tickets keeps one "Fleet flow" ticket for its feature, also over several flows, and the merge moves that one too.
- **Linked pull requests:** a pull request that a person or an agent links to a ticket is followed when its repository is connected to the project. For a link made before this version, remove it and add it again.
- **Open boards:** a board or ticket page that is open shows a pull request change or a merge without a reload.
- **Approval card:** the title of a ticket can no longer hide or imitate other lines of the card that starts a flow.
