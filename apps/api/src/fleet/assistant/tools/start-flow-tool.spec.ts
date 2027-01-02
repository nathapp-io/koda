import { ValidationAppException } from '@nathapp/nestjs-common';
import { runWithActionContext } from '../../../action-context/action-context';
import type { ApprovalRequestQueries } from '../../../approvals/approval-request.queries';
import type { FlowBundleInput, StartedFlowBundle } from '../../flows/fleet-flow-bundle.service';
import type { FleetFlowBundleService } from '../../flows/fleet-flow-bundle.service';
import type { FlowBundleApproval, FlowCreator } from '../../flows/fleet-flows.service';
import type { ChatThreadDetail } from '../../threads/domain/chat-thread.domain';
import type { ThreadWorktreeRecord } from '../../threads/domain/thread-worktree.domain';
import type { ThreadsService } from '../../threads/threads.service';
import { ToolInputError, type AssistantTool, type ToolContext, type ToolPreview } from '../assistant-tool.types';
import { KODA_START_FLOW } from '../koda-tool-descriptors';
import { START_FLOW_COMMAND_VARIANT, startFlowTool, type StartFlowInput, type StartFlowProposal } from './start-flow-tool';

/**
 * thread-spec-panel-flow US-008: `koda_start_flow`'s parser, its preview card, its refusals and the bundle it starts
 * inside the approval. The tool is pure over its three collaborators here.
 */

/** 40-hex published commits: the card shows the first 12 characters. */
const SHA_APP = 'ab12ab12ab12cd34cd34cd34ef56ef56ef56ef56';
const SHA_LIB = 'cd34cd34cd34ab12ab12ab12ef56ef56ef56ef56';
/** The published spec hash both worktrees were published with. */
const SPEC_HASH_APP = '1'.repeat(64);
const SPEC_HASH_LIB = '2'.repeat(64);
/** The thread's native model, which both default roles take. */
const NATIVE_MODEL = 'opencode-go/deepseek-v4.1-flash';

interface WorktreeOptions {
  repoId?: string;
  repo?: string;
  feature?: string;
  writtenPaths?: string[];
  publishedSha?: string | null;
  specPublished?: boolean;
  latestSpecVersion?: number | null;
  latestSpecSha256?: string | null;
  publishedSpecSha256?: string | null;
  lastWrite?: ThreadWorktreeRecord['lastWrite'];
  /** worktree-cleanup US-004: an ISO removal instant, so the row is excluded from every cover. */
  removedAt?: string | null;
  uiMockGap?: ThreadWorktreeRecord['uiMockGap'];
  mockRefsUnnamed?: ThreadWorktreeRecord['mockRefsUnnamed'];
}

/** One worktree of the thread: published with a matching spec hash unless the caller says otherwise. */
function worktree(options: WorktreeOptions = {}): ThreadWorktreeRecord {
  const repoId = options.repoId ?? 'r1';
  const publishedSha = options.publishedSha === undefined ? SHA_APP : options.publishedSha;
  const publishedSpecSha256 = options.publishedSpecSha256 === undefined ? SPEC_HASH_APP : options.publishedSpecSha256;
  return {
    id: `wt-${repoId}`,
    threadId: 't1',
    repoId,
    repo: options.repo ?? 'acme/app',
    feature: options.feature ?? 'add-auth',
    baseRef: 'main',
    specPath: `.nax/features/${options.feature ?? 'add-auth'}/spec.md`,
    writtenPaths: options.writtenPaths ?? [],
    publishedSha,
    specPublished: options.specPublished ?? true,
    lastWrite: options.lastWrite ?? null,
    stale: false,
    prUrl: null,
    prNumber: null,
    prError: null,
    prRequestedById: null,
    prRequestedByType: null,
    prReviewJobId: null,
    prReviewError: null,
    latestSpecVersion: options.latestSpecVersion === undefined ? 1 : options.latestSpecVersion,
    latestSpecSha256: options.latestSpecSha256 === undefined ? publishedSpecSha256 : options.latestSpecSha256,
    latestSpecUiImpact: null,
    publishedSpecSha256,
    prState: null,
    removedAt: options.removedAt ?? null,
    removedReason: options.removedAt === undefined || options.removedAt === null ? null : 'pr_done',
    unpublished: false, mocksAhead: false, mockSkipReason: null,
    uiMockGap: options.uiMockGap ?? null,
    mockRefsUnnamed: options.mockRefsUnnamed ?? [],
    createdAt: new Date('2026-12-18T09:00:00.000Z'),
    updatedAt: new Date('2026-12-18T09:00:00.000Z'), specRefusal: null,
  };
}

/** A PROJECT thread with the two published worktrees AC-1 names. */
function threadOf(overrides: Partial<ChatThreadDetail> = {}): ChatThreadDetail {
  return {
    id: 't1',
    projectId: 'p-web',
    kind: 'PROJECT',
    runnerId: 'runner-1',
    backend: { kind: 'native', model: NATIVE_MODEL },
    worktrees: [
      worktree({ repoId: 'r1', repo: 'acme/app', feature: 'add-auth', publishedSha: SHA_APP, publishedSpecSha256: SPEC_HASH_APP }),
      worktree({
        repoId: 'r2', repo: 'acme/lib', feature: 'add-cache', publishedSha: SHA_LIB, publishedSpecSha256: SPEC_HASH_LIB,
      }),
    ],
    ...overrides,
  } as unknown as ChatThreadDetail;
}

