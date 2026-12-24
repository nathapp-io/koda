import { createHash } from 'crypto';
import { RunnerThreadSpecVersionService } from './runner-thread-spec-version.service';
import { SPEC_VERSION_KEEP, type ThreadSpecVersionLatest } from './domain/thread-spec-version.domain';
import type { ThreadWorktreeRecord } from './domain/thread-worktree.domain';

/**
 * thread-spec-panel-flow US-002: the upload route's own gates and the version numbering, over collaborators that
 * answer what each case is about. The DB-backed route tests
 * (`test/integration/fleet/thread-spec-versions.integration.spec.ts`) prove the same behaviour end to end; these
 * cases pin the refusal order, the version numbering and the "writes nothing" property without a database.
 */

const sha = (content: string): string => createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex');

const WORKTREE = {
  id: 'w1', threadId: 'T', repoId: 'R', repo: 'acme/app', feature: 'f', baseRef: 'trunk',
  specPath: '.nax/features/f/spec.md', writtenPaths: [], publishedSha: null, specPublished: false, lastWrite: null,
  stale: false, prUrl: null, prNumber: null, prError: null, prRequestedById: null, prRequestedByType: null,
  prReviewJobId: null, prReviewError: null,
  latestSpecVersion: null, latestSpecSha256: null, latestSpecUiImpact: null, publishedSpecSha256: null,
  prState: null, removedAt: null, removedReason: null, unpublished: false, mocksAhead: false, mockSkipReason: null,
  specRefusal: null as ThreadWorktreeRecord['specRefusal'],
  createdAt: new Date('2026-12-01T00:00:00.000Z'), updatedAt: new Date('2026-12-01T00:00:00.000Z'),
};

interface Setup {
  threadsEnabled?: boolean;
  command?: string;
  threadId?: string | null;
  state?: string;
  runnerId?: string;
  leaseEpoch?: number;
  missingJob?: boolean;
  closing?: boolean;
  action?: string | null;
  worktrees?: Array<typeof WORKTREE>;
  latest?: ThreadSpecVersionLatest | null;
}

function setup(over: Setup = {}) {
  const job = {
    id: 'J', projectId: 'P', command: over.command ?? 'THREAD', threadId: over.threadId === undefined ? 'T' : over.threadId,
    state: over.state ?? 'RUNNING', runnerId: over.runnerId ?? 'RUN', leaseEpoch: over.leaseEpoch ?? 1,
  };
  const jobs = {
    lockById: vi.fn(async () => (over.missingJob === true ? null : job)),
    // R-M3: the route never reads the pending commands; a THREAD_CLOSE awaiting its ack is not a fence.
    findPendingCommand: vi.fn(async () => (over.closing === true ? { id: 'c1' } : null)),
    findThreadTokenScope: vi.fn(async () => (over.action === null ? null : { threadId: 'T', kind: 'PROJECT' as const, action: over.action ?? 'SESSION' })),
  };
  const threads = { listWorktrees: vi.fn(async () => over.worktrees ?? [WORKTREE]) };
  const versions = {
    lockLatest: vi.fn(async () => (over.latest === undefined ? { version: null, sha256: null } : over.latest)),
    insert: vi.fn(async (row: Record<string, unknown>) => ({ id: 'v1', createdAt: new Date('2027-01-22T00:00:00.000Z'), ...row })),
    setLatest: vi.fn(async () => undefined),
    setRefusal: vi.fn(async () => undefined),
    pruneVersions: vi.fn(async () => 0),
  };
  const fence = { holds: vi.fn((candidate: { runnerId: string; leaseEpoch: number }, runnerId: string, epoch: number) => candidate.runnerId === runnerId && candidate.leaseEpoch === epoch) };
  const txManager = { run: vi.fn(async (fn: () => Promise<unknown>) => await fn()), isInTransaction: () => true, getClient: () => undefined };
  const service = new RunnerThreadSpecVersionService(
    jobs as never, threads as never, versions as never, txManager as never, fence as never,
    { threadsEnabled: over.threadsEnabled ?? true } as never,
  );
  return { service, jobs, threads, versions, fence, txManager };
}

