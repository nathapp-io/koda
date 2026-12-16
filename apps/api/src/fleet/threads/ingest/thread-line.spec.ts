import { parseThreadLine } from './thread-line';

describe('parseThreadLine (US-002)', () => {
  it("US-002 AC11: parses a valid input_consumed line", () => {
    expect(parseThreadLine(Buffer.from('{"type":"input_consumed","messageId":"m1"}'))).toEqual({
      type: 'input_consumed',
      messageId: 'm1',
    });
  });

  it('US-002 AC12: rejects an input_consumed line with a non-string messageId', () => {
    expect(parseThreadLine('{"type":"input_consumed","messageId":7}')).toEqual({ bad: true });
  });
});

/**
 * branch fix B3: the line a turn writes when the person stopped it while the runner was still preparing it. It is the
 * only thing that says such a turn is over — it sends nothing, writes no `turn_end` and no refusal — so the API reads
 * the end of the turn from it and starts the follow-up queued behind it.
 */
describe('parseThreadLine turn_stopped (branch fix B3)', () => {
  it('parses a valid turn_stopped line', () => {
    expect(parseThreadLine('{"type":"turn_stopped","messageId":"m1","at":"2026-12-08T09:00:00.000Z"}')).toEqual({
      type: 'turn_stopped',
      messageId: 'm1',
      at: '2026-12-08T09:00:00.000Z',
    });
  });

  it('keeps the line without its time when the time is not an instant', () => {
    expect(parseThreadLine('{"type":"turn_stopped","messageId":"m1","at":"whenever"}')).toEqual({
      type: 'turn_stopped',
      messageId: 'm1',
    });
  });

  it.each(['{"type":"turn_stopped"}', '{"type":"turn_stopped","messageId":""}', '{"type":"turn_stopped","messageId":7}'])(
    'rejects %s: a line that names no message cannot end one',
    (raw) => {
      expect(parseThreadLine(raw)).toEqual({ bad: true });
    },
  );
});

describe('parseThreadLine round persistence bounds', () => {
  it.each(['text_delta', 'stream_reset', 'usage'])('bounds %s rounds to PostgreSQL Int', type => {
    const fields = { type, turnId: 't1', text: 'x', inputTokens: 0, outputTokens: 0, costUsd: 0 };
    for (const round of [0, 2_147_483_647]) {
      expect(parseThreadLine(JSON.stringify({ ...fields, round }))).toMatchObject({ type, round });
    }
    for (const round of [-1, 1.5, 2_147_483_648, Number.MAX_SAFE_INTEGER]) {
      expect(parseThreadLine(JSON.stringify({ ...fields, round }))).toEqual({ bad: true });
    }
  });
});

