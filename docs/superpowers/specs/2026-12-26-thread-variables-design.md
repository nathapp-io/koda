# Job variables in threads: design

Status: approved by the owner on 2026-12-26, with the decisions in section 3. Not built.

## 1. Intent

A `low` secret with the job-variable delivery reaches RUN, FIX and AGENT jobs as an environment variable. Threads get none, so an agent that can run a command in a job cannot run the same command in a thread: a test database, a package registry, a deployed test service.

**Goal:** the commands an agent runs in an Ask or Full thread get the variables a job would get.

**Non-goals**

- External (ACP) agents such as Claude Code and Codex, in threads or in jobs.
- `standard` secrets. An agent cannot use one without seeing it until masked variables exist.
- Removing values from transcripts. `low` means that agents, and people who can read their output, may see the value.
- Ending open sessions when a secret changes.

**Anti-goal:** a value must never reach a thread that may not run commands, or a scope it does not belong to.

## 2. What the person sees

- An Ask or Full thread behaves as before; its commands find the variables.
- The secret form says that threads get them, and which do not.
- When the values cannot be read, the thread does not start. The message is marked as not answered and says why: "The secret store cannot be reached, so the thread did not start. Send the message again."

## 3. Decisions

| Question | Decision |
|---|---|
| Which threads? | Repository and project threads, in mode `ask` or `full`, with a native agent. Not `read`, not workspace threads, not Publish or Discard. |
| Which secrets? | A repository thread: its repository over its project over global, as a job. A project thread: its project over global. Never a repository's own secret, because one session works on several repositories. |
| External agents? | None. koda could only give the values to the agent program itself, so a secret with a provider key's name would change the account it runs on. nax gives job variables to no external agent in a job either. |
| The store is down? | The session does not start, like a job. Starting without the values would leave commands failing for no visible reason. |
| The runner's own forge variables? | Removed from thread commands (`GH_TOKEN`, `GITLAB_TOKEN` and the others a job does not get). Today a thread's commands inherit the runner's whole environment. |
| A secret is rotated or disabled? | The next session gets the change. A session stays open until it is idle, closed or changes mode. |

## 4. How it works

A thread session is a job (`THREAD`) with a lease, so the existing exchange is used: the runner puts the job in `variableRequests` of a sync, the API answers with every variable or a reason. No new message, nothing stored, and every session start asks again.

- **The API decides.** It reads the thread behind the job under the job's lock, when it admits the request and again when it records the hand-out. A thread that was moved to `read` meanwhile gets nothing.
- **The runner** gives the values to nax-agent as `commandEnv` when it opens the session. They reach the agent's Bash commands, not the runner's process, MCP servers or koda's own tools. `stripEnvVars` removes the forge variables. nax-agent refuses both options for a `read` session, so neither is passed there.
- **Placement.** Runners report a new capability, `threadVariables`. A thread that takes variables, with one in its scope, waits for such a runner, with the existing reason `job_variables`.
- **Versions.** An API that predates this answers a thread `not_eligible`; the runner reads that as "none" and opens the session. An older runner never asks.

nax-agent 0.96.22 refuses some names in `commandEnv`: `PATH`, `HOME`, `TMPDIR`, `TMP`, `TEMP`, `NODE_OPTIONS`, `NAX_*`. koda already refuses all of them for a job variable.

## 5. The provider key socket

A job's nax fetches model keys from a socket named in `KODA_PROVIDER_CRED_SOCKET`. The agent's shell and the quality commands inherit that variable. The job profile adds it to `quality.extraStripEnvVars`, which nax adds to the repository's own list instead of replacing it.

## 6. Limits to state in the guide

- A value that a command prints is in the thread, for everyone who can read it, and goes to the model provider.
- After a leak, disabling the secret does not reach an open session. Switch the thread to Read or archive it, and replace the secret where it was issued.
