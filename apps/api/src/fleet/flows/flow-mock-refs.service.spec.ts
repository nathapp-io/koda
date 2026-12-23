import { Logger } from '@nestjs/common';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import type { FleetFlowFeatureRecord, FleetFlowRecord } from './domain/fleet-flow.domain';
import { FleetFlowCallsService } from './fleet-flow-calls.service';
import { FlowMockRefsService, PRD_READ_MAX_BYTES } from './flow-mock-refs.service';

const SHA = 'a'.repeat(40);
const INBOX = '.nax/features/f/mocks/inbox.html';
const EMPTY = '.nax/features/f/mocks/inbox-empty.html';
const SPEC = `US-001 follows ${INBOX} and ${EMPTY}`;

const feature = (over: Partial<FleetFlowFeatureRecord> = {}): FleetFlowFeatureRecord => ({
  id: 'feature-1', flowId: 'flow-1', position: 0, feature: 'f', specPath: '.nax/features/f/spec.md',
  dependsOn: [], state: 'RUNNING', currentStep: 'PRD_REVIEW', prNumber: null,
  mockPaths: [INBOX, EMPTY], mockRefsMissing: [], ...over,
});
const flow = (over: Partial<FleetFlowRecord> = {}): FleetFlowRecord => ({
  id: 'flow-1', projectId: 'p1', repoId: 'repo-1', entry: 'THREAD', threadId: 'thread-1', ...over,
} as FleetFlowRecord);

type Provider = 'github' | 'gitlab';
interface Options { provider?: Provider; prd?: string | Buffer | null; error?: Error; spec?: string | null }

function build(opts: Options = {}) {
  const provider = opts.provider ?? 'github';
  const prd = opts.prd === undefined ? `{"a":"${INBOX}","b":"${EMPTY}"}` : opts.prd;
  const read = vi.fn(async () => {
    if (opts.error) throw opts.error;
    if (prd === null) return null;
    const content = Buffer.from(prd);
    return { sha: 'blob', size: content.length, content };
  });
  const repos = { findReviewRepo: vi.fn(async () => ({ id: 'repo-1', provider, owner: 'o', name: 'r', githubInstallationId: 1n })) };
  const github = { mintReadOnlyToken: vi.fn(async () => ({ token: 'secret-token' })), getFile: read };
  const credentials = { call: vi.fn(async (_repo: unknown, _kind: string, fn: (access: unknown) => unknown) => fn({ token: 'secret-token' })) };
  const gitlab = { getFile: read };
  const calls = new FleetFlowCallsService(repos as never, github as never, credentials as never, gitlab as never);
  const threads = { publishedSpecContent: vi.fn(async () => (opts.spec === undefined ? SPEC : opts.spec)) };
  const flows = { updateMockRefsMissing: vi.fn(async () => undefined) };
  const audit = { record: vi.fn(async () => undefined) };
  const txManager = { run: vi.fn(async <T>(fn: () => Promise<T>) => fn()) };
  const service = new FlowMockRefsService(calls, threads as never, flows as never, audit as never, txManager as never);
  return { service, read, github, credentials, threads, flows, audit };
}

