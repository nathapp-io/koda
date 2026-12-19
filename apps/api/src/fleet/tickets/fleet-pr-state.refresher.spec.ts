import type { Mock } from 'vitest';
import { mockAuditRecorder } from '../../common/test-helpers/global-stubs.module';
import { currentContext, type ActionContext } from '../../action-context/action-context';
import { KNOWLEDGE_REPO_MERGED } from '../common/knowledge-events';
import { FleetPrStateRefresher } from './fleet-pr-state.refresher';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import { testFleetConfig } from '../../common/test-helpers/fleet-config';

const gh = { id: 'r1', projectId: 'p', provider: 'github' as const, owner: 'acme', name: 'app', githubInstallationId: BigInt(77) };
const gl = { id: 'r2', projectId: 'p', provider: 'gitlab' as const, owner: 'grp', name: 'lib', githubInstallationId: null, host: 'https://gitlab.example.com' };
/** The access the credential store answers a GitLab call with. */
const access = { token: 'glpat', target: { apiBase: 'https://gitlab.example.com/api/v4', projectId: 42 } };
const link = (id: string, prNumber: number, repo: typeof gh | typeof gl = gh, prState = 'open') => ({
  id, ticketId: `t-${id}`, url: `u${prNumber}`, prNumber, prState, externalRef: `${repo.owner}/${repo.name}#${prNumber}`, source: 'fleet',
  ticket: { id: `t-${id}`, status: 'IN_PROGRESS', projectId: 'p', number: 1, externalVcsId: null }, repo,
});
const pr = (over: Record<string, unknown> = {}) => ({
  number: 1, state: 'open', draft: false, merged: false, mergedAt: null, mergedBy: null, mergeSha: null, url: 'u', title: 't', ...over,
});

