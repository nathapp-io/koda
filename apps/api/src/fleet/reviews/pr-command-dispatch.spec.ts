import { I18nCoreModule, I18nWrapper } from '@nathapp/nestjs-common';
import { Test, type TestingModule } from '@nestjs/testing';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentContext } from '../../action-context/action-context';
import { ConflictAppException } from '../../common/exceptions/conflict-app.exception';
import { BudgetPausedException } from '../budgets/budget.exceptions';
import type { FleetRepoRecord } from '../repos/domain/fleet-repo.domain';
import type { AcceptedPrCommand } from './pr-command';
import { PrCommandService } from './pr-command.service';

const I18N_RESOURCES_PATH = join(__dirname, '../../i18n');
const ENABLER = { type: 'USER' as const, id: 'u1' };
const repo: FleetRepoRecord = {
  id: 'r1', projectId: 'p1', provider: 'github', owner: 'o', name: 'n', defaultBranch: 'main',
  githubInstallationId: 5n, createdById: 'creator', createdAt: new Date(0), autoReview: false,
  autoReviewProfiles: ['reviewer'], autoReviewMaxCostUsd: '2.5000', autoReviewEnabledById: null,
  autoReviewEnabledByType: null, autoReviewEnabledAt: null, commentCommands: true,
  commentCommandsEnabledById: 'u1', commentCommandsEnabledByType: 'USER', commentCommandsEnabledAt: new Date(0),
};
const accepted = (command: 'fix' | 'review' = 'fix'): AcceptedPrCommand => ({
  delivery: { repoId: 'r1', prNumber: 7, commentId: 'c1', body: `/koda ${command}`, authorLogin: 'alice', authorIsBot: false },
  command, commandId: 'cmd-1',
});
let i18n: I18nWrapper;
let moduleRef: TestingModule;
beforeAll(async () => {
  moduleRef = await Test.createTestingModule({
    imports: [I18nCoreModule.forRoot({ fallbackLanguage: 'en', loaderOptions: { path: I18N_RESOURCES_PATH, watch: false } })],
  }).compile();
  i18n = moduleRef.get(I18nWrapper);
});

// api-testing: a container built in `beforeAll` is closed in the matching `afterAll`, or its DI graph and reflector
// metadata outlive the file.
afterAll(async () => {
  await moduleRef?.close();
});

function make() {
  const settle = vi.fn(async (_id: string, _result: unknown) => undefined);
  const commands = { settle };
  const repos = { findCommentCommandRepo: vi.fn(async () => repo) };
  const authorizer = {
    isWriter: vi.fn(async () => true),
    openPr: vi.fn(async () => ({ kind: 'open' as const, pr: { number: 7, headSha: 'sha', draft: false, headRepoFullName: 'o/n', updatedAt: new Date(0) } })),
  };
  const gate = { check: vi.fn(async () => ENABLER) };
  const limiter = { record: vi.fn(() => true), release: vi.fn() };
  const dispatch = vi.fn(async () => ({ job: { id: 'job-1' } }));
  const replier = { post: vi.fn(async () => true) };
  const service = new PrCommandService(commands as never, repos as never, authorizer as never, gate as never, limiter as never,
    { dispatch } as never, replier as never, i18n);
  return { service, settle, limiter, dispatch, replier };
}

beforeEach(() => vi.resetAllMocks());

describe('PrCommandService dispatchCommand', () => {
  it('AC-1: dispatches FIX for the comment PR with repo review settings and settles its job id', async () => {
    const h = make();
    await h.service.process(accepted('fix'));
    expect(h.dispatch).toHaveBeenCalledExactlyOnceWith('u1', 'p1', {
      command: 'FIX', repoId: 'r1', prNumber: 7, profiles: ['reviewer'], maxCostUsd: 2.5,
    }, { auditKey: 'system.pr-command.dispatch' });
    expect(h.settle).toHaveBeenCalledExactlyOnceWith('cmd-1', { outcome: 'dispatched', jobId: 'job-1' });
  });

  it('AC-2: dispatches REVIEW for the comment PR', async () => {
    const h = make();
    await h.service.process(accepted('review'));
    expect(h.dispatch).toHaveBeenCalledWith('u1', 'p1', expect.objectContaining({ command: 'REVIEW', repoId: 'r1', prNumber: 7 } ), { auditKey: 'system.pr-command.dispatch' });
  });

  it('AC-3/4: dispatch runs with the enabler behalf and pr-command component context', async () => {
    const h = make();
    let context: ReturnType<typeof currentContext> = undefined;
    h.dispatch.mockImplementation(async () => {
      context = currentContext();
      return { job: { id: 'job-1' } };
    });
    await h.service.process(accepted());
    expect(h.dispatch).toHaveBeenCalledOnce();
    expect(context).toMatchObject({ actor: { type: 'SYSTEM', id: 'pr-command' }, onBehalfOf: ENABLER });
  });

  it('AC-5/6: posts the successful outcome reply on the same PR after settling', async () => {
    const h = make();
    await h.service.process(accepted());
    expect(h.settle).toHaveBeenCalledWith('cmd-1', { outcome: 'dispatched', jobId: 'job-1' });
    expect(h.replier.post).toHaveBeenCalledWith(repo, 7, expect.stringMatching(/^koda:.*fix.*job-1/));
  });

  it('AC-8/9: fleet.jobs conflict releases one slot and settles already_running', async () => {
    const h = make();
    h.dispatch.mockRejectedValue(new ConflictAppException({}, 'fleet.jobs'));
    await h.service.process(accepted());
    expect(h.limiter.release).toHaveBeenCalledOnce();
    expect(h.settle).toHaveBeenCalledExactlyOnceWith('cmd-1', { outcome: 'refused:already_running' });
  });

  it('AC-10/11: budget pause settles budget_paused without releasing its slot', async () => {
    const h = make();
    h.dispatch.mockRejectedValue(new BudgetPausedException({ id: 'b1', scopeType: 'PROJECT', scopeId: 'p1', scopeKey: 'p1' }));
    await h.service.process(accepted());
    expect(h.limiter.release).not.toHaveBeenCalled();
    expect(h.settle).toHaveBeenCalledExactlyOnceWith('cmd-1', { outcome: 'refused:budget_paused' });
  });

  it('AC-12: unknown dispatch failures settle failed:dispatch', async () => {
    const h = make();
    h.dispatch.mockRejectedValue(new TypeError('dispatch broke'));
    await h.service.process(accepted());
    expect(h.settle).toHaveBeenCalledExactlyOnceWith('cmd-1', { outcome: 'failed:dispatch' });
  });

  it('AC-13: reply failure does not change the settled dispatched outcome', async () => {
    const h = make();
    h.replier.post.mockRejectedValue(new Error('forge down'));
    await h.service.process(accepted());
    expect(h.settle).toHaveBeenCalledExactlyOnceWith('cmd-1', { outcome: 'dispatched', jobId: 'job-1' });
  });
});