describe('parseThreadLine (US-003)', () => {
  it('US-003 AC1: parses a turn_start line with its turnId', () => {
    expect(parseThreadLine('{"type":"turn_start","turnId":"t1"}')).toEqual({ type: 'turn_start', turnId: 't1' });
  });

  it('US-003 AC1: rejects a turn_start line with an empty turnId', () => {
    expect(parseThreadLine('{"type":"turn_start","turnId":""}')).toEqual({ bad: true });
  });

  it('US-003 AC1: rejects a turn_start line whose turnId is longer than 128 characters', () => {
    expect(parseThreadLine(`{"type":"turn_start","turnId":"${'t'.repeat(129)}"}`)).toEqual({ bad: true });
  });

  it('US-003 AC2: parses a text_delta line with its round and text', () => {
    expect(parseThreadLine('{"type":"text_delta","turnId":"t1","round":1,"text":"Hel"}')).toEqual({
      type: 'text_delta', turnId: 't1', round: 1, text: 'Hel',
    });
  });

  it('US-003 AC2: rejects a text_delta line whose round is negative', () => {
    expect(parseThreadLine('{"type":"text_delta","turnId":"t1","round":-1,"text":"x"}')).toEqual({ bad: true });
  });

  it('US-003 AC12: replaces an escaped NUL in text_delta text with U+FFFD', () => {
    expect(parseThreadLine('{"type":"text_delta","turnId":"t1","round":1,"text":"a\\u0000b"}')).toEqual({
      type: 'text_delta', turnId: 't1', round: 1, text: 'a\uFFFDb',
    });
  });

  it('US-003 AC2: rejects a text_delta line whose text is not a string', () => {
    expect(parseThreadLine('{"type":"text_delta","turnId":"t1","round":1,"text":3}')).toEqual({ bad: true });
  });

  it('US-003 AC3: parses a stream_reset line with its round', () => {
    expect(parseThreadLine('{"type":"stream_reset","turnId":"t1","round":1}')).toEqual({
      type: 'stream_reset', turnId: 't1', round: 1,
    });
  });

  it('US-003 AC5: parses a completed turn_end line with output, usage and cost', () => {
    expect(parseThreadLine(JSON.stringify({
      type: 'turn_end', turnId: 't1', status: 'completed', output: 'Final',
      usage: { inputTokens: 1, outputTokens: 2 }, costUsd: 0.5,
    }))).toEqual({
      type: 'turn_end', turnId: 't1', status: 'completed', output: 'Final',
      usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0.5,
    });
  });

  it('US-003 AC7: parses an errored turn_end line with its error object', () => {
    expect(parseThreadLine(JSON.stringify({
      type: 'turn_end', turnId: 't1', status: 'errored', output: '',
      usage: { inputTokens: 0, outputTokens: 0 }, costUsd: 0, error: { code: 'E', message: 'boom' },
    }))).toMatchObject({ type: 'turn_end', status: 'errored', error: { code: 'E', message: 'boom' } });
  });

  it('US-003 AC5: rejects a turn_end line whose status is not an end status', () => {
    expect(parseThreadLine(JSON.stringify({
      type: 'turn_end', turnId: 't1', status: 'running', output: '', usage: { inputTokens: 0, outputTokens: 0 }, costUsd: 0,
    }))).toEqual({ bad: true });
  });

  it('US-003 AC5: rejects a turn_end line with a negative input token count', () => {
    expect(parseThreadLine(JSON.stringify({
      type: 'turn_end', turnId: 't1', status: 'completed', output: '', usage: { inputTokens: -1, outputTokens: 0 }, costUsd: 0,
    }))).toEqual({ bad: true });
  });

  it('US-003 AC5: rejects a turn_end line whose costUsd is negative', () => {
    expect(parseThreadLine(JSON.stringify({
      type: 'turn_end', turnId: 't1', status: 'completed', output: '', usage: { inputTokens: 0, outputTokens: 0 }, costUsd: -1,
    }))).toEqual({ bad: true });
  });

  it('US-003 field rule: rejects a turn_end line with a missing usage object', () => {
    expect(parseThreadLine(JSON.stringify({
      type: 'turn_end', turnId: 't1', status: 'completed', output: '', costUsd: 0,
    }))).toEqual({ bad: true });
  });
});

describe('parseThreadLine (US-005 usage)', () => {
  it('US-005: parses a usage line and defaults absent cache counts to zero', () => {
    expect(parseThreadLine(JSON.stringify({
      type: 'usage', turnId: 't1', round: 1, inputTokens: 100, outputTokens: 20, costUsd: 0.0123,
    }))).toEqual({
      type: 'usage', turnId: 't1', round: 1, inputTokens: 100, outputTokens: 20,
      cacheRead: 0, cacheWrite: 0, costUsd: 0.0123,
    });
  });

  it.each([
    ['negative input token count', { inputTokens: -1, outputTokens: 0, round: 1, costUsd: 0 }],
    ['negative output token count', { inputTokens: 0, outputTokens: -1, round: 1, costUsd: 0 }],
    ['negative cacheRead token count', { inputTokens: 0, outputTokens: 0, cacheRead: -1, round: 1, costUsd: 0 }],
    ['negative cacheWrite token count', { inputTokens: 0, outputTokens: 0, cacheWrite: -1, round: 1, costUsd: 0 }],
    ['non-integer round', { inputTokens: 0, outputTokens: 0, round: 1.5, costUsd: 0 }],
  ])('US-005: rejects a usage line with %s', (_description, fields) => {
    expect(parseThreadLine(JSON.stringify({ type: 'usage', turnId: 't1', ...fields }))).toEqual({ bad: true });
  });

  it.each(['NaN', 'Infinity', '-Infinity', '1e999'])(
    'US-005: rejects a usage line whose costUsd is non-finite (%s)', (costUsd) => {
      const raw = `{"type":"usage","turnId":"t1","round":1,"inputTokens":0,"outputTokens":0,"costUsd":${costUsd}}`;
      expect(parseThreadLine(raw)).toEqual({ bad: true });
    },
  );

  it.each(['invalid', '', 'COMPUTED'])(
    'US-005: rejects a usage line with unsupported costSource %j', (costSource) => {
      expect(parseThreadLine(JSON.stringify({
        type: 'usage', turnId: 't1', round: 1, inputTokens: 0, outputTokens: 0, costUsd: 0, costSource,
      }))).toEqual({ bad: true });
    },
  );

  it('US-005: rejects a usage line whose turnId exceeds the maximum length', () => {
    expect(parseThreadLine(JSON.stringify({
      type: 'usage', turnId: 't'.repeat(129), round: 1, inputTokens: 0, outputTokens: 0, costUsd: 0,
    }))).toEqual({ bad: true });
  });
});