const ABC = { sha256: sha('abc'), content: 'abc' };
/** Branch fix B7: PostgreSQL TEXT and UTF-8 both refuse these, so the route rejects them as unusable input. */
const NUL_CONTENT = 'a\0b';
const SURROGATE_CONTENT = `a${String.fromCharCode(0xd800)}b`;
const upload = (
  h: ReturnType<typeof setup>,
  over: { leaseEpoch?: string; body?: unknown } = {},
) => h.service.upload('RUN', 'J', over.leaseEpoch === undefined ? '1' : over.leaseEpoch, over.body === undefined ? ABC : over.body);

describe('RunnerThreadSpecVersionService.upload (US-002)', () => {
  it('stores the first draft as version 1 and mirrors it on the worktree', async () => {
    const h = setup();

    await expect(upload(h)).resolves.toEqual({ ok: true, version: 1, created: true });

    expect(h.versions.insert).toHaveBeenCalledExactlyOnceWith({
      worktreeId: 'w1', version: 1, content: 'abc', sha256: sha('abc'), bytes: 3, jobId: 'J', uiImpact: null,
    });
    expect(h.versions.setLatest).toHaveBeenCalledExactlyOnceWith('w1', { version: 1, sha256: sha('abc'), uiImpact: null });
  });

  it.each(['none', 'changes'] as const)('stores the draft\'s UI impact %s on the version and the worktree mirror', async (uiImpact) => {
    const h = setup();
    const content = `# Spec\n\nUI impact: ${uiImpact}\n`;

    await upload(h, { body: { sha256: sha(content), content } });

    expect(h.versions.insert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ uiImpact }));
    expect(h.versions.setLatest).toHaveBeenCalledExactlyOnceWith('w1', { version: 1, sha256: sha(content), uiImpact });
  });

  it('R-M3: admits the final draft while a THREAD_CLOSE is pending and unapplied, on a RUNNING job with the lease', async () => {
    const h = setup({ closing: true });

    await expect(upload(h)).resolves.toEqual({ ok: true, version: 1, created: true });

    expect(h.jobs.findPendingCommand).not.toHaveBeenCalled();
    expect(h.versions.insert).toHaveBeenCalledOnce();
  });

  it('R-M3: still refuses once the job left RUNNING, close pending or not', async () => {
    const h = setup({ closing: true, state: 'UPLOADING' });

    await expect(upload(h)).rejects.toMatchObject({ status: 409, prefix: 'fleet.jobState' });
    expect(h.versions.insert).not.toHaveBeenCalled();
  });

  it('answers created false with the stored version when the digest is unchanged, writing nothing', async () => {
    const h = setup({ latest: { version: 2, sha256: sha('abc') } });

    await expect(upload(h)).resolves.toEqual({ ok: true, version: 2, created: false });

    expect(h.versions.insert).not.toHaveBeenCalled();
    expect(h.versions.setLatest).not.toHaveBeenCalled();
  });

  it('numbers the next draft after the worktree\'s stored version and counts the content\'s UTF-8 bytes', async () => {
    const h = setup({ latest: { version: 2, sha256: sha('abc') } });
    const content = 'héllo';

    await expect(upload(h, { body: { sha256: sha(content), content } })).resolves.toEqual({ ok: true, version: 3, created: true });

    expect(h.versions.insert).toHaveBeenCalledExactlyOnceWith({
      worktreeId: 'w1', version: 3, content, sha256: sha(content), bytes: 6, jobId: 'J', uiImpact: null,
    });
  });

  it('US-005: prunes the worktree to its newest 50 drafts after storing one, keeping the published spec', async () => {
    const published = 'a'.repeat(64);
    const h = setup({ worktrees: [{ ...WORKTREE, publishedSpecSha256: published }] });

    await expect(upload(h)).resolves.toEqual({ ok: true, version: 1, created: true });

    expect(SPEC_VERSION_KEEP).toBe(50);
    expect(h.versions.pruneVersions).toHaveBeenCalledExactlyOnceWith('w1', SPEC_VERSION_KEEP, published);
  });

  it('US-005: retention runs after the draft is stored and mirrored, inside the upload\'s one transaction', async () => {
    const h = setup();

    await upload(h);

    expect(h.txManager.run).toHaveBeenCalledOnce();
    expect(h.versions.pruneVersions).toHaveBeenCalledOnce();
    expect(h.versions.insert.mock.invocationCallOrder[0]).toBeLessThan(h.versions.pruneVersions.mock.invocationCallOrder[0] ?? Infinity);
    expect(h.versions.setLatest.mock.invocationCallOrder[0]).toBeLessThan(h.versions.pruneVersions.mock.invocationCallOrder[0] ?? Infinity);
  });

  it('US-005: an unchanged digest writes nothing, so it prunes nothing either', async () => {
    const h = setup({ latest: { version: 2, sha256: sha('abc') } });

    await expect(upload(h)).resolves.toEqual({ ok: true, version: 2, created: false });

    expect(h.versions.pruneVersions).not.toHaveBeenCalled();
  });

  it('addresses the named worktree of a thread that holds more than one', async () => {
    const h = setup({ worktrees: [WORKTREE, { ...WORKTREE, id: 'w2', repoId: 'R2' }] });

    await expect(upload(h, { body: { ...ABC, repoId: 'R2' } })).resolves.toEqual({ ok: true, version: 1, created: true });

    expect(h.versions.lockLatest).toHaveBeenCalledExactlyOnceWith('w2');
  });

  it('answers no_worktree when the named repository holds none of the thread\'s worktrees', async () => {
    const h = setup();

    await expect(upload(h, { body: { ...ABC, repoId: 'other' } })).resolves.toEqual({ ok: false, reason: 'no_worktree' });

    expect(h.versions.lockLatest).not.toHaveBeenCalled();
  });

  it.each([
    [[], 'none'],
    [[WORKTREE, { ...WORKTREE, id: 'w2', repoId: 'R2' }], 'two'],
  ])('answers no_worktree without repoId for a thread with %s worktrees', async (worktrees) => {
    const h = setup({ worktrees });

    await expect(upload(h)).resolves.toEqual({ ok: false, reason: 'no_worktree' });

    expect(h.versions.insert).not.toHaveBeenCalled();
  });

  it('answers no_worktree when the worktree row is gone by the time it is locked', async () => {
    const h = setup({ latest: null });

    await expect(upload(h)).resolves.toEqual({ ok: false, reason: 'no_worktree' });

    expect(h.versions.insert).not.toHaveBeenCalled();
  });

  /** worktree-cleanup US-004 AC-3: a removed row is left out of the upload lookup. */
  const REMOVED = {
    ...WORKTREE, id: 'w2', repoId: 'R2', removedAt: '2026-10-17T00:00:00.000Z', removedReason: 'pr_done' as const,
  };

  it('US-004 AC-3: an upload naming a removed worktree answers no_worktree', async () => {
    const h = setup({ worktrees: [WORKTREE, REMOVED] });

    await expect(upload(h, { body: { ...ABC, repoId: 'R2' } })).resolves.toEqual({ ok: false, reason: 'no_worktree' });

    expect(h.versions.lockLatest).not.toHaveBeenCalled();
    expect(h.versions.insert).not.toHaveBeenCalled();
  });

  it('US-004: without repoId, a thread whose only worktree is removed answers no_worktree', async () => {
    const h = setup({ worktrees: [REMOVED] });

    await expect(upload(h)).resolves.toEqual({ ok: false, reason: 'no_worktree' });

    expect(h.versions.insert).not.toHaveBeenCalled();
  });

  it('US-004: without repoId, one live row beside a removed one is addressed by the live row', async () => {
    const h = setup({ worktrees: [WORKTREE, REMOVED] });

    await expect(upload(h)).resolves.toEqual({ ok: true, version: 1, created: true });

    expect(h.versions.lockLatest).toHaveBeenCalledExactlyOnceWith('w1');
  });

  it('US-002 AC-13: answers too_large for 262145 UTF-8 bytes, recording the size on the resolved worktree and writing no draft', async () => {
    const h = setup();
    const content = 'a'.repeat(262_145);

    await expect(upload(h, { body: { sha256: 'not-a-digest', content } })).resolves.toEqual({ ok: false, reason: 'too_large' });

    // The refusal is stored on the worktree it belongs to, so the worktree is resolved after the size veto — and the
    // size veto still outranks the wrong digest in the same body.
    expect(h.threads.listWorktrees).toHaveBeenCalledOnce();
    expect(h.versions.insert).not.toHaveBeenCalled();
    expect(h.versions.setRefusal).toHaveBeenCalledExactlyOnceWith('w1', { reason: 'too_large', bytes: 262_145 });
  });

  it('US-002 AC-12: answers hash_mismatch for a digest that is not the content\'s, recording the content\'s UTF-8 length', async () => {
    const h = setup();

    await expect(upload(h, { body: { sha256: sha('abcd'), content: 'abc' } })).resolves.toEqual({ ok: false, reason: 'hash_mismatch' });

    expect(h.threads.listWorktrees).toHaveBeenCalledOnce();
    expect(h.versions.insert).not.toHaveBeenCalled();
    expect(h.versions.setRefusal).toHaveBeenCalledExactlyOnceWith('w1', { reason: 'hash_mismatch', bytes: 3 });

    const accented = setup();
    await expect(upload(accented, { body: { sha256: sha('abcd'), content: 'héllo' } }))
      .resolves.toEqual({ ok: false, reason: 'hash_mismatch' });
    expect(accented.versions.setRefusal).toHaveBeenCalledExactlyOnceWith('w1', { reason: 'hash_mismatch', bytes: 6 });
  });

  /** US-002: the body a runner sends instead of a draft when it could not read the spec file. */
  const report = (refused: unknown, repoId?: string) => ({ ...(repoId === undefined ? {} : { repoId }), refused });

  it('US-002 AC-4: records a report on the worktree its repoId names and answers ok', async () => {
    const h = setup({ worktrees: [{ ...WORKTREE, repoId: 'R1' }] });

    await expect(upload(h, { body: { repoId: 'R1', refused: { reason: 'too_large', bytes: 300_000 } } }))
      .resolves.toEqual({ ok: true });

    expect(h.versions.lockLatest).toHaveBeenCalledExactlyOnceWith('w1');
    expect(h.versions.setRefusal).toHaveBeenCalledExactlyOnceWith('w1', { reason: 'too_large', bytes: 300_000 });
  });

  it('US-002 AC-5: a report without bytes records a null byte count on the thread\'s only live worktree', async () => {
    const h = setup();

    await expect(upload(h, { body: report({ reason: 'unreadable' }) })).resolves.toEqual({ ok: true });

    expect(h.versions.setRefusal).toHaveBeenCalledExactlyOnceWith('w1', { reason: 'unreadable', bytes: null });
  });

  it('US-002 AC-6: a report naming a repository with no live worktree answers no_worktree and never writes', async () => {
    const h = setup();

    await expect(upload(h, { body: report({ reason: 'too_large', bytes: 300_000 }, 'other') }))
      .resolves.toEqual({ ok: false, reason: 'no_worktree' });

    expect(h.versions.lockLatest).not.toHaveBeenCalled();
    expect(h.versions.setRefusal).not.toHaveBeenCalled();
  });

  it('US-002 AC-7: a report whose reason is hash_mismatch is refused input, not a stored refusal', async () => {
    const h = setup();

    await expect(upload(h, { body: { refused: { reason: 'hash_mismatch' } } }))
      .rejects.toMatchObject({ status: 400, prefix: 'threads.input', args: { reason: 'refused' } });

    expect(h.versions.setRefusal).not.toHaveBeenCalled();
  });

  it.each([-1, 2_147_483_648])('US-002 AC-8: a report whose bytes is %i is refused input', async (bytes) => {
    const h = setup();

    await expect(upload(h, { body: { refused: { reason: 'too_large', bytes } } }))
      .rejects.toMatchObject({ status: 400, prefix: 'threads.input', args: { reason: 'refused' } });

    expect(h.versions.setRefusal).not.toHaveBeenCalled();
  });

  it('US-002 AC-9: a body carrying both a report and content is refused input', async () => {
    const h = setup();

    await expect(upload(h, { body: { refused: { reason: 'too_large' }, ...ABC } }))
      .rejects.toMatchObject({ status: 400, prefix: 'threads.input', args: { reason: 'refused' } });

    expect(h.versions.setRefusal).not.toHaveBeenCalled();
  });

  it('#702 A-L3: retention spares the published draft read under the worktree lock, not the earlier row read', async () => {
    const h = setup({
      latest: { version: 2, sha256: sha('old'), publishedSpecSha256: sha('published-now') },
      worktrees: [{ ...WORKTREE, publishedSpecSha256: sha('published-before') }],
    });

    await expect(upload(h)).resolves.toEqual({ ok: true, version: 3, created: true });

    expect(h.versions.pruneVersions).toHaveBeenCalledWith('w1', expect.any(Number), sha('published-now'));
  });

  it('US-002 AC-10: the upload that stores a new draft clears any stored refusal', async () => {
    const h = setup();

    await expect(upload(h)).resolves.toEqual({ ok: true, version: 1, created: true });

    expect(h.versions.setRefusal).toHaveBeenCalledExactlyOnceWith('w1', null);
  });

  it('US-002 AC-11: the upload of an unchanged draft clears any stored refusal too', async () => {
    const refused = { ...WORKTREE, specRefusal: { reason: 'too_large' as const, bytes: 300_000, at: '2026-12-19T00:00:00.000Z' } };
    const h = setup({ latest: { version: 2, sha256: sha('abc') }, worktrees: [refused] });

    await expect(upload(h)).resolves.toEqual({ ok: true, version: 2, created: false });

    expect(h.versions.setRefusal).toHaveBeenCalledExactlyOnceWith('w1', null);
  });

  it('review A-L2: the upload of an unchanged draft with no stored refusal writes nothing', async () => {
    const h = setup({ latest: { version: 2, sha256: sha('abc') }, worktrees: [{ ...WORKTREE, specRefusal: null }] });

    await expect(upload(h)).resolves.toEqual({ ok: true, version: 2, created: false });

    expect(h.versions.setRefusal).not.toHaveBeenCalled();
  });

  it('US-002 AC-14: a too_large upload naming a repository with no live worktree answers too_large and records nothing', async () => {
    const h = setup();
    const content = 'a'.repeat(262_145);

    await expect(upload(h, { body: { repoId: 'other', sha256: sha(content), content } }))
      .resolves.toEqual({ ok: false, reason: 'too_large' });

    expect(h.versions.lockLatest).not.toHaveBeenCalled();
    expect(h.versions.setRefusal).not.toHaveBeenCalled();
  });

  it.each([
    [[], 'none'],
    [[WORKTREE, { ...WORKTREE, id: 'w2', repoId: 'R2' }], 'two'],
  ])('US-002 AC-16: a report without repoId on a thread with %s worktrees answers no_worktree and writes nothing', async (worktrees) => {
    const h = setup({ worktrees });

    await expect(upload(h, { body: report({ reason: 'not_text', bytes: 12 }) }))
      .resolves.toEqual({ ok: false, reason: 'no_worktree' });

    expect(h.versions.lockLatest).not.toHaveBeenCalled();
    expect(h.versions.setRefusal).not.toHaveBeenCalled();
  });

  it('US-002 AC-17: a report whose worktree row is gone at the lock answers no_worktree and writes nothing', async () => {
    const h = setup({ latest: null });

    await expect(upload(h, { body: report({ reason: 'too_large', bytes: 300_000 }) }))
      .resolves.toEqual({ ok: false, reason: 'no_worktree' });

    expect(h.versions.lockLatest).toHaveBeenCalledExactlyOnceWith('w1');
    expect(h.versions.setRefusal).not.toHaveBeenCalled();
  });

  it('US-002 AC-3: a pending too_large whose worktree row is gone at the lock answers too_large and records nothing', async () => {
    const h = setup({ latest: null });
    const content = 'a'.repeat(262_145);

    await expect(upload(h, { body: { sha256: sha(content), content } }))
      .resolves.toEqual({ ok: false, reason: 'too_large' });

    expect(h.versions.lockLatest).toHaveBeenCalledExactlyOnceWith('w1');
    expect(h.versions.setRefusal).not.toHaveBeenCalled();
  });

  it('US-002 AC-18: a pending hash_mismatch survives a thread with two live worktrees and no repoId', async () => {
    const h = setup({ worktrees: [WORKTREE, { ...WORKTREE, id: 'w2', repoId: 'R2' }] });

    await expect(upload(h, { body: { sha256: sha('abcd'), content: 'abc' } }))
      .resolves.toEqual({ ok: false, reason: 'hash_mismatch' });

    expect(h.versions.lockLatest).not.toHaveBeenCalled();
    expect(h.versions.setRefusal).not.toHaveBeenCalled();
  });

  it('US-002 AC-18: a pending hash_mismatch survives a worktree row gone at the lock', async () => {
    const h = setup({ latest: null });

    await expect(upload(h, { body: { sha256: sha('abcd'), content: 'abc' } }))
      .resolves.toEqual({ ok: false, reason: 'hash_mismatch' });

    expect(h.versions.lockLatest).toHaveBeenCalledExactlyOnceWith('w1');
    expect(h.versions.setRefusal).not.toHaveBeenCalled();
  });

  it('US-002 AC-19: records the decoded content\'s UTF-8 length rather than the file\'s byte count', async () => {
    const h = setup();
    // 100 000 bytes of 0xff decode to 100 000 U+FFFD replacement characters, 3 UTF-8 bytes each.
    const content = Buffer.alloc(100_000, 0xff).toString('utf8');
    expect(content.length).toBe(100_000);

    await expect(upload(h, { body: { sha256: sha(content), content } }))
      .resolves.toEqual({ ok: false, reason: 'too_large' });

    expect(h.versions.setRefusal).toHaveBeenCalledExactlyOnceWith('w1', { reason: 'too_large', bytes: 300_000 });
    expect(h.versions.insert).not.toHaveBeenCalled();
  });

  it('rejects an uppercase digest as hash_mismatch: the route compares the lowercase hex digest only', async () => {
    const h = setup();

    await expect(upload(h, { body: { sha256: sha('abc').toUpperCase(), content: 'abc' } }))
      .resolves.toEqual({ ok: false, reason: 'hash_mismatch' });
  });

  it.each([
    ['threads disabled', { threadsEnabled: false }, {}, 'threads.disabled', 409],
    ['a stale lease', { leaseEpoch: 2 }, {}, 'fleet.fence', 409],
    ['a job that is not a THREAD job', { command: 'PLAN' }, {}, 'fleet.notThreadJob', 409],
    ['a THREAD job with no thread', { threadId: null }, {}, 'fleet.notThreadJob', 409],
    ['a THREAD job that is ASSIGNED', { state: 'ASSIGNED' }, {}, 'fleet.jobState', 409],
    ['a PUBLISH turn', { action: 'PUBLISH' }, {}, 'threads.sessionTurn', 409],
    ['a DISCARD turn', { action: 'DISCARD' }, {}, 'threads.sessionTurn', 409],
    ['no turn at all', { action: null }, {}, 'threads.sessionTurn', 409],
    ['no leaseEpoch', {}, { leaseEpoch: '' }, 'threads.input', 400],
    ['a non-numeric leaseEpoch', {}, { leaseEpoch: 'x' }, 'threads.input', 400],
    ['a non-object body', {}, { body: 'abc' }, 'threads.input', 400],
    ['an array body', {}, { body: [] }, 'threads.input', 400],
    ['a body without sha256', {}, { body: { content: 'abc' } }, 'threads.input', 400],
    ['a non-string sha256', {}, { body: { sha256: 1, content: 'abc' } }, 'threads.input', 400],
    ['a body without content', {}, { body: { sha256: sha('abc') } }, 'threads.input', 400],
    ['a correct digest over content holding a NUL', {}, {
      body: { sha256: sha(NUL_CONTENT), content: NUL_CONTENT },
    }, 'threads.input', 400],
    ['a correct digest over content holding an unpaired surrogate', {}, {
      body: { sha256: sha(SURROGATE_CONTENT), content: SURROGATE_CONTENT },
    }, 'threads.input', 400],
    ['an empty repoId', {}, { body: { ...ABC, repoId: '' } }, 'threads.input', 400],
    ['a report whose refused is a string', {}, { body: { refused: 'too_large' } }, 'threads.input', 400],
    ['a report whose refused is an array', {}, { body: { refused: [] } }, 'threads.input', 400],
    ['a report without a reason', {}, { body: { refused: { bytes: 1 } } }, 'threads.input', 400],
    ['a report whose reason is unknown', {}, { body: { refused: { reason: 'gone' } } }, 'threads.input', 400],
    ['a report whose reason is the API-only hash_mismatch', {}, {
      body: { refused: { reason: 'hash_mismatch', bytes: 3 } },
    }, 'threads.input', 400],
    ['a report whose bytes is not an integer', {}, {
      body: { refused: { reason: 'too_large', bytes: 1.5 } },
    }, 'threads.input', 400],
    ['a report whose bytes is null', {}, {
      body: { refused: { reason: 'too_large', bytes: null } },
    }, 'threads.input', 400],
    ['a report whose bytes is above the Int column', {}, {
      body: { refused: { reason: 'too_large', bytes: 2_147_483_648 } },
    }, 'threads.input', 400],
    ['a report carrying content beside it', {}, {
      body: { refused: { reason: 'not_text' }, content: 'abc' },
    }, 'threads.input', 400],
    ['a report carrying a digest beside it', {}, {
      body: { refused: { reason: 'not_text' }, sha256: sha('abc') },
    }, 'threads.input', 400],
    ['a report with an empty repoId', {}, {
      body: { refused: { reason: 'not_text' }, repoId: '' },
    }, 'threads.input', 400],
    ['a job id that does not exist', { missingJob: true }, {}, 'fleet.jobs', 404],
  ] as Array<[string, Setup, { leaseEpoch?: string; body?: unknown }, string, number]>)(
    'answers %s as %i %s and writes nothing',
    async (_name, over, call, prefix, status) => {
      const h = setup(over);

      await expect(upload(h, call)).rejects.toMatchObject({ status, prefix });

      expect(h.versions.insert).not.toHaveBeenCalled();
      expect(h.versions.setLatest).not.toHaveBeenCalled();
      expect(h.versions.setRefusal).not.toHaveBeenCalled();
    },
  );
});
