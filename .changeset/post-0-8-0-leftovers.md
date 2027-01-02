---
"@nathapp/koda-api": patch
"@nathapp/koda-web": patch
"@nathapp/koda-runner": patch
---

**Small fixes after the review of v0.8.0.**

- **Notifications:** an e-mail or Telegram message that waited is no longer sent to someone who lost access to its project meanwhile.
- **Daily digest and reminders:** they also come on a day whose clock change skips their time, at midnight for example.
- **CI rerun:** a repository with 100 or more open pull requests no longer collects runs that koda reads again on every pass.
- **Outgoing requests:** webhooks, watched environments, a project's MCP servers and GitLab hosts cannot be reached through the NAT64 or 6to4 form of a private address. Public addresses behind NAT64 still work.
- **Runner:** a runner that is started inside a job no longer claims that a service starts it again.
- **Reminders:** a page click is not lost when the list refreshes at the same moment, and the list needs fewer database reads.
- **Forms:** the two periods of a heartbeat have names for screen readers, and the errors of the heartbeat, environment and reminder forms are tied to their fields.
- **Telegram and invites:** a wrong clock in the browser no longer ends the wait for the Telegram code, and a double click on *Resend* sends one invite.