describe('FleetPrStateRefresher (C9 §3.4, D456)', () => {
  let repo: { findRefreshableFleetLinks: Mock };
  let threads: { findRefreshableWorktreePrs: Mock; setWorktreePrState: Mock; touchWorktreePrRefresh: Mock };
  let github: { mintInstallationToken: Mock; getPullRequest: Mock };
  let gitlab: { getMergeRequest: Mock };
  let credentials: { call: Mock };
  let vcsRepo: { updateTicketLinkWithPrState: Mock };
  let prSync: { applyMergedPr: Mock };
  let events: { emit: Mock };
  let refresher: FleetPrStateRefresher;

  beforeEach(() => {
    repo = { findRefreshableFleetLinks: vi.fn().mockResolvedValue([]) };
    threads = {
      findRefreshableWorktreePrs: vi.fn().mockResolvedValue([]),
      setWorktreePrState: vi.fn().mockResolvedValue(true),
      touchWorktreePrRefresh: vi.fn().mockResolvedValue(undefined),
    };
    github = { mintInstallationToken: vi.fn().mockResolvedValue({ token: 'ghs', expiresAt: new Date() }), getPullRequest: vi.fn().mockResolvedValue(pr()) };
    gitlab = { getMergeRequest: vi.fn().mockResolvedValue(pr()) };
    credentials = { call: vi.fn(async (_repo: unknown, _kind: unknown, fn: (a: unknown) => Promise<unknown>) => fn(access)) };
    vcsRepo = { updateTicketLinkWithPrState: vi.fn().mockResolvedValue({ result: 'updated', previousState: null }) };
    prSync = { applyMergedPr: vi.fn().mockResolvedValue('updated') };
    events = { emit: vi.fn() };
    refresher = new FleetPrStateRefresher(
      repo as never, github as never, gitlab as never, credentials as never, vcsRepo as never, prSync as never,
      testFleetConfig(), events as never, mockAuditRecorder, threads as never,
    );
  });

  it('mints one GitHub token per repo and reads each PR with it', async () => {
    repo.findRefreshableFleetLinks.mockResolvedValue([link('a', 1), link('b', 2)]);
    await refresher.refresh();
    expect(github.mintInstallationToken).toHaveBeenCalledTimes(1);
    expect(github.mintInstallationToken).toHaveBeenCalledWith(BigInt(77), 'app');
    expect(github.getPullRequest.mock.calls).toEqual([['ghs', 'acme', 'app', 1], ['ghs', 'acme', 'app', 2]]);
  });

  it('AC-12: reads a GitLab MR with the repo credential and applies the state it read', async () => {
    repo.findRefreshableFleetLinks.mockResolvedValue([link('a', 4, gl)]);
    gitlab.getMergeRequest.mockResolvedValue(pr({ draft: true }));

    await refresher.refresh();

    expect(credentials.call).toHaveBeenCalledWith(expect.objectContaining({ id: 'r2', host: 'https://gitlab.example.com' }), 'read', expect.any(Function));
    expect(gitlab.getMergeRequest).toHaveBeenCalledWith(access, 4);
    expect(vcsRepo.updateTicketLinkWithPrState).toHaveBeenCalledWith('a', 'draft');
  });

  it('writes a changed state, skips an unchanged one, and closes a 404', async () => {
    repo.findRefreshableFleetLinks.mockResolvedValue([link('a', 1), link('b', 2), link('c', 3)]);
    github.getPullRequest.mockResolvedValueOnce(pr({ draft: true })).mockResolvedValueOnce(pr()).mockResolvedValueOnce(null);
    await expect(refresher.refresh()).resolves.toEqual({ skipped: false, checked: 3, changed: 2, failedRepos: 0 });
    expect(vcsRepo.updateTicketLinkWithPrState.mock.calls).toEqual([['a', 'draft'], ['c', 'closed']]);
  });

  it('routes a merge through the shared merge step, not a plain write', async () => {
    const l = link('a', 1);
    repo.findRefreshableFleetLinks.mockResolvedValue([l]);
    github.getPullRequest.mockResolvedValue(pr({ state: 'closed', merged: true }));
    await refresher.refresh();
    expect(prSync.applyMergedPr).toHaveBeenCalledWith(l, expect.objectContaining({ merged: true }));
    expect(vcsRepo.updateTicketLinkWithPrState).not.toHaveBeenCalled();
  });

  it('skips a repo whose token cannot be minted and still refreshes the others', async () => {
    repo.findRefreshableFleetLinks.mockResolvedValue([link('a', 1), link('b', 4, gl)]);
    github.mintInstallationToken.mockRejectedValue(new RepoCheckException('app_not_installed'));
    gitlab.getMergeRequest.mockResolvedValue(pr({ state: 'closed' }));
    await expect(refresher.refresh()).resolves.toEqual({ skipped: false, checked: 1, changed: 1, failedRepos: 1 });
    expect(vcsRepo.updateTicketLinkWithPrState).toHaveBeenCalledWith('b', 'closed');
  });

  it('counts a GitHub repo without an installation id as failed', async () => {
    repo.findRefreshableFleetLinks.mockResolvedValue([link('a', 1, { ...gh, githubInstallationId: null })]);
    await expect(refresher.refresh()).resolves.toEqual(expect.objectContaining({ failedRepos: 1, checked: 0 }));
  });

  it('a failed PR read skips that link only', async () => {
    repo.findRefreshableFleetLinks.mockResolvedValue([link('a', 1), link('b', 2)]);
    github.getPullRequest.mockRejectedValueOnce(new RepoCheckException('provider_error')).mockResolvedValueOnce(pr({ state: 'closed' }));
    await refresher.refresh();
    expect(vcsRepo.updateTicketLinkWithPrState.mock.calls).toEqual([['b', 'closed']]);
  });

  it('skips a pass while one is running', async () => {
    let release: () => void = () => undefined;
    repo.findRefreshableFleetLinks.mockReturnValue(new Promise((resolve) => { release = () => resolve([]); }));
    const first = refresher.refresh();
    await expect(refresher.refresh()).resolves.toEqual({ skipped: true, checked: 0, changed: 0, failedRepos: 0 });
    release();
    await expect(first).resolves.toEqual(expect.objectContaining({ skipped: false }));
  });

  it('never throws when the link query fails', async () => {
    repo.findRefreshableFleetLinks.mockRejectedValue(new Error('db down'));
    await expect(refresher.refresh()).resolves.toEqual({ skipped: false, checked: 0, changed: 0, failedRepos: 0 });
  });

  it('starts no timer when background work is off (plan P3)', () => {
    const spy = vi.spyOn(global, 'setInterval');
    refresher.onModuleInit();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  // ── S5b US-005 (1c-c-D11): a merge is the repository-knowledge freshness hook ─────────────────────────
  /** The refreshed link of the S5b fixture: repository r9, PR open, reported merged by the GitHub stub. */
  const merged = (prState = 'open') => {
    const repo9 = { ...gh, id: 'r9' };
    const l = link('a', 1, repo9, prState);
    repo.findRefreshableFleetLinks.mockResolvedValue([l]);
    github.getPullRequest.mockResolvedValue(pr({ state: 'closed', merged: true }));
    return l;
  };

  it('AC-8: emits one repo-merged event when a PR merge was applied', async () => {
    merged();

    await refresher.refresh();

    expect(prSync.applyMergedPr).toHaveBeenCalledTimes(1);
    expect(events.emit).toHaveBeenCalledTimes(1);
    expect(events.emit).toHaveBeenCalledWith(KNOWLEDGE_REPO_MERGED, { repoId: 'r9' });
  });

  it('AC-15: a merge keeps the pass summary and the shared merge write', async () => {
    merged();

    await expect(refresher.refresh()).resolves.toEqual({ skipped: false, checked: 1, changed: 1, failedRepos: 0 });

    expect(vcsRepo.updateTicketLinkWithPrState).not.toHaveBeenCalled();
    expect(events.emit).toHaveBeenCalledWith(KNOWLEDGE_REPO_MERGED, { repoId: 'r9' });
  });

  it('AC-9: does not emit for a link that is already merged', async () => {
    merged('merged');

    await expect(refresher.refresh()).resolves.toEqual({ skipped: false, checked: 1, changed: 0, failedRepos: 0 });

    expect(events.emit).not.toHaveBeenCalled();
  });

  it('AC-10: does not emit for a PR that closed without merging', async () => {
    const l = link('a', 1, { ...gh, id: 'r9' });
    repo.findRefreshableFleetLinks.mockResolvedValue([l]);
    github.getPullRequest.mockResolvedValue(pr({ state: 'closed' }));

    await expect(refresher.refresh()).resolves.toEqual({ skipped: false, checked: 1, changed: 1, failedRepos: 0 });

    expect(vcsRepo.updateTicketLinkWithPrState).toHaveBeenCalledWith('a', 'closed');
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('does not emit when the merge step refused to update (a lost race)', async () => {
    merged();
    prSync.applyMergedPr.mockResolvedValue(undefined);

    await refresher.refresh();

    expect(events.emit).not.toHaveBeenCalled();
  });

  /**
   * Permissions P2 US-004: the refresh interval is the background entry, so a pass — and every write it
   * makes — runs inside the `ticket-link` component's context.
   */
  it('AC-7: the interval callback closes a deleted PR as SYSTEM/ticket-link', async () => {
    vi.useFakeTimers();
    const seen: Array<ActionContext | undefined> = [];
    repo.findRefreshableFleetLinks.mockResolvedValue([link('a', 1)]);
    github.getPullRequest.mockResolvedValue(null);
    vcsRepo.updateTicketLinkWithPrState.mockImplementationOnce(async () => {
      seen.push(currentContext());
      return { result: 'updated', previousState: null };
    });
    const on = new FleetPrStateRefresher(
      repo as never, github as never, gitlab as never, credentials as never, vcsRepo as never, prSync as never,
      testFleetConfig({ sweepEnabled: true }), events as never, mockAuditRecorder, threads as never,
    );

    on.onModuleInit();
    await vi.advanceTimersByTimeAsync(600_000);
    on.onModuleDestroy();
    vi.useRealTimers();

    expect(vcsRepo.updateTicketLinkWithPrState).toHaveBeenCalledWith('a', 'closed');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.actor).toEqual({ type: 'SYSTEM', id: 'ticket-link' });
  });

  // ── worktree-cleanup US-002: the worktree-PR phase of the same pass ───────────────────────────────
  const worktree = (id: string, prNumber: number, over: Record<string, unknown> = {}) => ({
    id, prNumber, prState: null, prHeadSha: null, repo: gh, ...over,
  });

  it('refreshes a worktree PR state and head without events or a ticket-link write', async () => {
    threads.findRefreshableWorktreePrs.mockResolvedValue([worktree('w1', 7)]);
    github.getPullRequest.mockResolvedValue(pr({ number: 7, state: 'closed', merged: true, headSha: 'abc' }));

    await expect(refresher.refresh()).resolves.toEqual({ skipped: false, checked: 1, changed: 1, failedRepos: 0 });

    expect(github.getPullRequest).toHaveBeenCalledWith('ghs', 'acme', 'app', 7);
    // Branch fix B1: the write names the PR the read was for.
    expect(threads.setWorktreePrState).toHaveBeenCalledWith('w1', 7, 'merged', 'abc');
    expect(events.emit).not.toHaveBeenCalled();
    expect(prSync.applyMergedPr).not.toHaveBeenCalled();
    expect(vcsRepo.updateTicketLinkWithPrState).not.toHaveBeenCalled();
  });

  // Review A-M1: a 404 means the repository moved or the App lost access far more often than a closed PR (GitHub PRs
  // cannot be deleted), and `closed` would offer the worktree for pr_done removal. The worktree keeps its state.
  it('leaves a worktree PR the forge cannot find (404) unchanged and records the attempt', async () => {
    threads.findRefreshableWorktreePrs.mockResolvedValue([worktree('w1', 7, { prState: 'open', prHeadSha: 'abc' })]);
    github.getPullRequest.mockResolvedValue(null);

    await expect(refresher.refresh()).resolves.toEqual({ skipped: false, checked: 1, changed: 0, failedRepos: 0 });

    expect(threads.setWorktreePrState).not.toHaveBeenCalled();
    expect(threads.touchWorktreePrRefresh.mock.calls).toEqual([[['w1']]]);
  });

  // Branch fix B3: an unchanged read still records the attempt, which is what rotates a stable prefix of open PRs
  // behind the rest of the queue. The summary counts no change.
  it('records the attempt for an unchanged PR and counts it as unchanged', async () => {
    threads.findRefreshableWorktreePrs.mockResolvedValue([worktree('w1', 7, { prState: 'draft', prHeadSha: 'abc' })]);
    github.getPullRequest.mockResolvedValue(pr({ number: 7, draft: true, headSha: 'abc' }));

    await expect(refresher.refresh()).resolves.toEqual({ skipped: false, checked: 1, changed: 0, failedRepos: 0 });

    expect(threads.setWorktreePrState).toHaveBeenCalledExactlyOnceWith('w1', 7, 'draft', 'abc');
  });

  // Branch fix B1: a delayed read whose row now names another PR (a publish landed meanwhile) writes nothing and
  // changes nothing, so it never marks the new PR's worktree done.
  it('counts a write that matched no row as unchanged', async () => {
    threads.findRefreshableWorktreePrs.mockResolvedValue([worktree('w1', 7)]);
    github.getPullRequest.mockResolvedValue(pr({ number: 7, state: 'closed', merged: true, headSha: 'abc' }));
    threads.setWorktreePrState.mockResolvedValue(false);

    await expect(refresher.refresh()).resolves.toEqual({ skipped: false, checked: 1, changed: 0, failedRepos: 0 });
  });

  it('skips a worktree whose PR read fails, records its attempt and refreshes the next one', async () => {
    threads.findRefreshableWorktreePrs.mockResolvedValue([worktree('w1', 7), worktree('w2', 8)]);
    github.getPullRequest.mockRejectedValueOnce(new RepoCheckException('provider_error'))
      .mockResolvedValueOnce(pr({ number: 8, state: 'closed' }));

    await expect(refresher.refresh()).resolves.toEqual({ skipped: false, checked: 1, changed: 1, failedRepos: 0 });

    expect(threads.setWorktreePrState.mock.calls).toEqual([['w2', 8, 'closed', null]]);
    // Branch fix B3: the failed read's attempt is recorded, so it cannot hold the head of every batch.
    expect(threads.touchWorktreePrRefresh.mock.calls).toEqual([[['w1']]]);
  });

  it('counts a repo whose reader cannot be built once, for its links and its worktrees alike', async () => {
    repo.findRefreshableFleetLinks.mockResolvedValue([link('a', 1)]);
    threads.findRefreshableWorktreePrs.mockResolvedValue([worktree('w1', 7)]);
    github.mintInstallationToken.mockRejectedValue(new RepoCheckException('app_not_installed'));

    await expect(refresher.refresh()).resolves.toEqual({ skipped: false, checked: 0, changed: 0, failedRepos: 1 });

    expect(threads.findRefreshableWorktreePrs).toHaveBeenCalled();
    expect(vcsRepo.updateTicketLinkWithPrState).not.toHaveBeenCalled();
    expect(threads.setWorktreePrState).not.toHaveBeenCalled();
    // Branch fix B3: the skipped worktrees still record the attempt, so a broken repository cannot starve the queue.
    expect(threads.touchWorktreePrRefresh.mock.calls).toEqual([[['w1']]]);
  });

  it('reads a GitLab worktree PR with the repo credential', async () => {
    threads.findRefreshableWorktreePrs.mockResolvedValue([worktree('w1', 4, { repo: gl })]);
    gitlab.getMergeRequest.mockResolvedValue(pr({ number: 4, state: 'open', draft: true, headSha: 'def' }));

    await expect(refresher.refresh()).resolves.toEqual({ skipped: false, checked: 1, changed: 1, failedRepos: 0 });

    expect(credentials.call).toHaveBeenCalledWith(expect.objectContaining({ id: 'r2', host: 'https://gitlab.example.com' }), 'read', expect.any(Function));
    expect(gitlab.getMergeRequest).toHaveBeenCalledWith(access, 4);
    expect(threads.setWorktreePrState).toHaveBeenCalledWith('w1', 4, 'draft', 'def');
  });
});
