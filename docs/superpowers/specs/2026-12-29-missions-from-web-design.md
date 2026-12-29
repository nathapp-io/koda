# Missions from the web: design

Status: APPROVED by the owner 2026-12-29, with "pause" for 3.3. Follows `2026-12-27-missions-design.md` (slices 1 to 4,
merged).

## 1. Intent

A mission can be followed and answered on the web since slice 4, but starting one needs the CLI, a plan merged to the
default branch by hand, and limits that can never change. The owner wants the items that slices 2 to 4 left out done
before slice 5 and before the next release, and wants to start a mission in both ways: from a plan file in the
repository, and from the koda thread in which the plan was worked out.

## 2. Goals, non-goals, anti-goals

Goals
- Start a mission on the web from a plan file on the default branch (A) or from the spec of a koda thread (B).
- From a thread: nothing to publish or merge first, and one approval that names the exact version of the spec.
- A mission that needs a person is on the home page, and its notification clears once the need is gone.
- Whoever reads the pull request sees what each checkpoint found.
- A mission that runs into a limit can go on with a higher one.

Non-goals
- GitLab missions: the stored write token has full API access. That gets its own design.
- External agents (slice 5).
- Pasting a plan into the form. A thread does that job.
- Changing the merge term, the plan path, the protected paths or the minutes per phase of an existing mission.
- Starting from a WORKSPACE thread.
- New CLI commands. `koda fleet mission show` shows changed terms, because it prints the mission's current ones.

Anti-goals (a failure even if it works)
- More money can be spent than a person approved.
- A mission starts from a version of the thread's spec other than the approved one.
- Text of a model on a pull request pings people, closes issues or loads images.

## 3. Approaches

### 3.1 How to start (owner's choice: A and B)

| Approach | Trade-off | Verdict |
|---|---|---|
| A. Pick a plan file of the default branch | smallest; the plan is written and merged by hand | **Chosen** |
| B. From a thread | best path from idea to mission; needs an answer to 3.2 | **Chosen** |
| C. Paste the plan, koda commits it | koda writes to a protected branch, or opens a pull request first | Rejected |

### 3.2 How a thread's plan reaches the mission (builder's call)

Checked in the code: Publish commits on the runner only. The commit reaches GitHub only when a draft pull request is
opened with it, which a `read` thread cannot do. koda stores every version of a thread's spec (`ThreadSpecVersion`).

| Approach | Trade-off | Verdict |
|---|---|---|
| **koda creates `mission/<name>` and commits the stored spec text there** | works in every thread mode and with the runner offline; needs no publish; no runner change, because the runner continues an existing `mission/<name>` branch. Code that the thread wrote does not come along | **Chosen** |
| Cut the branch from the thread's published commit | brings the thread's code; works only after a publish with a draft pull request | Rejected |
| Merge the thread's pull request first, then start as in A | no new mechanism; two more steps and a merge for every mission | Rejected |

### 3.3 What happens at a limit (owner's choice: pause)

| Approach | Trade-off | Verdict |
|---|---|---|
| **Pause at the budget and at the last allowed phase** | the mission can go on after a raise; until then it holds its repository | **Chosen** |
| Stop for good, as today | simple; a raise helps only between 80% and 100% of the budget | Rejected |

## 4. Design

### 4.1 The start form (A)

- **Where:** a "Start mission" button on the project's Missions page, for people with `fleet.mission.create`. It opens
  the page `/<project>/missions/new`.
- **Fields:** repository (GitHub ones of the project only), plan file, name, build model, review model, budget, and
  under "More options" the number of phases, minutes per phase and extra protected paths. Defaults and limits are the
  API's.
- **Plan file:** a searchable list of the Markdown files on the default branch, with free text for any other path. The
  list comes from a new read route beside the existing `spec-files` one, which knows only `.nax` specs. Same reader,
  same permission, at most 1000 files and a note when there are more.
- **Name:** suggested from the plan's file or folder name, editable.
- **Models:** the native models that the project's online runners report, as the thread form lists them. Free text
  stays possible, because a list can be empty while no runner is online. The form refuses the same model twice, as the
  API does.
