import { NotFoundAppException } from '@nathapp/nestjs-common';
import { ConflictAppException } from '../../../common/exceptions/conflict-app.exception';
import { BudgetPausedException } from '../../budgets/budget.exceptions';
import type { DispatchResultDto, FleetJobDto } from '../../jobs/dto/fleet-job.dto';
import { FleetJobsService } from '../../jobs/fleet-jobs.service';
import type { KnowledgeRepoRef } from '../../knowledge/knowledge-index.domain';
import { KnowledgeIndexService } from '../../knowledge/knowledge-index.service';
import { ToolActionError, ToolInputError, type AssistantTool, type ToolContext } from '../assistant-tool.types';
import { KODA_REQUEUE_JOB } from '../koda-tool-descriptors';
import { requeueJobTool, type RequeueJobInput } from './requeue-job-tool';
import type { ToolPreview } from '../assistant-tool.types';

/**
 * Fleet S5b 2b2 US-004: `koda_requeue_job`'s parser, its masked preview and the requeue it runs on approval. The
 * tool is pure over its two collaborators here — the DB-backed path (route, propose, approve, the job really
 * requeued) is `test/integration/fleet/assistant-requeue-job-tool.integration.spec.ts`.
 */

const ctx = {
  projectId: 'p-web',
  projectSlug: 'web',
  actor: { id: 'dev-1', actorType: 'user', email: 'dev@koda.test' },
  threadId: 't1',
  jobId: 'job-thread',
  now: new Date('2026-10-23T09:00:00.000Z'),
  data: (text: string) => text,
} as unknown as ToolContext;

/** An MCP call: it runs in the project but from no thread, so there is no origin thread to record. */
const mcpCtx = { ...ctx, threadId: null, jobId: null } as unknown as ToolContext;

/** The project's one repository, as `KnowledgeIndexService.resolveProjectRepo` would answer it (2b2-D4). */
const REPO: KnowledgeRepoRef = {
  id: 'r1',
  projectId: 'p-web',
  provider: 'github',
  owner: 'acme',
  name: 'app',
  defaultBranch: 'trunk',
  githubInstallationId: null,
};

/** The job `FleetJobsService.get` answers: a FAILED RUN on the project's repository (2b2-D5). */
const JOB = {
  id: 'j1', projectId: 'p-web', repoId: 'r1', ref: 'trunk', command: 'RUN', feature: 'add-auth',
  maxCostUsd: '0.5', state: 'FAILED',
} as unknown as FleetJobDto;

/** The requeue the service answers, as `DispatchResultDto.job` carries it. */
const RESULT = { job: { id: 'j1', state: 'QUEUED' }, placement: { assigned: false, runnerId: null, misfits: [] } } as unknown as DispatchResultDto;

/** The token AC-15 hides: a GitHub PAT shape (`ghp_` plus 36 alphanumerics). */
const TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';

interface HarnessOptions {
  /** The job `get` answers, or the error it throws instead. */
  job?: FleetJobDto | Error;
  /** What `resolveProjectRepo` answers; `null` is a repository that no longer resolves (2b2-D4). */
  repo?: KnowledgeRepoRef | null;
  /** The error `requeue` throws instead of answering. */
  fails?: unknown;
  /** The requeue `requeue` answers. */
  answer?: DispatchResultDto;
}

/** The tool over its two collaborators, with every call spied. */
function harness(options: HarnessOptions = {}) {
  const get = vi.fn(async () => {
    if (options.job instanceof Error) throw options.job;
    return options.job ?? JOB;
  });
  const requeue = vi.fn(async (..._args: Parameters<FleetJobsService['requeue']>) => {
    if (options.fails !== undefined) throw options.fails;
    return options.answer ?? RESULT;
  });
  const resolveProjectRepo = vi.fn(async () => (options.repo === undefined ? REPO : options.repo));
  const tool = requeueJobTool(
    { get, requeue } as unknown as FleetJobsService,
    { resolveProjectRepo } as unknown as KnowledgeIndexService,
  );
  return { get, requeue, resolveProjectRepo, tool };
}