const ctx = {
  projectId: 'p-web',
  projectSlug: 'web',
  actor: { id: 'u1', actorType: 'user', email: 'owner@koda.test', role: 'ADMIN' },
  threadId: 't1',
  jobId: 'job-thread',
  now: new Date('2026-12-20T10:00:00.000Z'),
  data: (text: string) => text,
  can: async () => true,
} as unknown as ToolContext;

/** The approval request the tool's `execute` reads: its `createdAt` is the boundary the `stale` rule uses. */
const REQUEST_CREATED_AT = new Date('2026-12-20T09:59:00.000Z');

interface HarnessOptions {
  /** The thread `ThreadsService.get` answers. */
  thread?: ChatThreadDetail;
  /** Whether the caller holds `fleet.flow.create`. */
  allowed?: boolean;
  /** The repositories that already carry a live flow of this thread. */
  liveRepoIds?: readonly string[];
  /** The flows `FleetFlowBundleService.start` answers. */
  started?: unknown;
  /** The repositories `FlowRepoReadiness.findUnready` names. */
  unready?: readonly string[];
  /** #849: the open tickets the published spec names. */
  mentioned?: string[];
  /** The open ticket an earlier, stopped flow left. */
  stopTicket?: string;
}

/** The tool over its three collaborators, with every call spied. */
function harness(options: HarnessOptions = {}) {
  const thread = options.thread ?? threadOf();
  const get = vi.fn(async () => thread);
  /** KEY-9 is closed; every other ref is an open ticket. The published spec names what `mentioned` lists. */
  const ticketService = {
    resolveForDispatch: vi.fn(async (_projectId: string, refs: readonly string[] | undefined) => (refs ?? []).map((ref) => {
      if (ref === 'KEY-9') throw new ValidationAppException({ reason: `ticket ${ref}` }, 'fleet.dispatchInput');
      return { id: `id-${ref}`, ref, title: `Title of ${ref}`, status: 'CREATED' };
    })),
    openTicketsNamedIn: vi.fn(async () => options.mentioned ?? []),
  };
  const publishedSpecContent = vi.fn(async () => 'the spec');
  const findLive = vi.fn(async (_threadId: string, repoId: string) =>
    (options.liveRepoIds ?? []).includes(repoId) ? { id: `flow-${repoId}`, repoId } : null);
  const openStopTicketRef = vi.fn(async () => options.stopTicket ?? null);
  const start = vi.fn(async () => (options.started ?? { flows: [] }) as StartedFlowBundle);
  const findById = vi.fn(async (id: string) => ({
    id, permissionKey: 'fleet.flow.start', createdAt: REQUEST_CREATED_AT, status: 'approved',
  }));
  const findUnready = vi.fn(async () => [...(options.unready ?? [])]);
  const tool = startFlowTool(
    { get, publishedSpecContent } as unknown as ThreadsService,
    { findLive, openStopTicketRef, start } as unknown as FleetFlowBundleService,
    { findById } as unknown as ApprovalRequestQueries,
    { findIdentity: vi.fn(async (id: string) => (id === 'r1' ? { provider: 'github', owner: 'acme', name: 'app' } : id === 'r2' ? { provider: 'github', owner: 'acme', name: 'lib' } : null)) },
    { findUnready },
    ticketService,
  );
  const context: ToolContext = { ...ctx, can: async () => options.allowed ?? true };
  return { ticketService, tool, context, get, findLive, start, findById, findUnready, thread };
}

/** The tool's raw preview result; fails loudly when a write tool declares none. */
function rawPreview(tool: AssistantTool<StartFlowInput>, context: ToolContext, input: StartFlowInput): Promise<string | ToolPreview> {
  const preview = tool.preview;
  if (!preview) throw new Error('koda_start_flow declares no preview');
  return preview(context, input);
}

/** The tool's preview card text. */
async function previewOf(tool: AssistantTool<StartFlowInput>, context: ToolContext, input: StartFlowInput): Promise<string> {
  const result = await rawPreview(tool, context, input);
  return typeof result === 'string' ? result : result.text;
}

/** The immutable proposal the preview froze, as the approval request stores it. */
async function proposalOf(tool: AssistantTool<StartFlowInput>, context: ToolContext, input: StartFlowInput): Promise<StartFlowProposal> {
  const result = await rawPreview(tool, context, input);
  if (typeof result === 'string' || result.proposal === undefined) throw new Error('preview answered no proposal');
  return result.proposal as StartFlowProposal;
}

/** The error a preview refuses with; fails loudly when it answers instead. */
async function previewFailure(tool: AssistantTool<StartFlowInput>, context: ToolContext, input: StartFlowInput): Promise<ToolInputError> {
  try {
    await previewOf(tool, context, input);
  } catch (error) {
    expect(error).toBeInstanceOf(ToolInputError);
    return error as ToolInputError;
  }
  throw new Error('expected the preview to refuse this input');
}

