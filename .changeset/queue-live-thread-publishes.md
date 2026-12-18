---
"@nathapp/koda-runner": patch
---

A thread `THREAD_PUBLISH` accepted while another publication of the same session is running is now queued and runs after it, one at a time in order, instead of being answered `ok` and then rejected `publishing`; on a project thread the second worktree is no longer silently dropped (#687). The queue holds at most 16 publications, and past that a command is still refused `publishing`.