describe('FlowMockRefsService.checkMockRefs', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined); });
  afterEach(() => { warn.mockRestore(); });

  const stale = { mockRefsMissing: ['.nax/features/f/mocks/old.html'] };

  describe.each<Provider>(['github', 'gitlab'])('on %s', (provider) => {
    it('clears the record when the PRD names every path', async () => {
      const h = build({ provider });
      await h.service.checkMockRefs(flow(), feature(stale), SHA);
      expect(h.flows.updateMockRefsMissing).toHaveBeenCalledExactlyOnceWith('feature-1', []);
      expect(h.audit.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        key: 'system.flow.advance', resourceType: 'flow', resourceId: 'flow-1', projectId: 'p1',
      }));
      expect(warn).not.toHaveBeenCalled();
    });

    it('records the paths the PRD dropped, sorted, reading the PRD at the given head', async () => {
      const h = build({ provider, prd: '{"userStories":[]}' });
      await h.service.checkMockRefs(flow(), feature(), SHA);
      expect(h.flows.updateMockRefsMissing).toHaveBeenCalledExactlyOnceWith('feature-1', [EMPTY, INBOX]);
      expect(h.read.mock.calls[0]).toEqual(expect.arrayContaining(['.nax/features/f/prd.json', SHA]));
    });

    it('stores nothing and logs once when the PRD is not found', async () => {
      const h = build({ provider, prd: null });
      await h.service.checkMockRefs(flow(), feature(), SHA);
      expect(h.flows.updateMockRefsMissing).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledOnce();
    });

    it('stores nothing on a timeout and logs without the token', async () => {
      const h = build({ provider, error: new RepoCheckException('provider_unreachable') });
      await expect(h.service.checkMockRefs(flow(), feature(), SHA)).resolves.toBeUndefined();
      expect(h.flows.updateMockRefsMissing).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledExactlyOnceWith('Flow flow-1 feature f: mock reference check skipped (provider_unreachable)');
    });
  });

  it('uses a read-only token on GitHub and a read credential on GitLab', async () => {
    const github = build();
    await github.service.checkMockRefs(flow(), feature(), SHA);
    expect(github.github.mintReadOnlyToken).toHaveBeenCalledExactlyOnceWith(1n, 'r');
    const gitlab = build({ provider: 'gitlab' });
    await gitlab.service.checkMockRefs(flow(), feature(), SHA);
    expect(gitlab.credentials.call).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'read', expect.any(Function));
    expect(gitlab.github.mintReadOnlyToken).not.toHaveBeenCalled();
  });

  it('counts a path written with escaped slashes as named', async () => {
    const h = build({ prd: `{"a":"${INBOX.replaceAll('/', '\\/')}","b":"${EMPTY}"}` });
    await h.service.checkMockRefs(flow(), feature(stale), SHA);
    expect(h.flows.updateMockRefsMissing).toHaveBeenCalledExactlyOnceWith('feature-1', []);
  });

  it('looks only for the paths the spec names', async () => {
    const h = build({ spec: `only ${EMPTY}`, prd: '{}' });
    await h.service.checkMockRefs(flow(), feature(), SHA);
    expect(h.flows.updateMockRefsMissing).toHaveBeenCalledExactlyOnceWith('feature-1', [EMPTY]);
  });

  it.each([['names none', 'no mocks here'], ['is not stored', null]])('clears the record without a forge read when the spec %s', async (_label, spec) => {
    const h = build({ spec });
    await h.service.checkMockRefs(flow(), feature(stale), SHA);
    expect(h.flows.updateMockRefsMissing).toHaveBeenCalledExactlyOnceWith('feature-1', []);
    expect(h.read).not.toHaveBeenCalled();
  });

  it('writes nothing when the result is the stored one', async () => {
    const h = build();
    await h.service.checkMockRefs(flow(), feature(), SHA);
    expect(h.flows.updateMockRefsMissing).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('applies the substring test to text that is not JSON', async () => {
    const h = build({ prd: `<html>not a PRD ${INBOX}</html>` });
    await h.service.checkMockRefs(flow(), feature(), SHA);
    expect(h.flows.updateMockRefsMissing).toHaveBeenCalledExactlyOnceWith('feature-1', [EMPTY]);
  });

  it('accepts a PRD of exactly the cap', async () => {
    const h = build({ prd: Buffer.alloc(PRD_READ_MAX_BYTES, 'x') });
    await h.service.checkMockRefs(flow(), feature(), SHA);
    expect(h.flows.updateMockRefsMissing).toHaveBeenCalledExactlyOnceWith('feature-1', [EMPTY, INBOX]);
  });

  it.each([PRD_READ_MAX_BYTES + 1, 5 * PRD_READ_MAX_BYTES])('refuses a PRD of %i bytes', async (size) => {
    const h = build({ prd: Buffer.alloc(size, 'x') });
    await h.service.checkMockRefs(flow(), feature(), SHA);
    expect(h.flows.updateMockRefsMissing).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith('Flow flow-1 feature f: mock reference check skipped (prd.json too large)');
  });

  it('catches a failed write and logs the error class only', async () => {
    const h = build({ prd: '{}' });
    h.flows.updateMockRefsMissing.mockRejectedValue(new TypeError('postgres://user:pw@host'));
    await expect(h.service.checkMockRefs(flow(), feature(), SHA)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledExactlyOnceWith('Flow flow-1 feature f: mock reference check skipped (TypeError)');
  });

  it.each([
    ['the feature has no mocks', flow(), feature({ mockPaths: [] })],
    ['the flow has no thread spec', flow({ entry: 'NAX', threadId: null }), feature()],
  ])('does nothing when %s', async (_label, row, item) => {
    const h = build();
    await h.service.checkMockRefs(row, item, SHA);
    expect(h.threads.publishedSpecContent).not.toHaveBeenCalled();
    expect(h.read).not.toHaveBeenCalled();
    expect(h.flows.updateMockRefsMissing).not.toHaveBeenCalled();
  });
});