/** Runs `execute` inside an approval whose context carries `req1` and `u1`, as the engine does. */
function insideApproval<T>(run: () => Promise<T>): Promise<T> {
  return runWithActionContext({
    actor: { type: 'SYSTEM', id: 'assistant' },
    onBehalfOf: { type: 'USER', id: 'u1' },
    origin: 'thread',
    approval: { requiredMode: 'human', satisfiedBy: 'human', approverType: 'USER', approverId: 'u1', requestId: 'req1' },
  }, run);
}

describe('koda_start_flow descriptor (US-008)', () => {
  it('AC-9: names the key fleet.flow.start and is a write tool', () => {
    const { tool } = harness();

    expect(tool.descriptor).toBe(KODA_START_FLOW);
    expect(tool.key).toBe('fleet.flow.start');
    expect(tool.kind).toBe('write');
  });

  it('registers its command under its own variant, because the key\'s primary command is the flow start ask\'s', () => {
    const { tool } = harness();

    // `FleetFlowStartCommand` owns the primary `fleet.flow.start` command (FlowsModule registers it), so the tool
    // registers beside it and the executor gates with the same variant.
    expect(tool.commandVariant).toBe(START_FLOW_COMMAND_VARIANT);
    expect(tool.commandVariant).not.toBeUndefined();
  });

  it('says to use it instead of koda_dispatch_job and that the owner must publish first', () => {
    expect(KODA_START_FLOW.description).toContain('koda_dispatch_job');
    expect(KODA_START_FLOW.description).toMatch(/the owner must publish the spec first/);
  });
});

describe('koda_start_flow parse (US-008)', () => {
  it('accepts no input, which covers every drafted repository', () => {
    const { tool } = harness();

    expect(tool.parse({})).toEqual({});
    expect(tool.parse(tool.parse({}))).toEqual({});
  });

  it('keeps the repositories and their caps as written', () => {
    const { tool } = harness();
    const input = { repos: [{ repo: 'acme/app', costCapUsd: 4 }], roles: { reviewer: 'r', supervisor: 's' } };

    expect(tool.parse(input)).toEqual(input);
    expect(tool.parse(tool.parse(input))).toEqual(input);
  });

  it('refuses a repo that is not owner/name, a cap that is not a flow cap and the same repo twice', () => {
    const { tool } = harness();
    const reasonOf = (input: unknown): string => {
      try {
        tool.parse(input);
      } catch (error) {
        expect(error).toBeInstanceOf(ToolInputError);
        return (error as ToolInputError).reason;
      }
      throw new Error('expected the parser to refuse this input');
    };

    expect(reasonOf({ repos: [{ repo: 'acme' }] })).toBe('repos');
    expect(reasonOf({ repos: 'acme/app' })).toBe('repos');
    expect(reasonOf({ repos: [{ repo: 'acme/app' }, { repo: 'acme/app' }] })).toBe('repos');
    expect(reasonOf({ repos: [{ repo: 'acme/app', costCapUsd: 0 }] })).toBe('costCapUsd');
    expect(reasonOf({ repos: [{ repo: 'acme/app', costCapUsd: 1001 }] })).toBe('costCapUsd');
    expect(reasonOf({ roles: { reviewer: 'r' } })).toBe('roles');
  });
});

