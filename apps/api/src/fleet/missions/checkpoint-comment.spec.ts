import { GitHubAppClient } from '../git-broker/github-app-client';
import { checkpointComment, checkpointMarker, codeSpan } from './checkpoint-comment';
import type { CheckpointRecord, MissionRecord } from './domain/mission.domain';

describe('checkpoint comment text', () => {
  const mission = { name: 'search' } as Pick<MissionRecord, 'name'>;
  const checkpoint = (patch: Partial<CheckpointRecord> = {}): CheckpointRecord => ({
    id: 'ck1', missionId: 'm1', number: 2, phaseNumber: 5, headSha: '3f2a9c1b7d4e', baseSha: null,
    prNumber: 7, prUrl: null, changes: [], violations: [], reviewAttempt: 1, reviewJobId: null, reviewed: true,
    findings: [], ciState: 'red', preparedAt: null, ciReadAt: null, waitSince: null, outcome: 'findings',
    detail: null, createdAt: new Date(0), finishedAt: null, mergeOutcome: null, mergeSha: null, ...patch,
  });

  it('AC-1: keeps foreign text inert inside a single code span', () => expect(codeSpan('a @bob closes #1 <img src=x>')).toBe('`a @bob closes #1 <img src=x>`'));
  it('AC-2: chooses a delimiter longer than an embedded backtick run', () => expect(codeSpan('x ``` y')).toBe('````x ``` y````'));
  it('AC-3: pads a span whose text starts with a backtick', () => expect(codeSpan('`x')).toBe('`` `x ``'));
  it('AC-4: normalizes and bounds long multiline text', () => {
    const result = codeSpan(`${'a'.repeat(200)}\n${'b'.repeat(200)}`);
    expect(result).toHaveLength(302);
    expect(result).not.toContain('\n');
  });
  it('AC-5: renders empty text explicitly', () => expect(codeSpan('')).toBe('`(no text)`'));
  it('AC-6: identifies the checkpoint and its review state', () => {
    const comment = checkpointComment(mission, checkpoint());
    expect(comment.startsWith(checkpointMarker('ck1'))).toBe(true);
    expect(comment).toContain('checkpoint 2: findings');
    expect(comment).toContain('up to phase 5');
    expect(comment).toContain('3f2a9c1b7d4e');
    expect(comment).toContain('CI: red');
  });
  it('AC-7: sorts findings by severity while preserving same-severity order and source', () => {
    const comment = checkpointComment(mission, checkpoint({ findings: [
      { severity: 'minor', source: 'ci', text: 'last' }, { severity: 'blocker', source: 'protected', text: 'first' },
      { severity: 'major', source: 'review', text: 'middle one' }, { severity: 'major', source: 'ruling', text: 'middle two' },
    ] }));
    expect(comment.indexOf('**blocker**')).toBeLessThan(comment.indexOf('**major**'));
    expect(comment.indexOf('middle one')).toBeLessThan(comment.indexOf('middle two'));
    expect(comment.indexOf('**major**')).toBeLessThan(comment.indexOf('**minor**'));
    for (const source of ['protected', 'review', 'ruling', 'ci']) expect(comment).toContain(`(${source})`);
  });
  it('AC-8: states when there are no findings', () => expect(checkpointComment(mission, checkpoint())).toContain('No findings.'));
  it('AC-9: renders merged and blocked outcomes', () => {
    expect(checkpointComment(mission, checkpoint({ mergeOutcome: 'merged', mergeSha: 'abc' }))).toContain('Merged as `abc`');
    expect(checkpointComment(mission, checkpoint({ mergeOutcome: 'merged', mergeSha: null }))).toContain('\n- Merged\n');
    expect(checkpointComment(mission, checkpoint({ mergeOutcome: 'blocked', detail: 'no CI' }))).toContain('Not merged: `no CI`');
  });
  it('AC-10: omits unresolved merge and CI state', () => {
    const text = checkpointComment(mission, checkpoint({ mergeOutcome: null, ciState: null }));
    expect(text).not.toContain('Merged');
    expect(text).not.toContain('Not merged');
    expect(text).not.toContain('- CI:');
  });
  it('AC-11: stays within the maximum and reports omitted findings', () => {
    const text = checkpointComment(mission, checkpoint({ findings: Array.from({ length: 400 }, () => ({ severity: 'minor' as const, source: 'review' as const, text: 'x'.repeat(300) })) }));
    expect(text.length).toBeLessThanOrEqual(60_000);
    const rendered = text.match(/^- \*\*minor\*\*/gm)?.length ?? 0;
    expect(text).toMatch(new RegExp(`\\n${400 - rendered} more findings are on the mission's page in koda\\.$`));
  });
});

describe('GitHubAppClient checkpoint comments', () => {
  let request: ReturnType<typeof vi.fn>;
  let client: GitHubAppClient;
  beforeEach(() => {
    request = vi.fn();
    client = new GitHubAppClient({} as never, { githubApiUrl: 'https://api.github.test' } as never, { request } as never, {} as never);
  });
  it('AC-12: reads bodies across full pages and sends an ISO since cursor', async () => {
    request.mockResolvedValueOnce({ status: 200, body: Array.from({ length: 100 }, (_, i) => ({ body: `first-${i}` })) })
      .mockResolvedValueOnce({ status: 200, body: [{ body: 'second' }] });
    const since = new Date('2026-01-02T03:04:05.000Z');
    const result = await client.issueCommentsSince('token', 'o', 'r', 7, since);
    expect(result).toHaveLength(101);
    expect(result.at(-1)).toBe('second');
    expect(request.mock.calls.map((call) => call[1])).toEqual([
      'https://api.github.test/repos/o/r/issues/7/comments?per_page=100&page=1&since=2026-01-02T03%3A04%3A05.000Z',
      'https://api.github.test/repos/o/r/issues/7/comments?per_page=100&page=2&since=2026-01-02T03%3A04%3A05.000Z',
    ]);
  });
  it('AC-13: caps full pagination with a warning and rejects non-200', async () => {
    const warn = vi.spyOn((client as never as { logger: { warn: (message: string) => void } }).logger, 'warn');
    request.mockResolvedValue({ status: 200, body: Array.from({ length: 100 }, () => ({ body: 'x' })) });
    await expect(client.issueCommentsSince('t', 'o', 'r', 7, new Date(0))).resolves.toHaveLength(1000);
    expect(request).toHaveBeenCalledTimes(10);
    expect(warn).toHaveBeenCalled();
    request.mockResolvedValueOnce({ status: 403, body: {} });
    await expect(client.issueCommentsSince('t', 'o', 'r', 7, new Date(0))).rejects.toMatchObject({ reason: 'provider_error' });
  });
  it('AC-14: posts the body and requires a created response', async () => {
    request.mockResolvedValueOnce({ status: 201, body: {} });
    await expect(client.createIssueComment('token', 'o', 'r', 7, 'body')).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledWith('POST', 'https://api.github.test/repos/o/r/issues/7/comments', expect.any(Object), { body: 'body' });
    request.mockResolvedValueOnce({ status: 403, body: {} });
    await expect(client.createIssueComment('token', 'o', 'r', 7, 'body')).rejects.toMatchObject({ reason: 'provider_error' });
  });
});
