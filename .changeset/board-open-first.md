---
"@nathapp/koda-api": minor
"@nathapp/koda-web": patch
---

**The ticket board and ticket page show what needs you.**

- **Board:** open tickets load first, newest first, and finished ones after them. Before, the oldest 100 came first, so a project with more tickets hid its newest. When there are more, the board says how many it shows.
- **Ticket picker:** suggestions come from the open tickets, newest first.
- **Ticket page:** in Verify fix, the decision on the fix is the main button, not an old failed run. A closed or rejected ticket no longer asks for work.
- **Cards** show the state of GitLab merge requests too.
- **API:** `GET /projects/:slug/tickets` takes `order=open_first`. Without it, the order is as before.
