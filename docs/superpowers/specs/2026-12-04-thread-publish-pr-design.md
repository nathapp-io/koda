# Thread publish opens a draft PR: design

Date: 2026-12-04. Gap G1 in the koda + nax coding-agent gap SSOT (ruling D1, option (a), 2026-11-30: an
additional feature, not a blocker).
Status: draft, builder-checked, awaiting approval.

## 1. Intent

A person works with an agent in a REPO thread in `ask` or `full` mode, and the agent edits code with its own
tools. When the person presses Publish, the code should reach the repository as a draft PR opened by the koda
app, and a bot review should start on it, so nobody pushes a branch, opens a PR or starts a review by hand.

Why: today such a thread's work stops at a local commit on `feat/<feature>` in the runner's clone. The only way
out is Plan, then Run, which needs a spec and runs `nax run` again. The goal of koda + nax is to take work to a
reviewed PR with a person interrupted only for real decisions.

User decisions (2026-12-04):
- After the draft PR opens, koda starts **one bot review** on it (option 2). The review, rulings and fix loop is
  not part of this; it belongs with D5 (auto-review).
- **Approach A**: the runner pushes and opens the PR (reusing the repo-config job's push and `gh`/`glab` code),
  and the API dispatches the review when it records the publish result.

## 2. Goals, non-goals, anti-goals

Goals
- Publish of a REPO thread in `ask` or `full` mode can push `feat/<feature>` and open a draft PR (GitHub PR or
  GitLab MR) against the thread's base branch.
- The first publish that opens the PR also dispatches one `REVIEW` job on it.
- A later publish of the same thread pushes to the same branch, so the PR updates. It opens no second PR and
  dispatches no second review.
- The thread page shows the PR link, the review job, and any push, PR or review failure in plain words.
- GitHub and GitLab both work.

Non-goals
- The review, rulings and fix loop after the first review (D5).
- Marking the PR ready for review, merging, or closing it.
- PRs for `read` threads (they publish docs and specs; a spec still goes Plan, then Run).
- PROJECT and WORKSPACE threads (no repository; Publish is already refused for them).
- Changing how Plan and Run work.

Anti-goals (a failure even if it works)
- A force-push. A branch that moved on the remote is reported, never overwritten.
- A second PR for the same thread, or a review per publish.
- The local commit lost, or reported as failed, because the push or the PR failed afterwards.
- A token, credential helper path or runner-local path in a thread event, a PR body or a job reason.

## 3. What exists today (checked in code 2026-12-04)

- **Publish** (`apps/runner/src/thread/thread-publish.ts`, `publishThreadDocs`) commits the worktree's
  `git status` diff (`ask`/`full`: every changed regular file; `read`: allowed doc paths only) onto
  `refs/heads/feat/<feature>` with the git identity from the ASSIGN, and returns
  `{ sha, paths, ignored, specPresent }`. It never pushes. It runs on two paths:
  - a live session receives a `THREAD_PUBLISH` command (`thread-job-run.ts`);
  - with no live session, the API places a `THREAD` job with action `PUBLISH` (`thread-action-run.ts`).
- The result reaches the API as one `published` / `publish_failed` thread line
  (`packages/fleet-protocol/src/threads.ts`), folded by `apps/api/src/fleet/threads/ingest/thread-write-fold.ts`
  into `publishedSha`, `specPublished` and `lastWrite`.
- **Push credentials**: the API grants a REPO `THREAD` job the repo's write-capable token whenever the runner asks
  (`sync.service.ts`: no read purpose; only AGENT gets `read`, REVIEW `review`, FIX `fix`). But the runner only
  asks for it to prepare the worktree: `thread-job-run.ts` acquires the credentials in step 1, and `prepare()`
  releases the socket, token and `gh`/`glab` shims in a `finally` before the session starts. The `PUBLISH`/`DISCARD`
  action branch returns before step 1 and never acquires them (`thread-action-run.ts` passes no helper). So today
  neither publish path holds a credential at publish time (builder check, 2026-12-04).
- **Push and PR code**: repo-config jobs push a branch (`executor/config-job/commit-push.ts`, with retry and
  `isAuthFailure`) and open a PR through `gh pr create` / `glab mr create`, finding an existing one on retry
  (`executor/config-job/open-pr.ts`), with the credential broker's helper and `gh`/`glab` shims
  (`credentials/broker.ts`).
- **Review dispatch**: `FleetJobsService.dispatch(actorId, projectId, { command: 'REVIEW', repoId, prNumber,
  profiles, maxCostUsd }, { auditKey })`, as the auto-review dispatcher does
  (`apps/api/src/fleet/reviews/review-head-dispatcher.ts`) with the repo's `autoReviewProfiles` and
  `autoReviewMaxCostUsd`. The auto-review poller skips drafts, so it will not review this PR a second time.
- `nax bot review` does not refuse a draft PR.
- The web Publish dialog (`ThreadPublishDialog.vue`) lists `writtenPaths` (empty for `ask`/`full`, by design).

## 4. Approaches considered

- **A. Runner pushes and opens the PR; the API dispatches the review. Chosen.** Least new code: the push and
  `gh`/`glab` code already runs on the runner for both providers, and the thread job already holds the write
  credential. The API only reads the PR from the publish result and dispatches.
- **B. Runner pushes; the API opens the PR** through new GitHub and GitLab client calls. Rejected: new create-PR
  code for two providers and their permission checks, while the runner path already works.
- **C. A separate "Open PR" action after Publish.** Rejected: one more click per thread, against the hands-off goal.

## 5. Design

### 5.1 Asking for it

- The Publish dialog gets a checkbox, **"Push and open a draft PR"**, shown only for REPO threads in `ask` or
  `full` mode, ticked by default. When the thread already has a PR, the label reads "Push to the draft PR".
- The publish route body gains `openPr: boolean` (default `false`; the web sends the checkbox). It is part of the
  approval-gated route input, so an approval card for a gated publish shows whether it will push and open a PR.
- `openPr: true` on a `read` thread is a 400 (`threads.openPrNotAllowed`). A PROJECT/WORKSPACE thread is refused as
  today.
- Both publish paths carry the flag to the runner: the `THREAD_PUBLISH` command payload and the `PUBLISH` job's
  ASSIGN gain `openPr`, plus the PR inputs the runner cannot know: `base` (the thread's `baseRef`, else the repo's
  default branch), `repoSlug`, `provider`, `title` (the thread title) and `body` (section 5.3). An older runner
  that does not advertise the new capability (`threadPublishPr`) is refused with 409
  `threads.runnerOutdated` when `openPr` is true.

### 5.2 On the runner

After `publishThreadDocs` succeeds (unchanged), when `openPr` is true:

0. **Acquire the job's credentials** with the call step 1 already uses (`credentials.acquire(row, { wait: true,
   isCancelled })`), on both paths: in the `PUBLISH` action branch, and in the live session when it handles
   `THREAD_PUBLISH`. Release them (`releaseCredentials`) in a `finally` once the push and PR are done. A refused
   or timed-out acquire is `pr: { error: 'no_credentials' }`; the local commit stands. The helper goes to the push
   and the shims' `binDir` goes first on PATH for `gh`/`glab`, as the config job does. (Design call: re-acquiring
   after the step-3 release is the same request the sync loop already answers; builder confirms a second acquire
   on one job and lease epoch works, and adjusts the broker if it caches a released state.)
1. **Push** `feat/<feature>` to `origin` with the job's credential helper, without force
   (`git push origin refs/heads/feat/<f>:refs/heads/feat/<f>`), with the config job's retry/back-off. A push
   with nothing new (`publishThreadDocs` returned the same sha and the remote has it) is fine.
2. **Open the draft PR**: `openPullRequest` from the config job, extended with a `draft` option
   (`gh pr create --draft`, `glab mr create --draft`). On an existing PR for the head branch it returns that
   PR's URL, as it already does for retries.
3. Report the outcome in the same `published` line, extended with an optional `pr` object:
   - success: `pr: { url, number, created }` (`created` is false when an existing PR was found);
   - failure: `pr: { error: 'push_rejected' | 'no_credentials' | 'push_failed' | 'pr_failed', detail? }`.
     `push_rejected` is a non-fast-forward (the remote branch moved); `detail` is a short sanitized diagnostic.

A push or PR failure never turns the publish into `publish_failed`: the local commit stands, and the line says
what happened to the PR. The runner reads `number` from the URL (`/pull/<n>`, `/merge_requests/<n>`).

### 5.3 PR content

- Title: the thread title (trimmed, 200 chars), as the commit subject already uses it.
- Body (built by the API, sent with the command): one line naming the koda thread with a link to it in the koda
  web app, the publishing person's name, and a note that the PR was opened by koda from a thread and is a draft.
  No runner paths, no tokens. Attribution comments follow the existing `PrAttributionService` rules, if it covers
  this kind of PR (builder checks).

### 5.4 On the API

When the ingest folds a `published` line with `pr.url`:

1. Store on the thread: `prUrl`, `prNumber`, and `prError` (cleared on success). Schema: three nullable columns on
  `ChatThread`. `pr.error` sets `prError` and leaves `prUrl`/`prNumber` as they were.
2. **First time only** (`prNumber` was null before this line): dispatch one `REVIEW` job on the PR:
   - actor: the person who pressed Publish. Design call: the publish route stores them on the thread when it
     accepts an `openPr: true` publish (`prRequestedById`, `prRequestedByType`), and the ingest reads them from
     there. One source for both paths; the command payload and the ASSIGN carry no actor;
   - `profiles` and `maxCostUsd`: the repo's `autoReviewProfiles` and `autoReviewMaxCostUsd`;
   - audit key `system.thread-pr-review.dispatch`; the thread stores `prReviewJobId`.
   - The dispatch is skipped, with a reason stored on the thread (`prReviewError`), when the actor lacks
     `fleet.job.dispatch` in the project, a budget pause applies, or the job service refuses (409 active job,
     validation). A skipped review never fails the publish. It is not retried automatically; the existing manual
     Review action on the PR still works.
3. Dispatch happens after the ingest transaction commits (as other ingest side effects do), so a failed dispatch
  cannot roll back the thread's publish state.

### 5.5 On the web

- Publish dialog: the checkbox (5.1).
- Thread action bar / header: when `prUrl` is set, a link "Draft PR #<n>" and, when `prReviewJobId` is set, the
  review job's state with a link to the job page.
- `prError` and `prReviewError` appear as one muted line each under the action bar, worded for a person
  ("The branch moved on GitHub since the last publish; pull it or publish to a new feature name").
- i18n in `en` and `zh`.

### 5.6 Permissions and approvals

- No new permission key. Publish keeps `thread.publish` (approval-gated as today). The review is dispatched on the
  publisher's behalf only when they hold `fleet.job.dispatch`, as a system action like auto-review.
- `openPr` is shown on the publish approval card, so an approver sees that the publish will leave the runner.

## 6. Edge cases

- **Plan/Run after a publish PR**: `nax run` works on the same `feat/<feature>` branch and its finish step opens or
  reuses the branch's PR. Builder: confirm nax finds the existing draft PR instead of failing to create a second
  one; if it fails, Run on a thread with `prUrl` set should be refused with a clear reason rather than changed.
- **Branch exists on the remote from elsewhere** (a previous `nax run`, a person): a fast-forward push works; a
  diverged branch is `push_rejected`.
- **Discard after a PR**: discard drops the local commit as today; the remote branch and the PR are left alone,
  and the thread keeps its `prUrl`. (Closing the PR is out of scope.)
- **Live session vs job**: both paths share one runner function for push + PR, so behaviour is identical.
- **Repo default branch protected**: the PR targets it; protection does not affect opening a PR.
- **GitLab**: `glab mr create --draft`; the MR number comes from `/-/merge_requests/<n>`.

## 7. Left to the builder

- Exact names of the new columns, protocol fields and capability, within the shapes above.
- The `published` line's size budget for the new `pr` object (`publishedLineFits` does not cover it yet). The API
  parser picks known fields, so an older API ignores `pr`.
- Whether `openPullRequest`'s `draft` option is a parameter or a sibling function.
- Where the PR body template lives (API side) and the exact wording of the person-facing error lines.
- The tests: runner (push success, nothing-to-push, non-fast-forward, auth failure, PR create, PR found on retry,
  draft flag on both providers, `published.pr` line limits), API (fold sets fields, first-time-only dispatch,
  each skip reason, no dispatch on `pr.error`, `openPr` on `read` = 400, outdated runner = 409), web (checkbox
  visibility and default, link and error rendering).