/** The `reason` a parser refuses with; fails loudly when it accepts or throws something else. */
function reasonOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ToolInputError);
    return (error as ToolInputError).reason;
  }
  throw new Error('expected the parser to refuse this input');
}

/** The error a call throws; fails loudly when it answers instead. */
async function failureOf(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to refuse');
}

/** The tool's preview; fails loudly when a write tool declares none. */
function previewOf(tool: AssistantTool<RequeueJobInput>, input: RequeueJobInput): Promise<string | ToolPreview> {
  const preview = tool.preview;
  if (!preview) throw new Error('koda_requeue_job declares no preview');
  return preview(ctx, input);
}

/** The preview's refusal reason; the preview throws rather than answering. */
async function previewReasonOf(tool: AssistantTool<RequeueJobInput>, input: RequeueJobInput): Promise<string> {
  const failure = await failureOf(() => previewOf(tool, input));
  expect(failure).toBeInstanceOf(ToolInputError);
  return (failure as ToolInputError).reason;
}

describe('koda_requeue_job parse (US-004)', () => {
  it('AC-1: an empty input refuses with reason jobId', () => {
    expect(reasonOf(() => harness().tool.parse({}))).toBe('jobId');
  });

  it('keeps the job id as written', () => {
    const tool = harness().tool;

    expect(tool.parse({ jobId: 'j1' })).toEqual({ jobId: 'j1' });
    expect(tool.parse({ jobId: 'x'.repeat(64) }).jobId).toBe('x'.repeat(64));
  });

  it('refuses a jobId that is missing, not a string, empty or over 64 characters (2b2-D3)', () => {
    const tool = harness().tool;

    expect(reasonOf(() => tool.parse({ jobId: undefined }))).toBe('jobId');
    expect(reasonOf(() => tool.parse({ jobId: null }))).toBe('jobId');
    expect(reasonOf(() => tool.parse({ jobId: 7 }))).toBe('jobId');
    expect(reasonOf(() => tool.parse({ jobId: '' }))).toBe('jobId');
    expect(reasonOf(() => tool.parse({ jobId: 'x'.repeat(65) }))).toBe('jobId');
    expect(reasonOf(() => tool.parse(null))).toBe('jobId');
  });

  it('is a write tool that needs update FleetJob', () => {
    const tool = harness().tool;

    expect(tool.descriptor).toBe(KODA_REQUEUE_JOB);
    expect(tool.kind).toBe('write');
    expect(tool.key).toBe('fleet.job.requeue');
  });
});

