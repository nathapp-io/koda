import { describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ThreadAssign } from '@nathapp/fleet-protocol';
import { CANCELLED_REASON } from '../../src/credentials/broker';
import type { JobVariablesAnswer } from '../../src/credentials/job-variable-cache';
import { Journal } from '../../src/journal/journal';
import type { JobRow } from '../../src/journal/types';
import { threadVariablesFor } from '../../src/thread/thread-variables';
import { assignFor } from '../helpers/assign';

const native = { kind: 'native', model: 'm/x' } as const;
const none = { ok: true, variables: {} } as const;
const base: ThreadAssign = {
  threadId: 'thread-1', action: 'SESSION', feature: 'brainstorm-x', resume: false,
  instructions: 'be helpful', backend: native, skills: [], initialMessage: null,
};
const row = Journal.open(':memory:')
  .insertJob({ assign: assignFor('THREAD', { jobId: 'j1', thread: base }), leaseEpoch: 1, repoKey: 'acme/app', jobDir: join(tmpdir(), 'tv-job') }).row;
const granted: JobVariablesAnswer = { ok: true, variables: { API_URL: 'x' } };

const ask = async (thread: Partial<ThreadAssign>, answer: JobVariablesAnswer) => {
  let asked = 0;
  const result = await threadVariablesFor(row, { ...base, ...thread }, { jobVariables: async () => { asked += 1; return answer; } }, () => false);
  return { result, asked };
};

describe('threadVariablesFor', () => {
  test.each([
    { mode: 'read' },
    { mode: undefined },
    { kind: 'WORKSPACE', mode: 'ask' },
    { mode: 'full', backend: { kind: 'acp', agent: 'claude' } },
    { mode: 'full', action: 'PUBLISH' },
  ] as Partial<ThreadAssign>[])('%o asks for nothing', async (thread) => {
    expect(await ask(thread, granted)).toEqual({ result: none, asked: 0 });
  });

  test.each(['REPO', 'PROJECT', undefined] as const)('an ask thread of kind %s gets what was granted', async (kind) => {
    expect(await ask({ mode: 'ask', kind }, granted)).toEqual({ result: granted, asked: 1 });
  });

  test('the request carries the job row and the cancel check, on the provider itself', async () => {
    const isCancelled = () => false;
    const seen: unknown[] = [];
    const provider = {
      async jobVariables(job: JobRow, cancelled?: () => boolean): Promise<JobVariablesAnswer> {
        seen.push(this, job, cancelled);
        return granted;
      },
    };
    await threadVariablesFor(row, { ...base, mode: 'full' }, provider, isCancelled);
    expect(seen).toEqual([provider, row, isCancelled]);
  });

  test('an API that refuses threads means no variables', async () => {
    const answer: JobVariablesAnswer = { ok: false, reason: 'job variables: not eligible', code: 'not_eligible' };
    expect((await ask({ mode: 'ask' }, answer)).result).toEqual(none);
  });

  test('a store that is down is passed on', async () => {
    const reason = 'job variables: secret store unavailable';
    expect((await ask({ mode: 'full' }, { ok: false, reason, code: 'store_unavailable' })).result).toEqual({ ok: false, cancelled: false, reason });
  });

  test('the reason text alone does not make a refusal mean no variables', async () => {
    const reason = 'job variables: not eligible';
    expect((await ask({ mode: 'ask' }, { ok: false, reason })).result).toEqual({ ok: false, cancelled: false, reason });
  });

  test('a wait that was cancelled says so', async () => {
    expect((await ask({ mode: 'ask' }, { ok: false, reason: CANCELLED_REASON })).result)
      .toEqual({ ok: false, cancelled: true, reason: CANCELLED_REASON });
  });

  test('a runner that delivers no variables opens without them', async () => {
    expect(await threadVariablesFor(row, { ...base, mode: 'ask' }, {}, () => false)).toEqual(none);
  });
});