describe('parseThreadLine (US-004)', () => {
  it('US-004 AC1: parses a tool_call line with its callId, name and any JSON input', () => {
    expect(parseThreadLine('{"type":"tool_call","turnId":"t1","callId":"c1","name":"search_repo","input":{"pattern":"foo"}}')).toEqual({
      type: 'tool_call', turnId: 't1', callId: 'c1', name: 'search_repo', input: { pattern: 'foo' },
    });
  });

  it('US-004 AC1: rejects a tool_call line with an empty callId', () => {
    expect(parseThreadLine('{"type":"tool_call","turnId":"t1","callId":"","name":"x","input":{}}')).toEqual({ bad: true });
  });

  it('US-004 AC2: parses a tool_result line with isError and preview', () => {
    expect(parseThreadLine('{"type":"tool_result","turnId":"t1","callId":"c1","isError":true,"preview":"refused"}')).toEqual({
      type: 'tool_result', turnId: 't1', callId: 'c1', isError: true, preview: 'refused',
    });
  });

  it('US-004 AC2: rejects a tool_result line whose isError is not a boolean', () => {
    expect(parseThreadLine('{"type":"tool_result","turnId":"t1","callId":"c1","isError":"yes","preview":""}')).toEqual({ bad: true });
  });

  it('US-004 AC6: parses approval_requested with its requestId and optional callId', () => {
    // thread-agents-modes US-007: a line without tool, summary and expiresAt keeps today's minimal shape.
    expect(parseThreadLine('{"type":"approval_requested","requestId":"a1","callId":"c1"}')).toEqual({
      type: 'approval_requested', requestId: 'a1', callId: 'c1',
    });
  });

  it('US-004 AC6: parses approval_resolved with its requestId and decidedBy', () => {
    expect(parseThreadLine('{"type":"approval_resolved","requestId":"a1","decision":"deny","decidedBy":"profile"}')).toEqual({
      type: 'approval_resolved', requestId: 'a1', decidedBy: 'profile', decision: 'deny',
    });
  });

  it('US-004 AC7: parses an answerable question with its requestId, text and expiresAt', () => {
    expect(parseThreadLine('{"type":"question","turnId":"t1","requestId":"q1","text":"Which repo?","expiresAt":"2026-10-14T01:00:00.000Z"}')).toEqual({
      type: 'question', turnId: 't1', requestId: 'q1', text: 'Which repo?', expiresAt: '2026-10-14T01:00:00.000Z', answerable: true,
    });
  });

  it('US-004 AC8: parses an informational question with answerable false', () => {
    expect(parseThreadLine('{"type":"question","turnId":"t1","requestId":"q1","text":"Which repo?","expiresAt":"2026-10-14T01:00:00.000Z","answerable":false}')).toMatchObject({
      type: 'question', answerable: false,
    });
  });

  it('US-004 AC12: parses session_started with resumed and at', () => {
    expect(parseThreadLine('{"type":"session_started","at":"2026-10-14T00:00:00.000Z","resumed":false,"backend":{"kind":"native"},"skillShas":[]}')).toEqual({
      type: 'session_started', at: '2026-10-14T00:00:00.000Z', resumed: false,
    });
  });

  it('US-004 AC15: parses session_closed with its reason', () => {
    expect(parseThreadLine('{"type":"session_closed","at":"2026-10-14T00:00:00.000Z","reason":"idle"}')).toEqual({
      type: 'session_closed', at: '2026-10-14T00:00:00.000Z', reason: 'idle',
    });
  });

  it('US-004 AC14: parses session_failed with its reason', () => {
    expect(parseThreadLine('{"type":"session_failed","at":"2026-10-14T00:00:00.000Z","reason":"model_unknown"}')).toEqual({
      type: 'session_failed', at: '2026-10-14T00:00:00.000Z', reason: 'model_unknown',
    });
  });

  it('US-004 field rule: drops a session_closed at that is not a date and keeps the line', () => {
    expect(parseThreadLine('{"type":"session_closed","at":"garbage","reason":"idle"}')).toEqual({
      type: 'session_closed', reason: 'idle',
    });
  });

  it('US-004 field rule: rejects a session_failed line with an empty reason', () => {
    expect(parseThreadLine('{"type":"session_failed","reason":""}')).toEqual({ bad: true });
  });
});

