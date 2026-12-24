import { Test, type TestingModule } from '@nestjs/testing';
import { I18nCoreModule, I18nWrapper } from '@nathapp/nestjs-common';
import { join } from 'node:path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentActor, type ActionActor } from '../../action-context/action-context';
import { currentBookkeepingReason } from '../../action-context/audit-coverage';
import type { BookkeepingReason } from '../../action-context/audit-coverage.reasons';
import type { PrincipalRef } from '../../permissions/permissions.types';
import type { FleetRepoRecord } from '../repos/domain/fleet-repo.domain';
import type { SettlePrCommand } from './domain/fleet-pr-command.domain';
import type { OpenPrResult } from './pr-command-authorizer';
import type { AcceptedPrCommand } from './pr-command';
import { PrCommandService } from './pr-command.service';

/**
 * US-006: the ordering rule of `PrCommandService.process`, its refusals, its replies and its settle.
 *
 * The service runs over stub collaborators; the replies go through the *real* i18n runtime (the same
 * `I18nCoreModule` registration `AppModule` uses) and the real `src/i18n` resources, so a reply that
 * does not start with `koda:` — a missing key falls back to the key itself — fails AC-7 instead of
 * passing on a hand-written string.
 */

/** apps/api/src/i18n — the directory the app's i18n loader reads. */
const I18N_RESOURCES_PATH = join(__dirname, '../../i18n');

const ENABLER: PrincipalRef = { type: 'USER', id: 'u1' };

const repoRecord = (over: Partial<FleetRepoRecord> = {}): FleetRepoRecord => ({
  id: 'r1', projectId: 'p1', provider: 'github', owner: 'o', name: 'n', defaultBranch: 'main',
  githubInstallationId: 1n, createdById: 'creator', createdAt: new Date(0),
  autoReview: false, autoReviewProfiles: [], autoReviewMaxCostUsd: '1.0000',
  autoReviewEnabledById: null, autoReviewEnabledByType: null, autoReviewEnabledAt: null,
  commentCommands: true, commentCommandsEnabledById: 'u1', commentCommandsEnabledByType: 'USER',
  commentCommandsEnabledAt: new Date(0),
  ...over,
});

const accepted = (over: Partial<AcceptedPrCommand> = {}): AcceptedPrCommand => ({
  delivery: { repoId: 'r1', prNumber: 7, commentId: '991', body: '/koda fix', authorLogin: 'alice', authorIsBot: false },
  command: 'fix',
  commandId: 'cmd-1',
  ...over,
});

let i18n: I18nWrapper;
let i18nModule: TestingModule | undefined;

beforeAll(async () => {
  i18nModule = await Test.createTestingModule({
    imports: [I18nCoreModule.forRoot({ fallbackLanguage: 'en', loaderOptions: { path: I18N_RESOURCES_PATH, watch: false } })],
  }).compile();
  i18n = i18nModule.get(I18nWrapper);
});

/**
 * The service over stub collaborators. `settle` records the bookkeeping reason that was active when it
 * ran (AC-12), the gate records the action context it was called under (AC-13), and `dispatch` is the
 * `FleetJobsService` the dispatch step of US-018 uses — nothing in this story may reach it (AC-11).
 */