describe('koda_requeue_job preview (US-004)', () => {
  it('AC-2: a FAILED job on a resolved repository answers the masked three-line proposal', async () => {
    const { tool } = harness();

    expect(await previewOf(tool, tool.parse({ jobId: 'j1' }))).toBe(
      'Requeue job j1 in web:\n' +
      'RUN add-auth on acme/app @ trunk, now FAILED\n' +
      'max cost: $0.5',
    );
  });

  it('AC-3: a repository that no longer resolves is named by the job\'s repoId', async () => {
    const { tool } = harness({ repo: null });

    const preview = await previewOf(tool, tool.parse({ jobId: 'j1' }));

    expect(String(preview).split('\n')[1]).toBe('RUN add-auth on r1 @ trunk, now FAILED');
  });

  it('AC-4: a job the state machine cannot requeue refuses with reason state', async () => {
    const { tool } = harness({ job: { ...JOB, state: 'RUNNING' } as FleetJobDto });

    expect(await previewReasonOf(tool, tool.parse({ jobId: 'j1' }))).toBe('state');
  });

  it('#299: the state and command refusals say why', async () => {
    const running = harness({ job: { ...JOB, state: 'RUNNING' } as FleetJobDto }).tool;
    const thread = harness({ job: { ...JOB, command: 'THREAD', state: 'CRASHED' } as FleetJobDto }).tool;

    expect(((await failureOf(() => previewOf(running, running.parse({ jobId: 'j1' })))) as ToolInputError).detail)
      .toBe('the job is RUNNING; only a FAILED, CRASHED or CANCELLED job can be requeued');
    expect(((await failureOf(() => previewOf(thread, thread.parse({ jobId: 'j1' })))) as ToolInputError).detail)
      .toBe('a THREAD job cannot be requeued with this tool');
  });

  it('AC-5: a THREAD job refuses with reason command, whatever its state (2b2-R5)', async () => {
    const { tool } = harness({ job: { ...JOB, command: 'THREAD', state: 'CRASHED' } as FleetJobDto });

    expect(await previewReasonOf(tool, tool.parse({ jobId: 'j1' }))).toBe('command');
  });

  it('a PHASE job refuses with reason command and says why', async () => {
    const { tool } = harness({ job: { ...JOB, command: 'PHASE' } as FleetJobDto });

    const failure = await failureOf(() => previewOf(tool, tool.parse({ jobId: 'j1' }))) as ToolInputError;

    expect(failure.reason).toBe('command');
    expect(failure.detail).toBe('a PHASE job cannot be requeued; its mission starts the next attempt');
  });

  it('AC-6: reads the job through FleetJobsService.get with the context project', async () => {
    const { get, tool } = harness();

    await previewOf(tool, tool.parse({ jobId: 'j1' }));

    expect(get.mock.calls).toEqual([['p-web', 'j1', 'dev-1']]);
  });

  it('AC-15: the preview is masked, so a token in the feature never appears', async () => {
    const { tool } = harness({ job: { ...JOB, feature: TOKEN } as FleetJobDto });

    const preview = await previewOf(tool, tool.parse({ jobId: 'j1' }));

    expect(preview).not.toContain(TOKEN);
    // The field is masked in place, not dropped: the user still reads the job line the feature belongs to.
    expect(preview).toBe(
      'Requeue job j1 in web:\n' +
      'RUN [masked] on acme/app @ trunk, now FAILED\n' +
      'max cost: $0.5',
    );
  });

  it('resolves the job\'s own repository by repoId, not by owner/name', async () => {
    const { resolveProjectRepo, tool } = harness();

    await previewOf(tool, tool.parse({ jobId: 'j1' }));

    expect(resolveProjectRepo.mock.calls).toEqual([['p-web', { repoId: 'r1' }]]);
  });

  it('previews a CONFIG_EDIT job the state machine accepts, naming its command', async () => {
    const { tool } = harness({ job: { ...JOB, command: 'CONFIG_EDIT', feature: 'deps-bump' } as FleetJobDto });

    expect(await previewOf(tool, tool.parse({ jobId: 'j1' }))).toBe(
      'Requeue job j1 in web:\n' +
      'CONFIG_EDIT deps-bump on acme/app @ trunk, now FAILED\n' +
      'max cost: $0.5',
    );
  });

  it('refuses the three live states, not only RUNNING (2b2-D5)', async () => {
    for (const state of ['QUEUED', 'ASSIGNED', 'RUNNING', 'UPLOADING', 'COMPLETED', 'ESCALATED']) {
      const { tool } = harness({ job: { ...JOB, state } as FleetJobDto });
      expect(await previewReasonOf(tool, tool.parse({ jobId: 'j1' })), state).toBe('state');
    }
    for (const state of ['CRASHED', 'FAILED', 'CANCELLED']) {
      const { tool } = harness({ job: { ...JOB, state } as FleetJobDto });
      expect(String(await previewOf(tool, tool.parse({ jobId: 'j1' }))).split('\n')[1]).toBe(`RUN add-auth on acme/app @ trunk, now ${state}`);
    }
  });

  it('checks the command before the state, so a QUEUED THREAD job answers command too', async () => {
    const { tool } = harness({ job: { ...JOB, command: 'THREAD', state: 'QUEUED' } as FleetJobDto });

    expect(await previewReasonOf(tool, tool.parse({ jobId: 'j1' }))).toBe('command');
  });

  it('lets a refusal of the job read through untouched, so a foreign job still answers not_found', async () => {
    const notFound = new NotFoundAppException({}, 'fleet.jobs');
    const { tool } = harness({ job: notFound });

    expect(await failureOf(() => previewOf(tool, tool.parse({ jobId: 'j1' })))).toBe(notFound);
  });

  it('does not read the repository when the job cannot be requeued', async () => {
    const { resolveProjectRepo, tool } = harness({ job: { ...JOB, state: 'RUNNING' } as FleetJobDto });

    await failureOf(() => previewOf(tool, tool.parse({ jobId: 'j1' })));

    expect(resolveProjectRepo).not.toHaveBeenCalled();
  });
});

