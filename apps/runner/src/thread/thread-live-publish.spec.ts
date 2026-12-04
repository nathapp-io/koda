import { describe, expect, test } from 'bun:test';
import { ThreadLivePublish } from './thread-live-publish';

describe('ThreadLivePublish command payload (US-009)', () => {
  function publisher() {
    return new ThreadLivePublish({
      publish: async () => ({ ok: true, sha: 'a'.repeat(40), paths: [], ignored: [], specPresent: false }),
      input: () => ({}) as never,
      publishPullRequest: async () => ({ error: 'pr_failed' }),
      writer: () => null,
      turnRunning: () => false,
      stopped: () => false,
      cancelled: () => false,
      stopIdle: () => {},
      armIdle: () => {},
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
});