const EXPIRES_AT = '2026-11-24T01:00:00.000Z';

/** A complete `approval_requested` line: every field the nax-agent event carries (thread-agents-modes US-007). */
const completeApproval = (over: Record<string, unknown> = {}): string => JSON.stringify({
  type: 'approval_requested', requestId: 'a1', tool: 'bash', summary: 'Run the test suite',
  command: 'bun run test', reason: 'reads the worktree', expiresAt: EXPIRES_AT, unsandboxed: true, ...over,
});

describe('parseThreadLine approval_requested fields (US-007)', () => {
  it('US-007 AC-1: keeps tool, summary, command, reason, expiresAt and unsandboxed: true from a valid line', () => {
    expect(parseThreadLine(completeApproval())).toEqual({
      type: 'approval_requested', requestId: 'a1', tool: 'bash', summary: 'Run the test suite',
      command: 'bun run test', reason: 'reads the worktree', expiresAt: EXPIRES_AT, unsandboxed: true, answerable: true,
    });
  });

  it('US-007 AC-2: reads answerable false when the line says so', () => {
    expect(parseThreadLine(completeApproval({ answerable: false }))).toMatchObject({
      type: 'approval_requested', requestId: 'a1', tool: 'bash', answerable: false,
    });
  });

  it('US-007 AC-3: reads answerable true when the line omits it', () => {
    const parsed = parseThreadLine(completeApproval({ command: undefined, unsandboxed: undefined }));
    expect(parsed).toMatchObject({
      type: 'approval_requested', requestId: 'a1', tool: 'bash', summary: 'Run the test suite', expiresAt: EXPIRES_AT, answerable: true,
    });
  });

  it('US-007 AC-3: a minimal line carries no answerable field, so it cannot read as answerable', () => {
    expect(parseThreadLine('{"type":"approval_requested","requestId":"a1"}')).toEqual({ type: 'approval_requested', requestId: 'a1' });
  });

  it.each([['tool'], ['summary'], ['expiresAt']])('US-007 field rule: drops a line with no %s back to the minimal shape', (missing) => {
    expect(parseThreadLine(completeApproval({ [missing]: undefined }))).toEqual({ type: 'approval_requested', requestId: 'a1' });
  });

  it('US-007 field rule: drops a malformed optional command and reason but keeps the complete line', () => {
    expect(parseThreadLine(completeApproval({ command: 7, reason: '' }))).toEqual({
      type: 'approval_requested', requestId: 'a1', tool: 'bash', summary: 'Run the test suite', expiresAt: EXPIRES_AT,
      unsandboxed: true, answerable: true,
    });
  });

  it('US-007 field rule: keeps unsandboxed only when it is exactly true', () => {
    expect(parseThreadLine(completeApproval({ unsandboxed: false }))).not.toHaveProperty('unsandboxed');
  });

  it('US-005 AC-1: keeps webExposure true on a complete approval request', () => {
    expect(parseThreadLine(completeApproval({ webExposure: true }))).toMatchObject({
      type: 'approval_requested', tool: 'bash', summary: 'Run the test suite', expiresAt: EXPIRES_AT, webExposure: true,
    });
  });

  it("US-005 AC-2: drops malformed webExposure while keeping the complete approval request", () => {
    const parsed = parseThreadLine(completeApproval({ webExposure: 'yes' }));
    expect(parsed).toMatchObject({ type: 'approval_requested', tool: 'bash' });
    expect(parsed).not.toHaveProperty('webExposure');
  });

  const rd = (seq: number, over: Record<string, unknown> = {}) => ({ seq, title: 'Guide', url: 'https://example.org/guide', ...over });
  const rv = (over: Record<string, unknown> = {}) => ({ readCount: 5, incomplete: true, reads: [rd(5), rd(5, { title: 'FAQ', url: 'https://example.org/faq' })], ...over });

  it('US-004 AC-1: keeps a valid webReview with webExposure', () => {
    expect(parseThreadLine(completeApproval({ webExposure: true, webReview: rv() }))).toMatchObject({ webExposure: true, webReview: rv() });
  });

  it.each<[string, Record<string, unknown>]>([
    ['absent webExposure', { webReview: rv() }],
    ['extra field', { webExposure: true, webReview: rv({ x: 1 }) }],
    ['unsafe readCount', { webExposure: true, webReview: rv({ readCount: 2 ** 53 }) }],
    ['non-boolean incomplete', { webExposure: true, webReview: rv({ incomplete: 1 }) }],
    ['51 reads', { webExposure: true, webReview: rv({ readCount: 60, reads: Array.from({ length: 51 }, () => rd(1)) }) }],
    ['decreasing seq', { webExposure: true, webReview: rv({ reads: [rd(5), rd(4)] }) }],
    ['fractional seq', { webExposure: true, webReview: rv({ reads: [rd(1.5)] }) }],
    ['non-string url', { webExposure: true, webReview: rv({ reads: [rd(1, { url: 3 })] }) }],
    ['complete with zero entries', { webExposure: true, webReview: rv({ incomplete: false, reads: [] }) }],
    ['complete with a gap', { webExposure: true, webReview: rv({ readCount: 3, incomplete: false, reads: [rd(1), rd(3)] }) }],
    ['complete with 50 entries', { webExposure: true, webReview: rv({ readCount: 50, incomplete: false, reads: Array.from({ length: 50 }, () => rd(50)) }) }],
    ['complete with wrong final seq', { webExposure: true, webReview: rv({ readCount: 4, incomplete: false, reads: [rd(1), rd(2)] }) }],
    ['credentialed url', { webExposure: true, webReview: rv({ reads: [rd(1, { url: 'https://u:p@e.org/' })] }) }],
  ])('US-004 AC-4/5: discards only webReview on %s', (_name, over) => {
    const parsed = parseThreadLine(completeApproval(over));
    expect(parsed).toMatchObject({ type: 'approval_requested', tool: 'bash', summary: 'Run the test suite' });
    expect(parsed).not.toHaveProperty('webReview');
  });
});

