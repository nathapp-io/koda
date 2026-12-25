import { RepoCheckException } from '../git-broker/repo-check.exception';
import { FlowRetryFactsService } from './flow-retry-facts.service';

const SPEC_SHA = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);

function build(provider: 'github' | 'gitlab', opts: { head?: string | null; approved?: string | null; pr?: object | null; reviewed?: boolean; fail?: string } = {}) {
  const file = (text: string | null) => (text === null ? null : { sha: 's', size: 1, content: Buffer.from(text) });
  const contentAt = (ref: string) => file(ref === SPEC_SHA ? (opts.approved === undefined ? '# Spec' : opts.approved) : (opts.head === undefined ? '# Spec' : opts.head));
  const pr = opts.pr === undefined ? { state: 'open', merged: false, headSha: HEAD } : opts.pr;
  const guard = () => { if (opts.fail) throw new RepoCheckException(opts.fail as never); };
  const github = {
    mintReadOnlyToken: vi.fn(async () => { guard(); return { token: 't', expiresAt: new Date() }; }),
    getBranchHead: vi.fn(async (..._args: string[]) => HEAD),
    getFile: vi.fn(async (...args: string[]) => contentAt(args[4])),
    getPullRequest: vi.fn(async () => pr),
  };
  const gitlab = {
    getBranchHead: vi.fn(async (_access: unknown, _branch: string) => HEAD),
    getFile: vi.fn(async (_access: unknown, _path: string, ref: string) => contentAt(ref)),
    getMergeRequest: vi.fn(async () => pr),
  };
  const credentials = { call: vi.fn(async (_repo: unknown, _kind: string, fn: (access: object) => unknown) => { guard(); return fn({}); }) };
  const repos = { findReviewRepo: vi.fn(async () => ({ id: 'r1', provider, owner: 'o', name: 'n', githubInstallationId: 1n })) };
  const reviews = { isReviewed: vi.fn(async () => opts.reviewed ?? true) };
  const service = new FlowRetryFactsService(repos as never, github as never, credentials as never, gitlab as never, reviews as never);
  return { service, github, gitlab, credentials, repos, reviews };
}
const flow = (over: object = {}) => ({
  id: 'flow-1', repoId: 'r1', threadId: null, branch: 'feat/x', specSha: SPEC_SHA,
  features: [{ id: 'f1', feature: 'x', specPath: '.nax/features/x/spec.md', prNumber: 7 }], ...over,
}) as never;
const job = (flowStep: string, ref = 'feat/x') => ({ id: 'j1', flowStep, ref }) as never;
const code = (prefix: string, status = 409) => ({ status, response: { prefix } });

describe.each(['github', 'gitlab'] as const)('FlowRetryFactsService on %s', (provider) => {
  it.each(['SPEC_REVIEW', 'PLAN', 'RUN'])('%s: allows a moved branch with the same spec file', async (step) => {
    await expect(build(provider).service.assertUnchanged(flow(), job(step))).resolves.toBeUndefined();
  });

  it.each(['SPEC_REVIEW', 'PLAN', 'RUN'])('%s: refuses a changed or deleted spec file', async (step) => {
    for (const head of ['# Other', null]) {
      await expect(build(provider, { head }).service.assertUnchanged(flow(), job(step)))
        .rejects.toMatchObject(code('fleet.flows.retrySpecChanged'));
    }
  });

  it('a handed-over feature with no spec file on either commit is unchanged', async () => {
    await expect(build(provider, { head: null, approved: null }).service.assertUnchanged(flow(), job('RUN'))).resolves.toBeUndefined();
  });

  it('RUN: reads the branch its job builds on, which the plan may have chosen', async () => {
    const h = build(provider);
    await h.service.assertUnchanged(flow(), job('RUN', 'feat/from-plan'));
    const read = provider === 'github' ? h.github.getBranchHead : h.gitlab.getBranchHead;
    expect(read.mock.calls[0].at(-1)).toBe('feat/from-plan');
  });

  it('RUN of a handed-over feature: its job is pinned to a commit, so the branch must still be there', async () => {
    const handoff = (specSha: string) => flow({ specSha, features: [{ id: 'f1', feature: 'x', specPath: 's.md', prNumber: null, handoff: true }] });
    const still = build(provider);
    await expect(still.service.assertUnchanged(handoff(HEAD), job('RUN', HEAD))).resolves.toBeUndefined();
    const read = provider === 'github' ? still.github.getBranchHead : still.gitlab.getBranchHead;
    expect(read.mock.calls[0].at(-1)).toBe('feat/x');
    await expect(build(provider).service.assertUnchanged(handoff(SPEC_SHA), job('RUN', SPEC_SHA)))
      .rejects.toMatchObject(code('fleet.flows.retryBranchMoved'));
  });

  it.each(['REVIEW', 'RULE', 'FIX'])('%s: refuses a closed, merged or missing pull request', async (step) => {
    for (const pr of [null, { state: 'closed', merged: false, headSha: HEAD }, { state: 'open', merged: true, headSha: HEAD }]) {
      await expect(build(provider, { pr }).service.assertUnchanged(flow(), job(step)))
        .rejects.toMatchObject(code('fleet.flows.retryPrClosed'));
    }
  });

  it('FIX: refuses a head nobody reviewed; REVIEW does not ask', async () => {
    const h = build(provider, { reviewed: false });
    await expect(h.service.assertUnchanged(flow(), job('FIX'))).rejects.toMatchObject(code('fleet.flows.retryHeadUnreviewed'));
    expect(h.reviews.isReviewed).toHaveBeenCalledWith('r1', 7, HEAD);
    await expect(h.service.assertUnchanged(flow(), job('REVIEW'))).resolves.toBeUndefined();
  });

  it('PRD_REVIEW reads nothing: its job is pinned to a commit', async () => {
    const h = build(provider);
    await h.service.assertUnchanged(flow(), job('PRD_REVIEW'));
    expect(h.repos.findReviewRepo).not.toHaveBeenCalled();
  });

  it.each(['SPEC_REVIEW', 'PLAN'])('%s of a thread flow reads no forge: the publish may not be pushed', async (step) => {
    const h = build(provider);
    await h.service.assertUnchanged(flow({ threadId: 't1' }), job(step));
    expect(h.repos.findReviewRepo).not.toHaveBeenCalled();
  });

  it('answers 503 when the forge cannot be read', async () => {
    await expect(build(provider, { fail: 'provider_unreachable' }).service.assertUnchanged(flow(), job('RUN')))
      .rejects.toMatchObject(code('fleet.flows.retryForgeUnavailable', 503));
  });
});

it('a repository that is no longer connected is a 409', async () => {
  const h = build('github');
  h.repos.findReviewRepo.mockResolvedValue(null as never);
  await expect(h.service.assertUnchanged(flow(), job('RUN'))).rejects.toMatchObject(code('fleet.flows.repoNotConnected'));
});