describe('koda_requeue_job execute (US-004)', () => {
  it('AC-7: requeues as the requester, in the context project, the job the input named', async () => {
    const { requeue, tool } = harness();

    await tool.execute(ctx, tool.parse({ jobId: 'j1' }));

    expect(requeue.mock.calls).toEqual([['dev-1', 'p-web', 'j1', { originThreadId: 't1' }]]);
  });

  it('AC-8 (thread-pipeline-awareness): names the calling thread as the requeue\'s origin thread, so that thread hears about the new attempt', async () => {
    const { requeue, tool } = harness();

    await tool.execute(ctx, tool.parse({ jobId: 'j1' }));

    expect(requeue.mock.calls[0]?.[3]).toEqual({ originThreadId: 't1' });
  });

  it('AC-13 (thread-pipeline-awareness): with no thread it calls the service with exactly three arguments and no options', async () => {
    const { requeue, tool } = harness();

    await tool.execute(mcpCtx, tool.parse({ jobId: 'j1' }));

    expect(requeue.mock.calls).toEqual([['dev-1', 'p-web', 'j1']]);
    expect(requeue.mock.calls[0]).toHaveLength(3);
  });

  it('AC-8: answers the requeued job and the path a human can open', async () => {
    const { tool } = harness();

    expect(await tool.execute(ctx, tool.parse({ jobId: 'j1' }))).toBe('requeued j1: QUEUED /web/fleet/jobs/j1');
  });

  it('AC-9: a job the state machine now refuses becomes the action\'s refusal text', async () => {
    const { tool } = harness({ fails: new ConflictAppException({ state: 'QUEUED' }, 'fleet.jobState') });

    const failure = await failureOf(() => tool.execute(ctx, tool.parse({ jobId: 'j1' })));

    expect(failure).toBeInstanceOf(ToolActionError);
    expect((failure as ToolActionError).text).toBe('requeue refused: job is QUEUED');
  });

  it('AC-10: a budget pause becomes the action\'s refusal text as well', async () => {
    const { tool } = harness({ fails: new BudgetPausedException({ id: 'bp1', scopeType: 'project', scopeId: 'p1', scopeKey: 'project:p1' }) });

    const failure = await failureOf(() => tool.execute(ctx, tool.parse({ jobId: 'j1' })));

    expect(failure).toBeInstanceOf(ToolActionError);
    expect((failure as ToolActionError).text).toBe('requeue refused: budget paused for project:p1');
  });

  it('rethrows a refusal the helper cannot name, so not-found still answers not_found', async () => {
    const notFound = new Error('gone');
    const { tool } = harness({ fails: notFound });

    expect(await failureOf(() => tool.execute(ctx, tool.parse({ jobId: 'j1' })))).toBe(notFound);
  });

  it('rethrows anything that is not an AppException', async () => {
    const boom = new Error('connection reset');
    const { tool } = harness({ fails: boom });

    expect(await failureOf(() => tool.execute(ctx, tool.parse({ jobId: 'j1' })))).toBe(boom);
  });

  it('names an already-active feature conflict the same way', async () => {
    const { tool } = harness({ fails: new ConflictAppException({ activeJobId: 'j9' }, 'fleet.jobs') });

    const failure = await failureOf(() => tool.execute(ctx, tool.parse({ jobId: 'j1' })));

    expect((failure as ToolActionError).text).toBe('requeue refused: job j9 is already active for this feature');
  });

  it('does not re-read the job: the service is the one authority at approval (2b2-D6)', async () => {
    const { get, tool } = harness();

    await tool.execute(ctx, tool.parse({ jobId: 'j1' }));

    expect(get).not.toHaveBeenCalled();
  });
});