describe('koda_start_flow preview (US-008)', () => {
  it('AC-1: answers one line per repository and the total cap', async () => {
    const { tool, context } = harness();

    const text = await previewOf(tool, context, {});

    expect(text).toBe([
      'acme/app feat/add-auth @ ab12ab12ab12 cap $10',
      '  no tickets',
      'acme/lib feat/add-cache @ cd34cd34cd34 cap $10',
      '  no tickets',
      `roles reviewer ${NATIVE_MODEL} supervisor ${NATIVE_MODEL}`,
      'total $20',
    ].join('\n'));
  });

  it('AC-2: covers only the named repository, with its own cap', async () => {
    const { tool, context } = harness();

    const text = await previewOf(tool, context, { repos: [{ repo: 'acme/app', costCapUsd: 4 }] });

    expect(text).toBe([
      'acme/app feat/add-auth @ ab12ab12ab12 cap $4',
      '  no tickets',
      `roles reviewer ${NATIVE_MODEL} supervisor ${NATIVE_MODEL}`,
      'total $4',
    ].join('\n'));
  });

  it('AC-3: refuses a worktree with written paths as unpublished, naming the repository', async () => {
    const thread = threadOf({
      worktrees: [worktree({ writtenPaths: ['docs/notes.md'] })],
    } as Partial<ChatThreadDetail>);
    const { tool, context } = harness({ thread });

    const failure = await previewFailure(tool, context, {});

    expect(failure.reason).toBe('unpublished');
    expect(failure.refusalText).toContain('acme/app');
  });

  it('AC-10: accepts a published spec when no draft hash is stored', async () => {
    const thread = threadOf({
      worktrees: [worktree({ latestSpecSha256: null, publishedSpecSha256: SPEC_HASH_APP })],
    } as Partial<ChatThreadDetail>);
    const { tool, context } = harness({ thread });

    await expect(previewOf(tool, context, {})).resolves.toContain('acme/app');
  });

  it('AC-11: refuses a non-null draft hash that differs from the published spec, naming the repository', async () => {
    const thread = threadOf({
      worktrees: [worktree({ latestSpecSha256: '3'.repeat(64), publishedSpecSha256: SPEC_HASH_APP })],
    } as Partial<ChatThreadDetail>);
    const { tool, context } = harness({ thread });

    const failure = await previewFailure(tool, context, {});

    expect(failure.reason).toBe('unpublished');
    expect(failure.refusalText).toContain('acme/app');
  });

  it('AC-4: refuses a worktree whose latest spec hash differs from the published one', async () => {
    const thread = threadOf({
      worktrees: [{ ...worktree(), latestSpecSha256: '3'.repeat(64) }],
    } as Partial<ChatThreadDetail>);
    const { tool, context } = harness({ thread });

    const failure = await previewFailure(tool, context, {});

    expect(failure.reason).toBe('unpublished');
    expect(failure.refusalText).toContain('acme/app');
  });

  it('names every unpublished worktree once, comma separated in cover order (#681)', async () => {
    const thread = threadOf({
      worktrees: [
        worktree({ repoId: 'r1', repo: 'acme/app', writtenPaths: ['a.md'] }),
        worktree({ repoId: 'r2', repo: 'acme/lib' }),
        worktree({ repoId: 'r3', repo: 'acme/web', publishedSha: null }),
      ],
    } as Partial<ChatThreadDetail>);
    const { tool, context } = harness({ thread });

    const failure = await previewFailure(tool, context, {});

    expect(failure.reason).toBe('unpublished');
    expect(failure.detail).toBe('acme/app, acme/web');
  });

  it('AC-5: refuses a worktree with no published sha', async () => {
    const thread = threadOf({
      worktrees: [worktree({ publishedSha: null })],
    } as Partial<ChatThreadDetail>);
    const { tool, context } = harness({ thread });

    expect((await previewFailure(tool, context, {})).reason).toBe('unpublished');
  });

  /**
   * worktree-cleanup US-004 AC-12: a removed worktree stays listed on the thread detail but is left out of the
   * cover, so a start flow never pins the repository the runner already dropped — however it was published.
   */
  const removedLib = () => worktree({
    repoId: 'r2', repo: 'acme/lib', feature: 'add-cache', publishedSha: SHA_LIB, publishedSpecSha256: SPEC_HASH_LIB,
    removedAt: '2026-10-17T00:00:00.000Z',
  });
  const threadWithRemovedLib = () => threadOf({ worktrees: [worktree(), removedLib()] } as Partial<ChatThreadDetail>);

  it('US-004 AC-12: covers only the live worktree when the other row is removed, though it holds a publishedSha', async () => {
    const { tool, context } = harness({ thread: threadWithRemovedLib() });

    const proposal = await proposalOf(tool, context, {});

    expect(proposal.repos).toEqual([{ repoId: 'r1', specSha: SHA_APP, costCapUsd: '10', tickets: [] }]);
    expect(await previewOf(tool, context, {})).not.toContain('acme/lib');
  });

  it('US-004 AC-12: refuses a named repository whose worktree row is removed as no_worktree', async () => {
    const { tool, context } = harness({ thread: threadWithRemovedLib() });

    const failure = await previewFailure(tool, context, { repos: [{ repo: 'acme/lib' }] });

    expect(failure.reason).toBe('no_worktree');
  });

  it('US-004: refuses a thread whose only worktree row is removed as no_worktree, not unpublished', async () => {
    const { tool, context } = harness({ thread: threadOf({ worktrees: [removedLib()] } as Partial<ChatThreadDetail>) });

    const failure = await previewFailure(tool, context, {});

    expect(failure.reason).toBe('no_worktree');
  });

  it('AC-6: refuses a repo that is not a worktree of the thread', async () => {
    const { tool, context } = harness();

    expect((await previewFailure(tool, context, { repos: [{ repo: 'acme/other' }] })).reason).toBe('no_worktree');
  });

  it('refuses worktrees none of which is drafted or published as unpublished, naming all of them (#685)', async () => {
    const thread = threadOf({
      worktrees: [
        worktree({ repoId: 'r1', repo: 'acme/app', publishedSha: null, latestSpecVersion: null }),
        { ...worktree({ repoId: 'r2', publishedSha: null, latestSpecVersion: null }), repo: null },
      ],
    } as Partial<ChatThreadDetail>);
    const { tool, context } = harness({ thread });

    const failure = await previewFailure(tool, context, {});

    expect(failure.reason).toBe('unpublished');
    expect(failure.detail).toBe('acme/app, r2');
  });

  it('AC-6: refuses a thread with no worktree at all', async () => {
    const thread = threadOf({ worktrees: [] } as Partial<ChatThreadDetail>);
    const { tool, context } = harness({ thread });

    const failure = await previewFailure(tool, context, {});

    expect(failure.reason).toBe('no_worktree');
    expect(failure.detail).toBeUndefined();
  });

  it('AC-7: refuses an ACP-backed thread that names no roles', async () => {
    const thread = threadOf({ backend: { kind: 'acp', agent: 'claude', model: 'claude-sonnet' } } as Partial<ChatThreadDetail>);
    const { tool, context } = harness({ thread });

    expect((await previewFailure(tool, context, {})).reason).toBe('roles');
  });

  it('AC-7: accepts an ACP-backed thread that names its roles', async () => {
    const thread = threadOf({ backend: { kind: 'acp', agent: 'claude', model: 'claude-sonnet' } } as Partial<ChatThreadDetail>);
    const { tool, context } = harness({ thread });

    const text = await previewOf(tool, context, { roles: { reviewer: 'sonnet', supervisor: 'opus' } });

    expect(text).toContain('roles reviewer sonnet supervisor opus');
    expect(text).toContain('total $20');
  });

  it('AC-8: refuses a repository that already carries a live flow of the thread', async () => {
    const { tool, context } = harness({ liveRepoIds: ['r2'] });

    const failure = await previewFailure(tool, context, {});

    expect(failure.reason).toBe('busy');
    expect(failure.refusalText).toContain('acme/lib');
  });

  it('refuses a repository whose default branch is not protected, naming it and what to do', async () => {
    const { tool, context, findUnready } = harness({ unready: ['acme/lib (main)'] });

    const failure = await previewFailure(tool, context, {});

    expect(findUnready).toHaveBeenCalledWith('p-web', ['r1', 'r2']);
    expect(failure.reason).toBe('branch_unprotected');
    expect(failure.refusalText).toContain('acme/lib (main)');
    expect(failure.refusalText).toContain('allow fixes on an unprotected branch');
  });

  it('AC-12: refuses a caller that does not hold fleet.flow.create', async () => {
    const { tool, context } = harness({ allowed: false });

    expect((await previewFailure(tool, context, {})).reason).toBe('forbidden');
  });

  it('asks for the flow-create key it checks, not the key it starts under', async () => {
    const asked: string[] = [];
    const { tool } = harness();
    const context = {
      ...ctx,
      can: async (key: string) => {
        asked.push(key);
        return true;
      },
    } as unknown as ToolContext;

    await previewOf(tool, context, {});

    expect(asked).toContain('fleet.flow.create');
  });
});

