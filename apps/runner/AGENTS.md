# Agent Instructions

This file is auto-generated from `.nax/context.md`.
DO NOT EDIT MANUALLY — run `nax generate` to regenerate.

These instructions apply to all AI coding agents in this project.

---

## Project Metadata

> Auto-injected by `nax generate`

**Project:** `@nathapp/koda-runner`

**Language:** TypeScript

**Key dependencies:** @nathapp/typescript-config, @types/bun, typescript

**Commands:** test: `npx turbo test test:tooling` | lint: `bunx turbo lint` | typecheck: `bunx turbo type-check`

---
# Koda Runner Context

This is the app-specific source-of-truth context for `apps/runner` (`@nathapp/koda-runner`).

## Role In The Monorepo

`apps/runner` is the fleet runner daemon. It enrolls with the koda API, long-polls `POST /fleet/runner/sync`, runs `nax run` / `nax plan` jobs on a host checkout, reports progress and a verdict, streams the run log, stdout and stderr, uploads the run bundle and re-adopts running jobs after a restart. The foundations (config, identity, journal, server client, sync loop, verdicts) sit beside the execution half: git workspace, executor, watcher, bundle, supervisor, daemon and the CLI.

It should not:
- talk to the server from anywhere but `src/sync/` (other modules write journal events; the sync loop ships them; the bundle and log uploads get transports built in `daemon.ts` over `ServerClient`)
- decide a job's outcome from an exit code (nax exits 0 on failure; verdicts come from `status.json` and files)
- hold git credentials of its own: a per-job token comes over sync, lives only in daemon memory, and reaches git and gh/glab through the job's socket (3b-1); an authentication failure fails the job with `git auth failed`, and git never prompts

## Stack

- Bun-only ESM (`bun:sqlite`, `Bun.spawn`, `bun test`), TypeScript strict, commander 12
- `@nathapp/fleet-protocol` for wire types (the API imports it with `import type` only)
- ships on npm as `@nathapp/koda-runner`, released with koda at the same version (it is in `scripts/lib/release-manifests.ts`): `bun run build` (`scripts/build-package.ts`) bundles `src/main.ts` into `dist/main.js` with a bun shebang, every package in `dependencies` external and workspace packages (`@nathapp/fleet-protocol`, a dev dependency) inlined. A new runtime import of a workspace package is bundled; a new npm import must be added to `dependencies`. `bun run pack:smoke` packs it, installs the tarball from the registry into an empty project and runs the installed `koda-runner` (`--version`, `--help`, `install-service --print`); CI's smoke job and the release's `runner` job run it. Hosts install with `bun add -g` (`docs/deployment/runner.md`)
- `bun run build:binary` is the separate, unreleased compiled binary (`bun build --compile`)

## Architecture

```text
src/main.ts          koda-runner run | enroll | status | install-service | uninstall-service (git-cred and shim are internal: git and the job shims call them)
src/commands/        enroll, run, status over injected dependencies
src/config/          runner.json (https unless loopback or allowInsecureHttp)
src/identity/        identity.json (0600) and the per-start boot id
src/journal/         bun:sqlite, WAL, synchronous FULL; every row is written BEFORE the send that reports it
src/sync/            ServerClient, batching (one entry per jobId, 1 MiB budget), SyncLoop (abort only an idle poll, backoff, 426/401 stop)
src/supervisor/      RepoMutex, JobEvents (legal transitions only), JobRun (one job), Supervisor, CommandHandler
src/executor/        JobExecutor seam + HostExecutor (git workspace, branch rules, detached nax, PLAN commit)
src/executor/config-job/  S3 config jobs: payload re-validation, staleness, apply, nax generate / lint / config, commit, push, PR
src/credentials/     TokenCache, CredentialBroker (one unix socket per job epoch in socketDir), git-cred helper, gh/glab shim
src/watcher/         status.json poll and run ids; RUN only: prd.json story list (S1b 1b), capped 100 stories / 8 KiB
src/logs/            LogShipper (S2a): raw byte windows of the run log, stdout and stderr PUT at exact offsets, 2 in flight, drained with final=1 before UPLOADING
src/verdict/         pure verdict functions (S1 spec 5.2 step 6)
src/bundle/          tar.gz from a file list, upload retry rules (409 is stale or state-conflict)
src/capabilities/    CapabilityProbe seam: NaxCapabilityProbe (nax JSON) or StaticCapabilityProbe (runner.json override); JobCheck after checkout
src/nax/            NaxCli (read-only JSON commands, 30 s timeout), the 0.83.1 floor, trust check
src/service/        systemd unit, launchd plist, AppArmor profile for bwrap (install-service)
src/daemon/          startDaemon (stop drains, crash does not), tuning constants, capacity
src/paths/           safe path segments
```

