import { FleetFlowBundleService } from './fleet-flow-bundle.service';
import { FleetFlowsService } from './fleet-flows.service';

/** mock-flow-checks: what a started flow records about the mocks of its worktree. No database. */
const SHA = '1'.repeat(40);
const ROLES = { reviewer: 'acp:claude', supervisor: 'native:fast' };

function setup(options: { gap: 'changes' | 'undeclared' | null; slugs: string[] }) {
  const worktree = {
    repoId: 'r1', feature: 'add-auth', specPath: '.nax/features/add-auth/spec.md', removedAt: null,
    uiMockGap: options.gap,
  };
  const thread = {
    id: 't1', projectId: 'p1', repoId: 'r1', runnerId: 'runner-1', publishedSha: SHA, preApproval: null,
    createdById: 'u1', createdByType: 'USER', worktrees: [worktree],
  };
  const created = vi.fn(async (data: { features: unknown[] }) => ({ ...data, id: 'flow-1', state: 'PENDING', approvalRequestId: null }));
  const flows = {
    create: created,
    findOpenStopTicket: vi.fn(async () => null),
    approve: vi.fn(async () => ({ id: 'flow-1', projectId: 'p1', entry: 'THREAD', features: [], state: 'APPROVED' })),
    setApprovalRequestId: vi.fn(async () => ({ id: 'flow-1', projectId: 'p1', entry: 'THREAD', features: [], state: 'PENDING', approvalRequestId: 'ask' })),
    findLiveForThread: vi.fn(async () => null),
  };
  const threads = {
    lockForFlow: vi.fn(async () => thread),
    committedMockSlugs: vi.fn(async () => options.slugs),
  };
  const asks = { open: vi.fn(async () => ({ status: 'pending', request: { id: 'ask' } })) };
  const tx = { run: vi.fn(async (fn: () => Promise<unknown>) => fn()) };
  const service = new FleetFlowsService(
    flows as never, threads as never, {} as never, asks as never,
    { record: vi.fn() } as never, { record: vi.fn() } as never, tx as never, {} as never, {} as never);
  const bundle = new FleetFlowBundleService(flows as never, service, threads as never, tx as never);
  return { service, bundle, created, threads };
}

const startBundle = (bundle: FleetFlowBundleService, ackNoMock: boolean) => bundle.start(
  { projectId: 'p1', threadId: 't1', repos: [{ repoId: 'r1', specSha: SHA, costCapUsd: '10' }], roles: ROLES, ackNoMock },
  { type: 'USER', id: 'u1' },
  { approverId: 'u1', requestId: null },
);

const createThreadFlow = (service: FleetFlowsService, ackNoMock?: boolean, feature = 'add-auth') => service.create(
  {
    entry: 'THREAD', threadId: 't1', roles: ROLES, costCapUsd: '10',
    features: [{ feature, specPath: `.nax/features/${feature}/spec.md`, dependsOn: [] }],
    ...(ackNoMock === undefined ? {} : { ackNoMock }),
  },
  { type: 'USER', id: 'u1' },
  { projectId: 'p1' },
);

describe.each([
  ['bundle', (s: ReturnType<typeof setup>, ack: boolean) => startBundle(s.bundle, ack)],
  ['single thread flow', (s: ReturnType<typeof setup>, ack: boolean) => createThreadFlow(s.service, ack)],
])('the mock record of a started %s', (_name, start) => {
  it('records an acknowledged gap', async () => {
    const harness = setup({ gap: 'changes', slugs: [] });

    await start(harness, true);

    expect(harness.created).toHaveBeenCalledWith(expect.objectContaining({
      uiMockGap: 'changes', uiMockGapAcked: true, features: [expect.objectContaining({ mockPaths: [] })],
    }));
  });

  it('starts a flow with a gap nobody acknowledged', async () => {
    const harness = setup({ gap: 'undeclared', slugs: [] });

    await start(harness, false);

    expect(harness.created).toHaveBeenCalledWith(expect.objectContaining({ uiMockGap: 'undeclared', uiMockGapAcked: false }));
  });

  it('records no acknowledgement without a gap, and the committed mock paths sorted', async () => {
    const harness = setup({ gap: null, slugs: ['inbox', 'inbox-empty'] });

    await start(harness, true);

    expect(harness.threads.committedMockSlugs).toHaveBeenCalledWith('t1', 'r1');
    expect(harness.created).toHaveBeenCalledWith(expect.objectContaining({
      uiMockGap: null,
      uiMockGapAcked: false,
      features: [expect.objectContaining({
        mockPaths: ['.nax/features/add-auth/mocks/inbox-empty.html', '.nax/features/add-auth/mocks/inbox.html'],
      })],
    }));
  });

  it('records empty paths when no set is committed or it changed since the publish', async () => {
    const harness = setup({ gap: null, slugs: [] });

    await start(harness, false);

    expect(harness.created).toHaveBeenCalledWith(expect.objectContaining({
      features: [expect.objectContaining({ mockPaths: [] })],
    }));
  });
});

describe('the mock record of a feature other than the worktree\'s', () => {
  it('names no paths, because the mocks are committed under the worktree\'s feature', async () => {
    const harness = setup({ gap: null, slugs: ['inbox'] });

    await createThreadFlow(harness.service, undefined, 'other-feature');

    expect(harness.created).toHaveBeenCalledWith(expect.objectContaining({
      features: [expect.objectContaining({ feature: 'other-feature', mockPaths: [] })],
    }));
  });
});