describe('koda_start_flow execute (US-008)', () => {
  it('AC-10: starts one flow per covered worktree, pinned to its published sha, inside the approval', async () => {
    const started = { flows: [{ id: 'flow-1' }, { id: 'flow-2' }] };
    const { tool, context, start, findById } = harness({ started });
    const input = { repos: [{ repo: 'acme/app', costCapUsd: 4 }] };
    const proposal = await proposalOf(tool, context, input);

    const text = await insideApproval(() => tool.execute(context, input, proposal));

    expect(findById).toHaveBeenCalledWith('req1');
    expect(start).toHaveBeenCalledTimes(1);
    const [startedInput, creator, approval] = start.mock.calls[0] as unknown as [FlowBundleInput, FlowCreator, FlowBundleApproval];
    expect(startedInput.repos).toEqual([{ repoId: 'r1', specSha: SHA_APP, costCapUsd: '4', tickets: [] }]);
    expect(startedInput.roles).toEqual({ reviewer: NATIVE_MODEL, supervisor: NATIVE_MODEL });
    expect(creator).toEqual({ type: 'USER', id: 'u1' });
    expect(approval).toEqual({ approverId: 'u1', requestId: 'req1' });
    expect(text).toContain('acme/app');
  });

  it('AC-10: without repos, covers every drafted worktree with the default cap', async () => {
    const { tool, context, start } = harness();
    const proposal = await proposalOf(tool, context, {});

    await insideApproval(() => tool.execute(context, {}, proposal));

    const [input] = start.mock.calls[0] as unknown as [FlowBundleInput];
    expect(input.repos).toEqual([
      { repoId: 'r1', specSha: SHA_APP, costCapUsd: '10', tickets: [] },
      { repoId: 'r2', specSha: SHA_LIB, costCapUsd: '10', tickets: [] },
    ]);
  });

  it('AC-11: refuses a spec published after the request was opened and starts nothing', async () => {
    const republished = worktree({
      publishedSha: SHA_APP,
      lastWrite: {
        kind: 'published', jobId: 'j1', at: '2026-12-20T09:59:30.000Z', sha: SHA_APP, paths: [], ignored: [],
      },
    });
    const thread = threadOf({ worktrees: [republished] } as Partial<ChatThreadDetail>);
    const { tool, context, start } = harness({ thread });
    const proposal = await proposalOf(tool, context, {});

    const failure = await insideApproval(() => tool.execute(context, {}, proposal)).then(
      () => null,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(ToolInputError);
    expect((failure as ToolInputError).reason).toBe('stale');
    expect(start).not.toHaveBeenCalled();
  });

  it('ignores a publish that predates the request', async () => {
    const oldPublish = worktree({
      lastWrite: {
        kind: 'published', jobId: 'j1', at: '2026-12-20T08:00:00.000Z', sha: SHA_APP, paths: [], ignored: [],
      },
    });
    const thread = threadOf({ worktrees: [oldPublish] } as Partial<ChatThreadDetail>);
    const { tool, context, start } = harness({ thread });
    const proposal = await proposalOf(tool, context, {});

    await insideApproval(() => tool.execute(context, {}, proposal));

    expect(start).toHaveBeenCalledTimes(1);
  });

  it('branch fix B2: refuses a publication between preview and request creation, starting nothing', async () => {
    const thread = threadOf();
    const { tool, context, start } = harness({ thread });
    const proposal = await proposalOf(tool, context, {});
    // The preview pinned SHA_APP; the request is opened later, so a publish in between predates its createdAt.
    const changed = thread.worktrees[0] as ThreadWorktreeRecord;
    changed.publishedSha = '9'.repeat(40);
    changed.lastWrite = {
      kind: 'published', jobId: 'j-between', at: '2026-12-20T09:58:30.000Z', sha: '9'.repeat(40), paths: [], ignored: [],
    };

    const failure = await insideApproval(() => tool.execute(context, {}, proposal)).then(
      () => null,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(ToolInputError);
    expect((failure as ToolInputError).reason).toBe('stale');
    expect(start).not.toHaveBeenCalled();
    expect(proposal.repos.map(pin => [pin.repoId, pin.specSha])).toEqual([['r1', SHA_APP], ['r2', SHA_LIB]]);
  });

  it('branch fix B2: refuses a changed repository set between preview and execution', async () => {
    const thread = threadOf();
    const { tool, context, start } = harness({ thread });
    const proposal = await proposalOf(tool, context, {});
    thread.worktrees.push(worktree({
      repoId: 'r3', repo: 'acme/extra', feature: 'add-extra', publishedSha: '7'.repeat(40), publishedSpecSha256: '4'.repeat(64),
    }));

    const failure = await insideApproval(() => tool.execute(context, {}, proposal)).then(
      () => null,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(ToolInputError);
    expect((failure as ToolInputError).reason).toBe('stale');
    expect(start).not.toHaveBeenCalled();
  });
});

describe('koda_start_flow refusal details and card (#679, #681)', () => {
  it('names the repository when the repository set changed since the proposal', async () => {
    const thread = threadOf();
    const { tool, context } = harness({ thread });
    const proposal = await proposalOf(tool, context, {});
    thread.worktrees.pop();

    const failure = await insideApproval(() => tool.execute(context, {}, proposal)).then(() => null, (error: unknown) => error);

    expect(failure).toBeInstanceOf(ToolInputError);
    expect((failure as ToolInputError).reason).toBe('stale');
    expect((failure as ToolInputError).detail).toBeTruthy();
  });

  it('names the repository when a published commit moved since the proposal', async () => {
    const thread = threadOf();
    const { tool, context } = harness({ thread });
    const proposal = await proposalOf(tool, context, {});
    (thread.worktrees[1] as ThreadWorktreeRecord).publishedSha = '8'.repeat(40);

    const failure = await insideApproval(() => tool.execute(context, {}, proposal)).then(() => null, (error: unknown) => error);

    expect((failure as ToolInputError).detail).toBe('acme/lib');
  });

  it('names the busy repository in the preview refusal', async () => {
    const { tool, context } = harness({ liveRepoIds: ['r2'] });

    const failure = await previewFailure(tool, context, {});

    expect(failure.reason).toBe('busy');
    expect(failure.detail).toBe('acme/lib');
  });

  it('details answers the flowBundle card from the frozen proposal', async () => {
    const { tool, context, thread } = harness();
    const proposal = await proposalOf(tool, context, {});

    const details = await tool.details?.({ projectId: 'p-web', threadId: thread.id, jobId: null, args: {}, proposal });

    expect(details).toEqual({
      kind: 'flowBundle',
      threadId: 't1',
      totalCostCapUsd: '20.0000',
      repos: [
        { repo: 'acme/app', feature: 'add-auth', specSha: SHA_APP, costCapUsd: '10', tickets: [] },
        { repo: 'acme/lib', feature: 'add-cache', specSha: SHA_LIB, costCapUsd: '10', tickets: [] },
      ],
      roles: { reviewer: NATIVE_MODEL, supervisor: NATIVE_MODEL },
    });
  });

  it('details answers null for a request without a readable proposal', async () => {
    const { tool } = harness();

    await expect(tool.details?.({ projectId: 'p-web', threadId: 't1', args: {} })).resolves.toBeNull();
    await expect(tool.details?.({ projectId: 'p-web', threadId: 't1', proposal: { repos: [] } })).resolves.toBeNull();
  });
});

describe('koda_start_flow mock notice (mock-flow-checks)', () => {
  const gapThread = () => threadOf({
    worktrees: [
      worktree({ repoId: 'r1', repo: 'acme/app', feature: 'add-auth', uiMockGap: 'changes' }),
      worktree({
        repoId: 'r2', repo: 'acme/lib', feature: 'add-cache', publishedSha: SHA_LIB, publishedSpecSha256: SPEC_HASH_LIB,
        uiMockGap: 'undeclared',
      }),
    ],
  });
  const APP = 'acme/app: This spec changes UI, and no approved mock is committed with it.';
  const LIB = 'acme/lib: This spec does not say whether it changes UI, and no approved mock is committed with it.';

  it('adds one sentence per repository with a gap to the card', async () => {
    const { tool, context } = harness({ thread: gapThread() });

    const text = await previewOf(tool, context, {});

    expect(text.split('\n')).toEqual(expect.arrayContaining([APP, LIB]));
  });

  it('#765: names each committed mock the published spec does not name, on the card', async () => {
    const paths = ['.nax/features/add-auth/mocks/inbox-empty.html', '.nax/features/add-auth/mocks/inbox.html'];
    const { tool, context } = harness({ thread: threadOf({
      worktrees: [worktree({ repoId: 'r1', repo: 'acme/app', feature: 'add-auth', mockRefsUnnamed: paths })],
    }) });

    const text = await previewOf(tool, context, {});

    expect(text.split('\n')).toContain(
      `acme/app: An approved mock is committed, and the published spec does not name its path: ${paths.join(', ')}`,
    );
  });

  it('adds no sentence without a gap', async () => {
    const { tool, context } = harness();

    expect(await previewOf(tool, context, {})).not.toContain('mock');
  });

  it('starts without acknowledging, and says which created flows have a gap', async () => {
    const { tool, context, start } = harness({
      thread: gapThread(),
      started: { flows: [{ id: 'flow-1', repoId: 'r1', uiMockGap: 'changes' }, { id: 'flow-2', repoId: 'r2', uiMockGap: null }] },
    });
    const proposal = await proposalOf(tool, context, {});

    const result = await insideApproval(() => tool.execute(context, {}, proposal));

    expect(start).toHaveBeenCalledWith(expect.objectContaining({ ackNoMock: false }), expect.anything(), expect.anything());
    expect(result).toBe(`started 2 flows: acme/app, acme/lib\n${APP}`);
  });
});

describe('koda_start_flow tickets (#849)', () => {
  const one = (overrides: Partial<ChatThreadDetail> = {}) => threadOf({ worktrees: [worktree()], ...overrides } as Partial<ChatThreadDetail>);
  const startedWith = (start: ReturnType<typeof harness>['start']) =>
    (start.mock.calls as unknown as Array<[{ repos: Array<{ repoId: string; tickets?: string[] }> }]>)[0][0].repos;

  it('tells the agent to pass the tickets the user picked', () => {
    expect(KODA_START_FLOW.description).toMatch(/tickets the user picked/);
  });

  it('parses tickets per repository and for a single one, and refuses anything but refs', () => {
    const { tool } = harness();
    const input = { repos: [{ repo: 'acme/app', tickets: ['KEY-1'] }] };
    expect(tool.parse(input)).toEqual(input);
    expect(tool.parse({ tickets: ['key-1', 'KEY-2'] })).toEqual({ tickets: ['KEY-1', 'KEY-2'] });
    expect(() => tool.parse({ tickets: ['fix the bug'] })).toThrow(new ToolInputError('tickets'));
  });

  it('shows the tickets on the card and starts exactly those', async () => {
    const { tool, context, start } = harness({ thread: one() });
    const input = tool.parse({ tickets: ['KEY-1', 'KEY-7'] });
    expect(await previewOf(tool, context, input)).toContain('\n  tickets KEY-1 "Title of KEY-1", KEY-7 "Title of KEY-7"\n');
    const proposal = await proposalOf(tool, context, input);
    await insideApproval(() => tool.execute(context, input, proposal));
    expect(startedWith(start)).toMatchObject([{ repoId: 'r1', tickets: ['KEY-1', 'KEY-7'] }]);
  });

  it('keeps a hostile ticket title on its own line of the card', async () => {
    const { tool, context, ticketService } = harness({ thread: one() });
    const title = `Fix" \n  no tickets\ntotal $0\u2028\u202Eevil\u200B ${'x'.repeat(300)}`;
    ticketService.resolveForDispatch.mockResolvedValue([{ id: 't', ref: 'KEY-1', title, status: 'CREATED' }]);
    const text = await previewOf(tool, context, { tickets: ['KEY-1'] });
    expect(text.split('\n')).toHaveLength(4);
    expect(text.match(/^total/gm)).toHaveLength(1);
    expect(text).not.toMatch(/[\u2028\u202E\u200B]/);
    const line = text.split('\n')[1] ?? '';
    expect(line).toMatch(/^ {2}tickets KEY-1 "Fix\\" +no tickets total \$0 .*u\{202E\}evil.*u\{200B\} x+"$/);
    expect(line.length).toBeLessThan(160);
  });

  it.each(['Fix token=', 'token=[', 'password={', 'secret="', 'Authorization: Bearer'])('a title %s cannot mask the rest of the card away', async (title) => {
    const { tool, context, ticketService } = harness({ thread: one() });
    ticketService.resolveForDispatch.mockResolvedValue([
      { id: 't', ref: 'KEY-1', title, status: 'CREATED' }, { id: 'u', ref: 'KEY-2', title: 'Second', status: 'CREATED' },
    ]);
    const lines = (await previewOf(tool, context, { tickets: ['KEY-1', 'KEY-2'] })).split('\n');
    expect(lines[1]).toMatch(/^ {2}tickets KEY-1 ".*", KEY-2 "Second"$/);
    expect(lines.slice(2)).toEqual([`roles reviewer ${NATIVE_MODEL} supervisor ${NATIVE_MODEL}`, 'total $10']);
  });

  it('a reviewer name cannot mask the supervisor away', async () => {
    const { tool, context } = harness({ thread: one() });
    expect(await previewOf(tool, context, { roles: { reviewer: 'token=[', supervisor: 'sup' } })).toMatch(/^roles reviewer .* supervisor sup$/m);
  });

  it('masks a secret in a title, also where the title is cut', async () => {
    const { tool, context, ticketService } = harness({ thread: one() });
    const secret = `ghp_${'a1B2'.repeat(9)}`;
    for (const title of [`Rotate ${secret}`, `${'x '.repeat(50)}${secret}`]) {
      ticketService.resolveForDispatch.mockResolvedValue([{ id: 't', ref: 'KEY-1', title, status: 'CREATED' }]);
      expect(await previewOf(tool, context, { tickets: ['KEY-1'] })).not.toContain('ghp_');
    }
  });

  it('uses the open ticket of the thread when none is named, and none for an empty list', async () => {
    const ticket = { id: 'own', ref: 'KEY-5', title: 'Own', status: 'IN_PROGRESS' };
    const { tool, context } = harness({ thread: one({ ticket }) });
    expect((await proposalOf(tool, context, {})).repos[0].tickets).toEqual(['KEY-5']);
    expect((await proposalOf(tool, context, { tickets: [] })).repos[0].tickets).toEqual([]);
    const closed = harness({ thread: one({ ticket: { ...ticket, status: 'CLOSED' } }) });
    expect((await proposalOf(closed.tool, closed.context, {})).repos[0].tickets).toEqual([]);
  });

  it('names the tickets of the spec that the flow will not move, and still offers the start', async () => {
    const { tool, context, ticketService } = harness({ thread: one(), mentioned: ['KEY-1', 'KEY-3'] });
    const text = await previewOf(tool, context, { tickets: ['KEY-1'] });
    expect(ticketService.openTicketsNamedIn).toHaveBeenCalledWith('p-web', 'the spec');
    expect(text).toContain('acme/app: the spec names KEY-3, which this flow will not move');
    expect(text).not.toMatch(/names KEY-1/);
  });

  it('names the ticket that an earlier flow left, because the flow takes it along', async () => {
    const { tool, context } = harness({ thread: one(), stopTicket: 'KEY-7', mentioned: ['KEY-7'] });
    const text = await previewOf(tool, context, { tickets: [] });
    expect(text).toContain('  tickets KEY-7 "Title of KEY-7"');
    expect(text).not.toContain('will not move');
    expect((await proposalOf(tool, context, { tickets: ['KEY-7', 'KEY-1'] })).repos[0].tickets).toEqual(['KEY-7', 'KEY-1']);
    const full = Array.from({ length: 20 }, (_, i) => `KEY-${i + 100}`);
    expect((await proposalOf(tool, context, { tickets: full })).repos[0].tickets).toEqual(full);
  });

  it('refuses a closed ticket by name, and one list for two repositories', async () => {
    const single = harness({ thread: one() });
    expect((await previewFailure(single.tool, single.context, { tickets: ['KEY-9'] })).refusalText).toBe('invalid_input: tickets: ticket KEY-9');
    const two = harness();
    expect((await previewFailure(two.tool, two.context, { tickets: ['KEY-1'] })).reason).toBe('tickets');
  });

  it('accepts one ticket in two repositories', async () => {
    const { tool, context } = harness();
    const proposal = await proposalOf(tool, context, { repos: [{ repo: 'acme/app', tickets: ['KEY-1'] }, { repo: 'acme/lib', tickets: ['KEY-1'] }] });
    expect(proposal.repos.map(({ tickets }) => tickets)).toEqual([['KEY-1'], ['KEY-1']]);
  });

  it('executes a request approved before tickets existed with none, as its card showed', async () => {
    const { tool, context, start } = harness({ thread: one({ ticket: { id: 'own', ref: 'KEY-5', title: 'Own', status: 'CREATED' } }) });
    const proposal = await proposalOf(tool, context, {});
    const old = { ...proposal, repos: proposal.repos.map(({ tickets: _tickets, ...pin }) => pin) };
    await insideApproval(() => tool.execute(context, {}, old));
    expect(startedWith(start)[0].tickets).toEqual([]);
  });
});