## Rules

- Every path segment (owner, repo, feature, job id, planFrom) goes through `paths/safe-segment.ts`; never build a path from server data by string concatenation.
- `seq` is per (jobId, leaseEpoch), contiguous from 1; a rejected event is replaced, never deleted (a hole stalls the job's ack).
- The sync request carries one entry per jobId (the server 400s a duplicate) and stays under the body budget.
- Never log or persist the runner API key outside `identity.json`; the `Logger` redacts secret-looking keys.
- No `console.log` outside `src/main.ts` and `src/logger.ts`.
- Emit only the S1 spec 5.4 runner transitions (`JobEvents.transition` refuses the rest). A spawned job always goes RUNNING -> UPLOADING -> terminal; a job that never spawned goes ASSIGNED -> FAILED or CANCELLED. A config job (S3: `CONFIG_EDIT`, `CONFIG_DRIFT`) spawns no nax run: it fetches its edit set and checks out while ASSIGNED, then RUNNING -> UPLOADING (no bundle) -> COMPLETED | FAILED with `reason = outcome`, or RUNNING -> CANCELLED.
- Config jobs (`src/executor/config-job/`) re-check every path against the shared `.nax/` allowlist (never a `.env` profile) and never follow a symlink; each nax / gh / glab call is detached and its pid and pgid are journaled while it runs. READOPT rejects a config job that was RUNNING (the server marks it CRASHED).
- A THREAD job (protocol 4, `src/thread/`) spawns no nax run: `ThreadJobRun` prepares credentials, a detached locked thread worktree and the skills while ASSIGNED, opens a nax-agent session, then goes RUNNING -> UPLOADING -> terminal. It never takes the repo mutex under a repository key (a PROJECT session with `projectRepos` takes it only under `project-code:<repoId>` keys while refreshing its shared bare mirrors), reaps, calls `killIfOurs` or runs executor cleanup; `THREAD_INPUT`, `THREAD_STOP_TURN` and `THREAD_CLOSE` answer synchronously; `abandon()` is bounded by `threadCloseTimeoutMs`. READOPT never resumes a session (a RUNNING thread row is rejected without a reap) and `freeSlots` never counts THREAD rows.
- Thread MCP HTTP (thread-mcp, pre-release review): requests go through `src/thread/mcp/mcp-node-transport.ts` (`node:http(s)` with its own non-keep-alive agents), never Bun's global `fetch`: the connection is built from the checked `lookup` in `mcp-fetch.ts`, so the address check holds at connect time (DNS rebinding). Never pass the process default agents, which nax-agent's web fetch shares. Limitation: `HTTP(S)_PROXY` is not honoured, so a runner host that reaches the internet only through a proxy cannot reach remote MCP servers.
- Diagnostics that leave this machine (thread events and reasons, MCP status reasons, job failure reasons, tool refusals) go through `sanitizeDiagnostic` in `src/diagnostics.ts`: it masks secrets and replaces the runner home, nax home, OS home and temp folders with `<runner-home>`, `<nax-home>`, `~` and `<tmp>`. `run` registers the homes once at start (`setDiagnosticLocalPaths`). Local log lines keep the full text.
- Thread backend processes (#518, `src/daemon/owned-processes.ts`): nax-agent spawns native Bash, background commands and git detached, and the ACP client launches its agent detached, so a daemon killed outright leaves their process groups running (launchd `AbandonProcessGroup`, systemd `KillMode=process`). The daemon wraps nax-agent's runtime slot (`setAgentRuntime`) and the ACP `onProcess` hooks so each such process is written to the journal's `owned_processes` table at spawn and removed at exit. Each row carries the host boot identity (`readHostBootId`: Linux `/proc/sys/kernel/random/boot_id`, macOS `kern.boottime`). While it holds the home and before it accepts work, a starting daemon SIGKILLs a row of an earlier daemon boot only when that row comes from this same host boot and its process started no later than the row (plus the pid-registry slack, so a pid recycled after the original exited is skipped). It sends `-pid` for a group leader and the pid otherwise. A row from another host boot, or any row while the host boot cannot be read, is cleared without a signal. Rows are stamped with `Date.now()` because they are compared with `ps lstart`. `stop()` and `crash()` restore the previous runtime. nax jobs never go through this ledger: they journal their own pgid. Limits: the reap runs only at daemon start, so a thread close that times out leaves its processes until the next restart. Once a group leader exits, its row is gone, so a child left in its group is not reaped (argv-exec kills Bash leftovers after its drain grace; an exited ACP agent's children are not covered). A process that moves itself into a new group or session escapes `-pid`. A wall clock stepped backwards within one host boot can defeat the start-time check, the same residual risk as the nax pid reaper.
- The nax child is detached (own process group) and its output goes to files, so it survives a daemon restart. `stop()` never signals a child. Signal only `-pgid`, and only after `matchesProcess` confirms the pid is still this job (argv carries `koda-job-<jobId>`).
- `git clean` has no `-x`: ignored nax files (`checkpoint.jsonl`) must survive between runs; `plan/` is ignored too, so prepare deletes stale `plan/*.jsonl` itself.
- git runs with `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, `GIT_ASKPASS=true`; a call that may authenticate passes the job helper (`credentialHelper`), every other call keeps an empty helper list; the clone's own helper list is `''` then the job helper. The daemon refuses git older than 2.30.
- A git token never goes to a logger, the journal, a file, a bundle or nax's environment; only the shim puts it into its one gh/glab child. One exception (fleet S6 `REVIEW` and `FIX` jobs, and GitHub `RUN` jobs since #395): the job's current token is written to `<jobDir>/forge-token` (mode 0600) once before each nax step (a `FIX` runs two: the review, then the fix) and its path passed as `NAX_FORGE_TOKEN_FILE` with the App bot login as `NAX_FORGE_LOGIN`; a `RUN` does this best-effort (a refused token starts it without the identity and warns); nax reads and deletes it at startup, and the runner removes a leftover at spawn failure, job cleanup and the attempt wipe. It is never put in an environment variable or argv. The socket directory (default `/tmp/koda-runner-<uid>`) must be ours and mode 0700, or the daemon does not start.
- `plan-out/` (the PLAN stash) is write-once: a retry never re-reads the checkout that `checkout -f -B` may have reverted.
- Two epochs of one job id can coexist on a runner: abandoning the lower one never reaps or cleans while a live higher epoch exists.
- Capabilities come from nax (`config --profile --json`, `auth list --json`, `sandbox probe --json`); the runner maps nax's documents and never re-derives nax's rules. A report must pass the server validator whole (64 profiles, 16 providers each, 64 credentials, 64 KiB in total), so the probe drops what does not fit and warns instead.
- ACP agent offers (e2e-1121): `createAcpOfferMemory` (`src/capabilities/acp-offer-memory.ts`) wraps the ACP probe. A failed probe (timeout, unavailable, error) reports the last offer that was launchable and logged in, with the new `lastError` and the old `checkedAt`, for up to `ACP_LAST_GOOD_MAX_AGE_MS` (30 min); after that, or for an auth-required failure, the failure is reported as it is. The memory is in-process, so a restart starts empty. Offers carry bare model ids only (nax chat rule). The probe runs at start, every `capabilityProbeMs`, on SIGHUP, and when a sync response carries `reprobe: true` (the web Re-check, `POST /fleet/runners/:id/reprobe`); a request lost in transit is simply pressed again.
- Unreadable is not the same as absent: a profiles directory, `/etc/apparmor.d` or a profile in it that cannot be read is a warning or a refusal, never "none found". An nax call that fails to spawn is `NAX_SPAWN_FAILED`, not a missing nax.
- nax 0.83.1 or newer. The daemon refuses to start without it, or while nax does not trust `workspaceRoot`; the runner never trusts a folder itself. After checkout, a job whose needs the machine does not meet fails with `project untrusted` or `capability mismatch: ...` before nax spawns.
- `install-service` and `uninstall-service` do every effect through `ServiceDeps`; tests never write /etc or /Library and never run systemctl, launchctl, sudo or apparmor_parser.
- Timing constants live in `src/daemon/tuning.ts`; only tests override them. In tests an `expect` inside a callback that a `try/catch` swallows proves nothing.
- Logs travel only through the `LogShipper` (protocol v3; v4 adds the single `thread` stream): never as `log` sync events. A job run registers its streams after spawn or re-adopt, wakes the shipper each tick, drains before UPLOADING (bounded by `logDrainTimeoutMs`), and stops its streams on halt, abandon and cleanup. Nothing in the watch tick awaits the network.
- A log stream that shrinks, that the server holds more of than the file, or whose acked size the server answers below, is `diverged`: it stops and the bundle fills it. The shipper never rewinds. A `final` PUT the server acks without `complete` backs off; it is never re-sent at once.

## Testing

- Unit specs are `src/**/*.spec.ts`; run `bun run test` (no database).
- nax acceptance: one generated file per feature, `apps/runner/.nax/features/<feature>/.nax-acceptance.test.ts`, holds every story's ACs as `test('AC-<n>: ...')`. `bun run test` only covers `src` and `test/unit`, so it never runs it. nax runs it with its default acceptance command; run it from `apps/runner` the same way: `bun test .nax/features/<feature>/.nax-acceptance.test.ts --timeout=60000 -t "AC-<a>:|AC-<b>:"`, filtered to your story's AC ids (listed per `storyId` in the repo-root `.nax/features/<feature>/acceptance-refined.json`). Keep the trailing colon so `AC-1` does not also match `AC-10`. Never copy the file into `src/` or `test/` and never edit it.
- DB integration specs (`test/integration/*.integration.spec.ts`, 3a-2) use `canRunDbTests()` from `test/helpers/test-environment.ts`: they need `KODA_DB_TESTS=1` outside the nax sandbox, the test Postgres and a built API. Real-process specs do not need the DB flag.
- `isNaxSandboxed()` reads only `NAX_SANDBOXED=1` (advisory, never an authorization check). Skip only blocks needing real sockets, process inspection or host services, with a comment naming the restriction; pure filesystem/signing/validation and injected tests still run. Always verify host suites without the marker before merging. The shared implementation lives at repo-root `test/helpers/test-environment.ts`.
- `@nathapp/nax-agent` and `@nathapp/nax-agent-acp` are pinned to the same exact version (`0.96.22`), together with `@nathapp/nax-ai` (which nax-agent pins exactly); bump all three together. The MCP lock the runner builds for a thread (`src/thread/mcp/session-mcp.ts`) takes its version from nax's `MCP_LOCK_VERSION`; a bump that changes that version or the pin format also changes what the API and the ASSIGN parser accept. `0.96.22` still sets the `NAX_SANDBOXED` sandbox marker, and its Codex ACP fallback is `codex-acp@~2.14.1` (koda #644). The API also depends on `@nathapp/nax-agent` (same version) for project MCP OAuth; it imports only `@nathapp/nax-agent/mcp`, which needs 0.96.5 or later to load from the CommonJS API. Verify an upgrade with the runner suite (including the fake-ACP-agent real-process spec) and the installed-nax live capability check. koda answers asks with text only, so every thread session passes `choiceAnswers: 'text'` (`src/thread/session-factory.ts`): nax-agent leaves `askChoices` off the ask port, ACP asks a multi-field choice form one field at a time and native asks the rendered form once (guarded by `src/thread/nax-agent-acp-text-choices.spec.ts`). koda carries no patch of either package. After deploy the host runner needs `bun install` in its checkout plus a kickstart.
- Prefer real files and real SQLite (`:memory:` or a temp file) over mocks; the sync loop takes an injected client.
- Specs that need real git and the fake nax are `test/unit/*.spec.ts`; `test/fixtures/fake-nax.ts` is the fake nax (scenarios via `FAKE_NAX_*` env; a failed run exits 1 like the real one, and the verdict never reads the exit code). Real git runs in tests, isolated by `isolateGit()`.
- Authenticated git in specs uses `test/helpers/git-http.ts` (`git http-backend` behind Basic auth); `file://` origins never call a credential helper. `startDaemon` in tests needs `selfCommand: [process.execPath, <src/main.ts>]`.
- Integration specs run the built API against their own database `koda_runner_test`: `cd apps/runner && KODA_DB_TESTS=1 bun run test:integration`. `daemon.crash()` is the in-process kill; `TestRunner.net` cuts the network (`down`, or `dropResponse` to lose only the answers).
- Use `FakeExecutor` only for `JobRun` and `Supervisor` state-machine tests.
- Unit tests inject nax (`FakeNaxCli`, `test/helpers/fake-nax-cli.ts`) and `toolWorks`; they never depend on what the machine has installed. The fake nax process answers the probe commands from files in its nax home (`test/fixtures/fake-nax-probe.ts`). `test/live/` (`KODA_NAX_LIVE=1 bun run test:live`) is the merge gate against the installed nax, never in CI. `test/live/log-shipping.live.spec.ts` (`KODA_DB_TESTS=1 KODA_LOG_LIVE=1`, S2a) runs `koda-runner run` as its own process against the built API with a paced fake nax (`FAKE_NAX_PACE_MS`, `FAKE_NAX_STDIO_BYTES`), SIGKILLs it twice and compares every stored log stream's SHA-256; unbilled, never in CI.

## Generated Files

`AGENTS.md`, `CLAUDE.md`, `GEMINI.md` and `codex.md` in this app are generated by `nax generate` from this file; do not edit them.