- **Before the button** the form says that gates run on the runner's host, that a phase can overshoot the budget, and
  whether koda may merge (the repository's setting).
- **After the start** the person lands on the mission's page, which links to the approval.

### 4.2 Start from a thread (B)

- **Where:** "Start mission" next to "Start flow" in REPO threads, and for each repository in PROJECT threads. It shows
  for GitHub repositories to people with `fleet.mission.create`, and is disabled with a reason while the thread has no
  stored spec.
- **Form:** the same form. The repository is fixed. The plan is the newest version of the thread's spec, shown with its
  number and readable from the form.
- **Pinned version:** the start names the thread, the repository and the version. The API checks that the caller may
  read the thread, and the mission stores the thread, the version and the text's hash. The approval shows the version
  and links to the thread. A newer version changes nothing for this mission.
- **Branch:** after the approval and before phase 1, koda creates `mission/<name>` at the head of the default branch
  and commits the text as `docs/mission/<name>/plan.md`, beside the mission's ledger. This happens outside a database
  transaction and can be repeated after a crash. GitHub not answering is tried again on the next tick; after five
  failures in a row the existing `engine_failed` rule applies.
- **Code is not taken along.** The form says so. Whoever wants the thread's code in the mission merges its pull
  request first.
- The mission's page links to the thread, and the thread shows its missions beside its flows.

**An existing branch (A and B).** Today a mission silently continues a `mission/<name>` branch that somebody else
made. A start is now refused when the branch exists. It is checked again before phase 1: then the mission stops with
the reason `branch_exists`, unless the branch holds only what koda put there.

### 4.3 Needs you

- The home page's "Needs you" gets a fourth group, missions: `RUNNING` or `PAUSED` with an open item, or paused by
  koda. A mission paused by a person is not in it, unless it has an open item. A pending one is already there as an
  approval.
- A row shows the name, project, reason or number of open items, and links to the mission. It counts in the total.
  People see missions of projects where they hold `fleet.mission.read`. CLI and API get the same group through the
  home route.

### 4.4 Notifications that clear

- An `items` notification is resolved when every item it announced has an answer. A `paused` one is resolved when
  the mission leaves `PAUSED`. All open ones of a mission are resolved when it stops or completes, `budget` included.
- Resolving happens in the transaction that changes the mission. A notice that is delivered after its need is gone is
  delivered as resolved.
- `stopped`, `completed`, `merged` and `to_merge` stay as they are: they are news, and koda does not watch for a merge
  by a person.

### 4.5 Findings on the pull request

- When a checkpoint with a pull request ends as `clean` or `findings`, koda posts one comment: checkpoint number,
  reviewed commit, outcome, CI, findings with severity and source, and the merge result.
- Always on for missions, no setting. On a public repository the comment is public, as the code and the pull request
  are.
- Findings are a model's text. koda shows them so that no `@name` notifies, no `closes #1` closes, no HTML or image
  renders. The comment is cut at 60,000 characters with a note.
- The comment is posted after the checkpoint has ended and never changes its outcome. It carries a hidden marker with
  the checkpoint's id, so a repeated attempt does not post twice. A comment that cannot be posted is retried by the
  outbox and then logged.

### 4.6 Change a mission's limits

- **What:** budget, number of phases, build model, review model, on a `RUNNING` or `PAUSED` mission, from the
  mission's page. The next phase or checkpoint uses the new values; a running one is not touched.
- **Lowering** the budget or the phases needs `fleet.mission.steer` and applies at once. A budget may not go below
  what is spent, nor the phases below the phases done.
- **Raising** either one, or changing a model, asks for approval with a new critical key, `fleet.mission.extend`, like
  the start. The request shows old and new values. Several changes in one submit are one request: when one needs
  approval, all wait for it.
- **One open request per mission.** An approval applies only when the mission is still live and its terms are still
  those the request showed; otherwise nothing changes and the request says so.
- **At the limit (3.3):** a mission that reaches its budget or its last phase is `PAUSED` with the reason `budget` or
  `max_phases`, and notifies. Resume is refused while the limit is still reached. An approved raise does not resume by
  itself: the page offers Resume.
- The two models must differ after the change, and a mission without a review model cannot get one.
- The mission's page lists the changes: what, when, who asked, who approved.

## 5. Release and compatibility

- Database: new columns only. API first, then the web. No runner and no CLI change is needed.
- Missions that stopped with `budget` before the upgrade stay stopped.
- `docs/guides/missions.md` and a changeset are written by hand after the build.

## 6. Left to the builder

- Tables, columns, DTO and route names, i18n keys in English and Chinese, web layout after a mock.
- How notices and items are linked for 4.4, and which transaction or event posts the comment in 4.5.
- The split into stories.

## 7. Tests

- Unit: the plan list, name suggestion, comment text with hostile findings, every rule of 4.6 at and beside its limit.
- Integration (PostgreSQL): two starts for one repository; a start from a thread that gets a newer spec before the
  approval; branch creation repeated after a crash; a branch that exists already; a raise approved after the mission
  stopped or its terms changed; notices resolved in the same transaction.
- Browser: both starts, a raise, the home group; desktop, phone width and Chinese.
- Live, billed, on the sandbox repository, asked for at the time: one mission from a thread that reaches its budget,
  is raised and completes.
