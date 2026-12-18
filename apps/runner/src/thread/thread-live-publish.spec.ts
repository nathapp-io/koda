import { describe, expect, test } from 'bun:test';
import { MAX_QUEUED_PUBLISHES, ThreadLivePublish, type ThreadPublishTarget } from './thread-live-publish';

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

describe('ThreadLivePublish queue (#687)', () => {
  const OK = { ok: true as const, sha: 'a'.repeat(40), paths: [] as string[], ignored: [] as string[], specPresent: false };
  const flush = () => Bun.sleep(0);

  function queued(over: Partial<ConstructorParameters<typeof ThreadLivePublish>[0]> = {}) {
    const log: string[] = [];
    const gates: Array<() => void> = [];
    const open = (index: number) => gates[index]?.();
    let armed = 0;
    let stopIdleCalls = 0;
    const p = new ThreadLivePublish({
      publish: async (input) => {
        const name = (input as unknown as { name: string }).name;
        log.push(`start:${name}`);
        await new Promise<void>((resolve) => gates.push(resolve));
        log.push(`end:${name}`);
        return OK;
      },
      target: (repoId) => ({ ok: true, target: { ...TARGET, repoId, worktree: `/w/${repoId}` } }),
      input: (request) => ({ name: request.target.repoId }) as never,
      publishPullRequest: async () => ({ error: 'pr_failed' }),
      writer: () => null,
      turnRunning: () => false,
      stopped: () => false,
      cancelled: () => false,
      stopIdle: () => { stopIdleCalls += 1; },
      armIdle: () => { armed += 1; },
      ...over,
    });
    return { p, log, open, armedCount: () => armed, stopIdleCount: () => stopIdleCalls };
  }

  test('two commands are both accepted and publish one at a time in order', async () => {
    const { p, log, open } = queued();
    expect(p.command({ repoId: 'a' })).toEqual({ result: 'ok' });
    expect(p.command({ repoId: 'b' })).toEqual({ result: 'ok' });
    await flush();
    expect(log).toEqual(['start:a']);
    open(0);
    await flush(); await flush();
    expect(log).toEqual(['start:a', 'end:a', 'start:b']);
    open(1);
    await p.wait();
    expect(log).toEqual(['start:a', 'end:a', 'start:b', 'end:b']);
  });

  test('publishing holds and wait resolves only after the whole queue drained', async () => {
    const { p, open } = queued();
    p.command({ repoId: 'a' }); p.command({ repoId: 'b' });
    let waited = false;
    const waiting = p.wait().then(() => { waited = true; });
    await flush();
    open(0);
    await flush(); await flush();
    expect(p.publishing).toBe(true);
    expect(waited).toBe(false);
    open(1);
    await waiting;
    expect(waited).toBe(true);
    expect(p.publishing).toBe(false);
  });

  test('idle is stopped per accepted command and armed once, after the last publication', async () => {
    const { p, open, armedCount, stopIdleCount } = queued();
    p.command({ repoId: 'a' }); p.command({ repoId: 'b' });
    expect(stopIdleCount()).toBe(2);
    await flush();
    open(0);
    await flush(); await flush();
    expect(armedCount()).toBe(0);
    open(1);
    await p.wait();
    expect(armedCount()).toBe(1);
  });

  test('R-M1 a cancel between the commands skips the queued publication', async () => {
    let cancelled = false;
    const { p, log, open, armedCount } = queued({ cancelled: () => cancelled });
    p.command({ repoId: 'a' }); p.command({ repoId: 'b' });
    await flush();
    cancelled = true;
    open(0);
    await p.wait();
    expect(log).toEqual(['start:a', 'end:a']);
    expect(p.publishing).toBe(false);
    expect(armedCount()).toBe(1);
  });

  test('a stop between the commands leaves the second publication doing nothing', async () => {
    let stopped = false;
    const { p, log, open, armedCount } = queued({ stopped: () => stopped });
    p.command({ repoId: 'a' }); p.command({ repoId: 'b' });
    await flush();
    stopped = true;
    open(0);
    await p.wait();
    expect(log).toEqual(['start:a', 'end:a']);
    expect(p.publishing).toBe(false);
    expect(armedCount()).toBe(0);
  });

  test('a command past the bound is refused publishing and the queue accepts again once it drains', async () => {
    const { p, open } = queued();
    for (let i = 0; i < MAX_QUEUED_PUBLISHES; i += 1) expect(p.command({ repoId: `r${i}` })).toEqual({ result: 'ok' });
    expect(p.command({ repoId: 'extra' })).toEqual({ result: 'rejected', detail: 'publishing' });
    for (let i = 0; i < MAX_QUEUED_PUBLISHES; i += 1) { await flush(); await flush(); open(i); }
    await p.wait();
    expect(p.command({ repoId: 'again' })).toEqual({ result: 'ok' });
  });

  test('refusals keep their order while a publication is pending', async () => {
    let running = false;
    const { p } = queued({
      turnRunning: () => running,
      target: (repoId) => (repoId === 'none' ? { ok: false, detail: 'no_worktree' } : { ok: true, target: TARGET }),
    });
    p.command({ repoId: 'a' });
    expect(p.command({ repoId: 12 })).toEqual({ result: 'rejected', detail: 'bad_payload' });
    expect(p.command({ repoId: 'none' })).toEqual({ result: 'rejected', detail: 'no_worktree' });
    running = true;
    expect(p.command({ repoId: 'a' })).toEqual({ result: 'rejected', detail: 'turn_running' });
  });
});
