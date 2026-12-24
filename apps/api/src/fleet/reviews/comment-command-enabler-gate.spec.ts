import type { FleetRepoRecord } from '../repos/domain/fleet-repo.domain';
import type { IFleetPrReviewRepository } from './domain/fleet-pr-review.domain';
import { CommentCommandEnablerGate } from './comment-command-enabler-gate';

const repoRecord = (over: Partial<FleetRepoRecord> = {}): FleetRepoRecord => ({
  id: 'r1', projectId: 'p1', provider: 'github', owner: 'o', name: 'n', defaultBranch: 'main',
  githubInstallationId: 1n, createdById: 'creator', createdAt: new Date('2026-11-01T00:00:00.000Z'),
  autoReview: false, autoReviewProfiles: [], autoReviewMaxCostUsd: '1.0000',
  commentCommands: true, commentCommandsEnabledById: 'u1', commentCommandsEnabledByType: 'USER',
  autoReviewEnabledById: null, autoReviewEnabledByType: null, autoReviewEnabledAt: null, ...over,
});

function setup(options: {
  repo?: FleetRepoRecord;
  access?: { exists: boolean; disabled: boolean };
  keys?: ReadonlySet<string>;
} = {}) {
  const repo = options.repo ?? repoRecord();
  const reviews = {
    findPrincipalAccess: vi.fn().mockResolvedValue(options.access ?? { exists: true, disabled: false }),
  } as unknown as IFleetPrReviewRepository;
  const permissions = { effectiveKeys: vi.fn().mockResolvedValue(options.keys ?? new Set(['fleet.job.dispatch'])) };
  const repos = { disableCommentCommands: vi.fn().mockResolvedValue(true) };
  return { gate: new CommentCommandEnablerGate(reviews, permissions as never, repos as never), repo, reviews, permissions, repos };
}

describe('CommentCommandEnablerGate.check', () => {
  it('AC-1: returns the stored enabler as a PrincipalRef when mayDispatch allows it', async () => {
    const { gate, repo } = setup();
    await expect(gate.check(repo)).resolves.toEqual({ type: 'USER', id: 'u1' });
  });

  it('AC-2/3: returns null without reading permissions when the repo has no stored enabler', async () => {
    const { gate, repo, reviews, permissions, repos } = setup({
      repo: repoRecord({ commentCommandsEnabledById: null, commentCommandsEnabledByType: null }),
    });
    await expect(gate.check(repo)).resolves.toBeNull();
    expect(reviews.findPrincipalAccess).not.toHaveBeenCalled();
    expect(permissions.effectiveKeys).not.toHaveBeenCalled();
    expect(repos.disableCommentCommands).not.toHaveBeenCalled();
  });

  it('AC-4: returns null when the enabler no longer has dispatch permission', async () => {
    const { gate, repo } = setup({ keys: new Set() });
    await expect(gate.check(repo)).resolves.toBeNull();
  });

  it("AC-5: disables comment commands with the repo and stored enabler ids when permission is lost", async () => {
    const { gate, repo, repos } = setup({ keys: new Set() });
    await gate.check(repo);
    expect(repos.disableCommentCommands).toHaveBeenCalledWith('r1', 'enabler_lost_access', 'u1');
  });
});