describe('parseThreadLine session_started mode (US-007)', () => {
  it('US-007 AC-4: accepts a session_started line with mode ask and keeps the mode', () => {
    expect(parseThreadLine(JSON.stringify({
      type: 'session_started', at: '2026-11-24T00:00:00.000Z', resumed: true, mode: 'ask', backend: { kind: 'native' }, skillShas: [],
    }))).toEqual({ type: 'session_started', at: '2026-11-24T00:00:00.000Z', resumed: true, mode: 'ask' });
  });

  it('US-007 field rule: drops a mode that is not a thread mode and keeps the line', () => {
    expect(parseThreadLine(JSON.stringify({
      type: 'session_started', at: '2026-11-24T00:00:00.000Z', resumed: false, mode: 'write', backend: { kind: 'native' }, skillShas: [],
    }))).toEqual({ type: 'session_started', at: '2026-11-24T00:00:00.000Z', resumed: false });
  });
});

describe('parseThreadLine published PR outcome (thread-publish-pr US-001)', () => {
  const published = (pr?: unknown) => JSON.stringify({
    type: 'published', sha: 'a'.repeat(40), paths: ['src/a.ts'], ignored: [], specPresent: false,
    ...(pr === undefined ? {} : { pr }),
  });

  it('AC-4: keeps a valid GitHub PR result', () => {
    const pr = { url: 'https://github.com/o/r/pull/7', number: 7, created: true };
    expect(parseThreadLine(published(pr))).toMatchObject({ type: 'published', pr });
  });
  it('AC-5: keeps a valid GitLab MR result', () => {
    const pr = { url: 'http://git.local/g/r/-/merge_requests/3', number: 3, created: false };
    expect(parseThreadLine(published(pr))).toMatchObject({ type: 'published', pr });
  });
  it('AC-6: keeps a valid error result', () => {
    const pr = { error: 'pr_failed', detail: 'gh failed' };
    expect(parseThreadLine(published(pr))).toMatchObject({ type: 'published', pr });
  });
  it('AC-7: drops an unknown PR error', () => {
    expect(parseThreadLine(published({ error: 'bogus' }))).not.toHaveProperty('pr');
  });
  it('AC-8: drops a non-http PR URL', () => {
    expect(parseThreadLine(published({ url: 'javascript:alert(1)', number: 7, created: true }))).not.toHaveProperty('pr');
  });
  it('AC-9: drops a PR URL over the character limit', () => {
    expect(parseThreadLine(published({ url: `https://${'a'.repeat(505)}`, number: 7, created: true }))).not.toHaveProperty('pr');
  });
  it('AC-10: drops an outcome containing both URL and error shapes', () => {
    expect(parseThreadLine(published({ url: 'https://github.com/o/r/pull/7', number: 7, created: true, error: 'pr_failed' }))).not.toHaveProperty('pr');
  });
  it('AC-11: drops a PR number above the maximum', () => {
    expect(parseThreadLine(published({ url: 'https://github.com/o/r/pull/7', number: 2_147_483_648, created: true }))).not.toHaveProperty('pr');
  });
  it('AC-12: drops a non-boolean created value', () => {
    expect(parseThreadLine(published({ url: 'https://github.com/o/r/pull/7', number: 7, created: 'yes' }))).not.toHaveProperty('pr');
  });
  it('AC-13: drops an empty error detail', () => {
    expect(parseThreadLine(published({ error: 'pr_failed', detail: '' }))).not.toHaveProperty('pr');
  });
  it('AC-14: keeps a published line with no PR and no pr key', () => {
    expect(parseThreadLine(published())).not.toHaveProperty('pr');
  });
});

