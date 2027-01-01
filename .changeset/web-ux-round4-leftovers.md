---
"@nathapp/koda-web": minor
---

**Small corrections in threads, tickets and project settings.**

- **Tickets:** *Dispatch* proposes a run when the ticket has a finished plan, instead of another plan. Without a spec, the form offers to write one from the ticket.
- **Threads:** a closed session and missing publish actions are explained. A flow shows its title, state, spend and start time, and a published commit links to the forge.
- **Members:** people with the global permission `user.read` get suggestions when they add a member. Invites show whether they are pending, accepted, cancelled or expired, and offer *Resend* and *Cancel* only where the API accepts them.
- **Jobs:** *Requeue* is no longer offered for a thread job, which the API always refused.
- **Settings:** the SearXNG address form has the same look as the other forms.