function make(options: { repo?: FleetRepoRecord | null } = {}) {
  const reasons: (BookkeepingReason | undefined)[] = [];
  const settle = vi.fn(async (_id: string, _result: SettlePrCommand) => {
    reasons.push(currentBookkeepingReason());
  });
  const commands = { insertCommand: vi.fn(async () => null), settle };

  const findCommentCommandRepo = vi.fn(async (_repoId: string) =>
    options.repo === undefined ? repoRecord() : options.repo,
  );
  const repos = { findCommentCommandRepo };

  const isWriter = vi.fn(async (_repo: FleetRepoRecord, _login: string): Promise<boolean> => true);
  const openPr = vi.fn(async (_repo: FleetRepoRecord, _prNumber: number): Promise<OpenPrResult> => ({
    kind: 'open',
    pr: { number: 7, headSha: 'sha', draft: false, headRepoFullName: 'o/n', updatedAt: new Date(0) },
  }));
  const authorizer = { isWriter, openPr };

  const seen: (ActionActor | undefined)[] = [];
  const check = vi.fn(async (_repo: FleetRepoRecord): Promise<PrincipalRef | null> => {
    seen.push(currentActor());
    return ENABLER;
  });
  const gate = { check };

  const record = vi.fn((_now: Date) => true);
  const limiter = { record };

  const dispatch = vi.fn(async (..._args: unknown[]) => ({ job: { id: 'job-1' } }));
  const jobs = { dispatch };

  const post = vi.fn(async (_repo: FleetRepoRecord, _prNumber: number, _body: string) => true);
  const replier = { post };

  const service = new PrCommandService(
    commands as never,
    repos as never,
    authorizer as never,
    gate as never,
    limiter as never,
    jobs as never,
    replier as never,
    i18n,
  );
  return { service, commands, settle, reasons, findCommentCommandRepo, isWriter, openPr, check, seen, record, dispatch, post };
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe('PrCommandService.process: step 1, the commenter', () => {
  it('AC-1: a commenter without write access settles refused:not_allowed', async () => {
    const { service, isWriter, settle } = make();
    isWriter.mockResolvedValue(false);

    await service.process(accepted());

    expect(isWriter).toHaveBeenCalledExactlyOnceWith(repoRecord(), 'alice');
    expect(settle).toHaveBeenCalledExactlyOnceWith('cmd-1', { outcome: 'refused:not_allowed' });
  });

  it('AC-2: a commenter without write access is posted no reply', async () => {
    const { service, isWriter, post } = make();
    isWriter.mockResolvedValue(false);

    await service.process(accepted());

    expect(post).not.toHaveBeenCalled();
  });

  it('AC-3: a commenter without write access never reaches the enabler gate', async () => {
    const { service, isWriter, check } = make();
    isWriter.mockResolvedValue(false);

    await service.process(accepted());

    expect(check).not.toHaveBeenCalled();
  });

  it('AC-4: a writer lookup that throws settles failed:forge_lookup', async () => {
    const { service, isWriter, settle } = make();
    isWriter.mockRejectedValue(new Error('forge down'));

    await service.process(accepted());

    expect(settle).toHaveBeenCalledExactlyOnceWith('cmd-1', { outcome: 'failed:forge_lookup' });
  });

  it('AC-5: a writer lookup that throws is posted no reply', async () => {
    const { service, isWriter, post } = make();
    isWriter.mockRejectedValue(new Error('forge down'));

    await service.process(accepted());

    expect(post).not.toHaveBeenCalled();
  });
});

describe('PrCommandService.process: step 2, the enabler gate', () => {
  it('AC-6: a writer whose gate answers null settles refused:not_enabled', async () => {
    const { service, check, settle } = make();
    check.mockResolvedValue(null);

    await service.process(accepted());

    expect(check).toHaveBeenCalledExactlyOnceWith(repoRecord());
    expect(settle).toHaveBeenCalledExactlyOnceWith('cmd-1', { outcome: 'refused:not_enabled' });
  });

  it('AC-7: that refusal is posted as a koda: reply naming the command', async () => {
    const { service, check, post } = make();
    check.mockResolvedValue(null);

    await service.process(accepted());

    expect(post).toHaveBeenCalledTimes(1);
    const [, prNumber, body] = post.mock.calls[0] as [FleetRepoRecord, number, string];
    expect(prNumber).toBe(7);
    expect(body.startsWith('koda:')).toBe(true);
    expect(body).toContain('fix');
  });
});

describe('PrCommandService.process: step 3, the pull request', () => {
  it('AC-8: a fork PR settles refused:fork', async () => {
    const { service, openPr, settle } = make();
    openPr.mockResolvedValue({ kind: 'fork' });

    await service.process(accepted());

    expect(settle).toHaveBeenCalledExactlyOnceWith('cmd-1', { outcome: 'refused:fork' });
  });

  it('AC-9: a PR that is not open settles refused:not_open', async () => {
    const { service, openPr, settle } = make();
    openPr.mockResolvedValue({ kind: 'not_open' });

    await service.process(accepted());

    expect(settle).toHaveBeenCalledExactlyOnceWith('cmd-1', { outcome: 'refused:not_open' });
  });

  it('AC-15: a listing that throws settles failed:forge_lookup and is posted no reply', async () => {
    const { service, openPr, settle, post } = make();
    openPr.mockRejectedValue(new Error('listing failed'));

    await service.process(accepted());

    expect(settle).toHaveBeenCalledExactlyOnceWith('cmd-1', { outcome: 'failed:forge_lookup' });
    expect(post).not.toHaveBeenCalled();
  });
});

describe('PrCommandService.process: step 4, the dispatch window', () => {
  it('AC-10: a full dispatch window settles refused:busy', async () => {
    const { service, record, settle } = make();
    record.mockReturnValue(false);

    await service.process(accepted());

    expect(record).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledExactlyOnceWith('cmd-1', { outcome: 'refused:busy' });
  });

  it('AC-11: a full dispatch window reaches no dispatch at all', async () => {
    const { service, record, dispatch, post } = make();
    record.mockReturnValue(false);
    const dispatchCommand = vi.spyOn(service as any, 'dispatchCommand');

    await service.process(accepted());

    // The dispatch step of US-018 is what calls `FleetJobsService.dispatch`; neither may run.
    expect(dispatch).not.toHaveBeenCalled();
    expect(dispatchCommand).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
  });
});

describe('PrCommandService.process: bookkeeping and the action context', () => {
  it('AC-12: the settle runs inside fleet.pr-command-bookkeeping', async () => {
    const { service, reasons } = make();

    await service.process(accepted());

    expect(reasons).toEqual(['fleet.pr-command-bookkeeping']);
  });

  it('AC-13: the gate runs with the action context component pr-command', async () => {
    const { service, seen } = make();

    await service.process(accepted());

    expect(seen).toEqual([{ type: 'SYSTEM', id: 'pr-command' }]);
  });
});

describe('PrCommandService.process: the reply and the no-throw boundary', () => {
  it('AC-14: a reply that throws resolves and leaves the outcome settled', async () => {
    const { service, check, post, settle } = make();
    check.mockResolvedValue(null);
    post.mockRejectedValue(new Error('forge refused'));

    await expect(service.process(accepted())).resolves.toBeUndefined();
    expect(settle).toHaveBeenCalledExactlyOnceWith('cmd-1', { outcome: 'refused:not_enabled' });
  });

  it('US-006 (beyond the ACs): a repo that is gone or switched off is settled refused:not_enabled with no reply', async () => {
    const { service, post, settle, check } = make({ repo: null });

    await service.process(accepted());

    expect(settle).toHaveBeenCalledExactlyOnceWith('cmd-1', { outcome: 'refused:not_enabled' });
    expect(check).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('US-018: a command that reaches step 5 dispatches and settles the returned job id', async () => {
    const { service, settle, dispatch } = make();

    await service.process(accepted());

    expect(dispatch).toHaveBeenCalledOnce();
    expect(settle).toHaveBeenCalledExactlyOnceWith('cmd-1', { outcome: 'dispatched', jobId: 'job-1' });
  });
});