describe('parseThreadLine steer_result (thread-steer US-001)', () => {
  it('AC-4: returns a steer_result line with its messageId and applied', () => {
    expect(parseThreadLine('{ "type": "steer_result", "at": "2026-12-05T00:00:00.000Z", "messageId": "m1", "applied": true }'))
      .toEqual({ type: 'steer_result', at: '2026-12-05T00:00:00.000Z', messageId: 'm1', applied: true });
  });

  it('AC-4: keeps applied: false', () => {
    expect(parseThreadLine(JSON.stringify({ type: 'steer_result', at: '2026-12-05T00:00:00.000Z', messageId: 'm1', applied: false })))
      .toMatchObject({ type: 'steer_result', messageId: 'm1', applied: false });
  });

  it('AC-5: a steer_result line whose applied is "yes" is a bad line', () => {
    expect(parseThreadLine(JSON.stringify({ type: 'steer_result', at: '2026-12-05T00:00:00.000Z', messageId: 'm1', applied: 'yes' })))
      .toEqual({ bad: true });
  });

  it('AC-6: a steer_result line with no messageId is a bad line', () => {
    expect(parseThreadLine(JSON.stringify({ type: 'steer_result', at: '2026-12-05T00:00:00.000Z', applied: true })))
      .toEqual({ bad: true });
  });

  it.each([
    ['an empty messageId', { messageId: '', applied: true }],
    ['a non-string messageId', { messageId: 7, applied: true }],
    ['a messageId longer than 64 characters', { messageId: 'm'.repeat(65), applied: true }],
    ['a missing applied', { messageId: 'm1' }],
  ])('rejects a steer_result line with %s', (_description, fields) => {
    expect(parseThreadLine(JSON.stringify({ type: 'steer_result', at: '2026-12-05T00:00:00.000Z', ...fields }))).toEqual({ bad: true });
  });

  it('drops an unparsable at rather than the whole line', () => {
    expect(parseThreadLine(JSON.stringify({ type: 'steer_result', at: 'not-a-date', messageId: 'm1', applied: true })))
      .toEqual({ type: 'steer_result', messageId: 'm1', applied: true });
  });
});

describe('parseThreadLine ignored progress types', () => {
  it.each(['thinking_delta', 'compaction', 'tool_progress', 'tool_input_delta'])('ignores %s rather than counting it as bad', type => {
    expect(parseThreadLine(JSON.stringify({ type, round: 1, callId: 'c1', name: 'write', chars: 64 }))).toEqual({ ignored: true });
  });
});

describe('optional resolved model on cost lines', () => {
  it.each([
    { type: 'usage', turnId: 't1', round: 1, inputTokens: 1, outputTokens: 2, costUsd: 1 },
    { type: 'turn_end', turnId: 't1', status: 'completed', output: '', usage: { inputTokens: 1, outputTokens: 2 }, costUsd: 1 },
  ])('retains a bounded ID on $type without dropping old or malformed-model costs', (line) => {
    const parse = (resolvedModel?: unknown) => parseThreadLine(JSON.stringify({ ...line, resolvedModel }));
    expect(parse('provider/model')).toMatchObject({ resolvedModel: 'provider/model' });
    expect(parse('bad id')).toEqual(parse());
    expect(parse('x'.repeat(129))).toEqual(parse());
    expect(parse({})).toEqual(parse());
  });
});
