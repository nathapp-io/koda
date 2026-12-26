---
"@nathapp/koda-api": minor
"@nathapp/koda-runner": minor
"@nathapp/koda-web": minor
---

Commands in Ask and Full threads now get job variables. A repository thread gets what a job of its repository gets; a project thread gets its project's and the global secrets. Threads with an external agent, such as Claude Code or Codex, do not receive them, and a thread does not start when the secret store cannot be read. Upgrade the API first, then the runners: until its runner is upgraded, an Ask or Full thread with a variable in scope waits.

- **Check before upgrading:** with the native agent, commands in Ask and Full threads no longer inherit the runner's forge variables (`GH_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_TOKEN`, `GITLAB_TOKEN`, `GL_TOKEN`, `NAX_FORGE_TOKEN`, `NAX_FORGE_TOKEN_FILE`, `NAX_FORGE_IDENTITY`, `NAX_FORGE_LOGIN`, `NAX_FORGE_USER_ID`, `KODA_PROVIDER_CRED_SOCKET`). Threads with an external agent still inherit the runner's whole environment. A command that needs a forge token can read a koda secret saved under another name from a script; see the runner page.
- With nax 0.96.22 or newer, the commands of nax jobs no longer receive `KODA_PROVIDER_CRED_SOCKET`.
