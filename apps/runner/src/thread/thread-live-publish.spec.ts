import { describe, expect, test } from 'bun:test';
import { ThreadLivePublish, type ThreadPublishTarget } from './thread-live-publish';

const TARGET: ThreadPublishTarget = { worktree: '/w/wt', repoKey: 'acme/app', feature: 'divide' };

describe('ThreadLivePublish command payload (US-009)', () => {
  function publisher(over: Partial<ConstructorParameters<typeof ThreadLivePublish>[0]> = {}) {
    return new ThreadLivePublish({
      publish: async () => ({ ok: true, sha: 'a'.repeat(40), paths: [], ignored: [], specPresent: false }),
      target: () => ({ ok: true, target: TARGET }),
      input: () => ({}) as never,
      publishPullRequest: async () => ({ error: 'pr_failed' }),
      writer: () => null,
      turnRunning: () => false,
      stopped: () => false,
      cancelled: () => false,
      stopIdle: () => {},
      armIdle: () => {},
      ...over,
    });
  }

  test('AC-5 rejects openPr without prBody', () => {
    expect(publisher().command({ openPr: true })).toEqual({ result: 'rejected', detail: 'bad_payload' });
  });
  test('AC-6 rejects a non-boolean openPr', () => {
    expect(publisher().command({ openPr: 'yes', prBody: 'b' })).toEqual({ result: 'rejected', detail: 'bad_payload' });
  });
  test('AC-7 accepts an empty payload when no turn is running', () => {
    expect(publisher().command({})).toEqual({ result: 'ok' });
  });
  test('US-013 rejects a payload naming a worktree this session has not got', () => {
    const asked: Array<string | undefined> = [];
    const p = publisher({
      target: (repoId) => {
        asked.push(repoId);
        return repoId === 'r1' ? { ok: true, target: { ...TARGET, repoId } } : { ok: false, detail: 'no_worktree' };
      },
    });
    expect(p.command({ repoId: 'r-elsewhere' })).toEqual({ result: 'rejected', detail: 'no_worktree' });
    expect(p.command({ repoId: 'r1' })).toEqual({ result: 'ok' });
    expect(asked).toEqual(['r-elsewhere', 'r1']);
  });
  test('US-013 rejects a payload with an unknown key or a non-string repoId', () => {
    expect(publisher().command({ repoId: 12 })).toEqual({ result: 'rejected', detail: 'bad_payload' });
    expect(publisher().command({ repoId: 'r1', openPr: true })).toEqual({ result: 'rejected', detail: 'bad_payload' });
    expect(publisher().command({ repoId: 'r1', extra: true })).toEqual({ result: 'rejected', detail: 'bad_payload' });
  });
});
