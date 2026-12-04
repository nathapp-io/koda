import { describe, expect, test } from 'bun:test';
import { HANDOFF_MAX_RUNS, HANDOFF_RECORD_MAX_BYTES, type FleetCommandOut, type HandoffRecordFile } from '@nathapp/fleet-protocol';
import { assignFor } from '../../test/helpers/assign';
import { parseAssign, __checked } from './assign-parser';
import { assertOwner, PathError } from '../paths/safe-segment';

const cmd = (payload: unknown, over: Partial<FleetCommandOut> = {}): FleetCommandOut => ({ commandId: 'c1', type: 'ASSIGN', jobId: 'j1', leaseEpoch: 1, payload: payload as never, ...over });

describe('parseAssign thread PR request (US-009)', () => {
  const thread = (action: 'SESSION' | 'PUBLISH' | 'DISCARD', extra: Record<string, unknown> = {}) => ({
    threadId: 'thread-1', action, feature: 'feat', resume: false, instructions: '',
    backend: { kind: 'native' }, skills: [], initialMessage: null,
    ...extra,
  });
  const payload = (action: 'SESSION' | 'PUBLISH' | 'DISCARD', fields: Record<string, unknown> = {}) => ({
    ...assignFor('THREAD'), thread: thread(action, fields),
  });

  test('AC-1 keeps openPr and prBody on PUBLISH', () => {
    expect(parseAssign(cmd(payload('PUBLISH', { openPr: true, prBody: 'body' })))).toMatchObject({
      ok: true, assign: { thread: { action: 'PUBLISH', openPr: true, prBody: 'body' } },
    });
  });
  test('AC-2 refuses PUBLISH openPr without prBody', () => {
    expect(parseAssign(cmd(payload('PUBLISH', { openPr: true })))).toMatchObject({ ok: false });
  });
  test('AC-3 refuses openPr on SESSION', () => {
    expect(parseAssign(cmd(payload('SESSION', { openPr: true, prBody: 'body' })))).toMatchObject({ ok: false });
  });
  test('AC-4 refuses prBody longer than 4000 characters', () => {
    expect(parseAssign(cmd(payload('PUBLISH', { openPr: true, prBody: 'x'.repeat(4001) })))).toMatchObject({ ok: false });
  });
  test('AC-12 refuses openPr on DISCARD', () => {
    expect(parseAssign(cmd(payload('DISCARD', { openPr: true, prBody: 'body' })))).toMatchObject({ ok: false });
  });
});

describe('parseAssign (D30)', () => {
  test('accepts a well-formed RUN and PLAN payload and returns a clean copy', () => {
    const run = assignFor('RUN', { profiles: ['fast', 'strict'] });
    expect(parseAssign(cmd({ ...run, extra: 'dropped' }))).toEqual({ ok: true, assign: run });
    const plan = assignFor('PLAN');
    expect(parseAssign(cmd(plan))).toEqual({ ok: true, assign: plan });
  });
  test('accepts a GitLab subgroup owner and a dotted repo', () => {
    const a = assignFor('RUN', { repo: { provider: 'gitlab', owner: 'infra/team', name: '.github', defaultBranch: 'trunk', cloneUrl: 'https://gitlab.com/infra/team/.github.git' } });
    expect(parseAssign(cmd(a))).toEqual({ ok: true, assign: a });
  });
  test.each([
    ['a payload that is not an object', 'x', 'payload'],
    ['a job id that differs from the command', { ...assignFor(), jobId: 'other' }, 'jobId'],
    ['a job id with a slash', { ...assignFor(), jobId: '../j1' }, 'jobId'],
    ['an unknown command', { ...assignFor(), command: 'DEPLOY' }, 'command'],
    ['an unknown provider', { ...assignFor(), repo: { ...assignFor().repo, provider: 'bitbucket' } }, 'repo'],
    ['an owner with ..', { ...assignFor(), repo: { ...assignFor().repo, owner: '..' } }, 'owner'],
    ['an owner named .jobs', { ...assignFor(), repo: { ...assignFor().repo, owner: '.jobs' } }, 'owner'],
    ['a repo name with a slash', { ...assignFor(), repo: { ...assignFor().repo, name: 'a/b' } }, 'repo name'],
    ['an ext:: clone url', { ...assignFor(), repo: { ...assignFor().repo, cloneUrl: 'ext::sh -c id' } }, 'cloneUrl'],
    ['an option-shaped clone url', { ...assignFor(), repo: { ...assignFor().repo, cloneUrl: '--upload-pack=x' } }, 'cloneUrl'],
    // post-review B1: WHATWG parses these as https, git reads them as a local path or an ssh-style remote.
    ['an https url without its authority separator', { ...assignFor(), repo: { ...assignFor().repo, cloneUrl: 'https:/github.com/acme/app.git' } }, 'cloneUrl'],
    ['an https url whose backslash moves the host', { ...assignFor(), repo: { ...assignFor().repo, cloneUrl: 'https://github.com\\@evil.test/acme/app.git' } }, 'cloneUrl'],
    ['an empty default branch', { ...assignFor(), repo: { ...assignFor().repo, defaultBranch: '' } }, 'defaultBranch'],
    ['a feature with a slash', { ...assignFor(), feature: 'a/b' }, 'feature'],
    ['a PLAN without planFrom', { ...assignFor('PLAN'), planFrom: null }, 'planFrom'],
    ['a planFrom with ..', { ...assignFor('PLAN'), planFrom: '../../etc/passwd' }, 'planFrom'],
    ['a planFrom on a RUN', { ...assignFor('RUN'), planFrom: 'docs/x.md' }, 'planFrom'],
    ['a profile with a comma', { ...assignFor(), profiles: ['a,b'] }, 'profiles'],
    ['the reserved profile prefix', { ...assignFor(), profiles: ['koda-job-x'] }, 'profiles'],
    ['nine profiles', { ...assignFor(), profiles: Array.from({ length: 9 }, (_, i) => `p${i}`) }, 'profiles'],
    ['a cost of 1e9', { ...assignFor(), maxCostUsd: '1e9' }, 'maxCostUsd'],
    ['a numeric cost', { ...assignFor(), maxCostUsd: 5 }, 'maxCostUsd'],
    ['bashMode yolo', { ...assignFor(), bashMode: 'yolo' }, 'bashMode'],
    ['an identity with a newline', { ...assignFor(), gitIdentity: { name: 'a\nb', email: 'e@x' } }, 'gitIdentity'],
    ['a missing identity', { ...assignFor(), gitIdentity: undefined }, 'gitIdentity'],
    ['a ref over 255 characters', { ...assignFor(), ref: 'r'.repeat(256) }, 'ref'],
  ])('rejects %s', (_label, payload, detail) => {
    const parsed = parseAssign(cmd(payload));
    expect(parsed.ok).toBe(false);
    expect((parsed as { detail: string }).detail).toBe(`invalid ${detail}`);
  });
  test('an odd but syntactically plain ref is not rejected here; prepare turns it into a fixed reason', () => {
    expect(parseAssign(cmd({ ...assignFor(), ref: '--upload-pack=x' })).ok).toBe(true);
  });
  test('STYLE-5: a non-PathError thrown from a validator is re-thrown, not silently swallowed', () => {
    expect(__checked(() => assertOwner('a/b'))).toBe(true);
    expect(() => __checked(() => { throw new TypeError('boom'); })).toThrow(TypeError);
  });
  test('STYLE-5: a PathError thrown from a validator returns false (the parse-time rejection path)', () => {
    expect(__checked(() => { throw new PathError('invalid owner'); })).toBe(false);
  });
});

describe('REVIEW assignment (US-004 GitLab logins)', () => {
  const reviewPayload = (provider: 'github' | 'gitlab', botLogin: string) => ({ ...assignFor('RUN'), command: 'REVIEW', bashMode: 'raw', repo: { ...assignFor('RUN').repo, provider }, review: { prNumber: 42, botLogin } });
  test('AC-1 accepts a GitLab username and preserves it', () => {
    expect(parseAssign(cmd(reviewPayload('gitlab', 'koda-bot')))).toMatchObject({ ok: true, assign: { review: { botLogin: 'koda-bot' } } });
  });
  test('AC-2 rejects a GitLab username containing a space as invalid review', () => {
    expect(parseAssign(cmd(reviewPayload('gitlab', 'koda bot')))).toEqual({ ok: false, detail: 'invalid review' });
  });
  test('AC-3 retains GitHub bot suffix validation', () => {
    expect(parseAssign(cmd(reviewPayload('github', 'koda-fleet')))).toEqual({ ok: false, detail: 'invalid review' });
  });
});

describe('REVIEW assignment (US-005)', () => {
  const review = (over: Record<string, unknown> = {}) => ({ ...assignFor('RUN'), command: 'REVIEW', bashMode: 'raw', review: { prNumber: 42, botLogin: 'koda-fleet[bot]' }, ...over });
  test('AC-1 accepts and cleans a review assignment', () => {
    expect(parseAssign(cmd(review()))).toMatchObject({ ok: true, assign: { command: 'REVIEW', review: { prNumber: 42, botLogin: 'koda-fleet[bot]' } } });
  });
  test.each([
    ['AC-2 missing review', (({ review: _review, ...rest }) => rest)(review()), 'review'],
    ['AC-3 invalid bot login', review({ review: { prNumber: 42, botLogin: 'koda fleet' } }), 'review'],
    ['AC-4 invalid PR number', review({ review: { prNumber: 0, botLogin: 'koda-fleet[bot]' } }), 'review'],
    ['AC-5 invalid bash mode', review({ bashMode: 'escalate' }), 'bashMode'],
    ['AC-6 review on RUN', { ...assignFor('RUN'), review: { prNumber: 42, botLogin: 'koda-fleet[bot]' } }, 'review'],
  ] as const)('%s', (_label, payload, detail) => {
    expect(parseAssign(cmd(payload))).toEqual({ ok: false, detail: `invalid ${detail}` });
  });
});

describe('FIX assignment (US-006)', () => {
  const fix = (over: Record<string, unknown> = {}) => ({ ...assignFor('RUN'), command: 'FIX', bashMode: 'raw', review: { prNumber: 3, botLogin: 'koda-fleet[bot]' }, ...over });
  test('AC-6 accepts FIX with review and raw bash mode', () => {
    expect(parseAssign(cmd(fix()))).toMatchObject({ ok: true, assign: { command: 'FIX', review: { prNumber: 3, botLogin: 'koda-fleet[bot]' }, bashMode: 'raw' } });
  });
  test('US-003 AC-1 accepts and copies trustDetectedChecks true for FIX', () => {
    const parsed = parseAssign(cmd(fix({ review: { prNumber: 4, botLogin: 'koda-fleet[bot]', trustDetectedChecks: true } })));
    expect(parsed).toMatchObject({ ok: true, assign: { review: { prNumber: 4, botLogin: 'koda-fleet[bot]', trustDetectedChecks: true } } });
  });
  test('US-003 AC-2 leaves trustDetectedChecks absent for FIX when not sent', () => {
    const parsed = parseAssign(cmd(fix()));
    expect(parsed.ok && parsed.assign.command === 'FIX' && parsed.assign.review).toEqual({ prNumber: 3, botLogin: 'koda-fleet[bot]' });
  });
  test.each([false, 'true'])("US-003 rejects invalid FIX trustDetectedChecks %p", (trustDetectedChecks) => {
    expect(parseAssign(cmd(fix({ review: { prNumber: 4, botLogin: 'koda-fleet[bot]', trustDetectedChecks } })))).toEqual({ ok: false, detail: 'invalid review' });
  });
  test('US-003 AC-5 rejects trustDetectedChecks on REVIEW', () => {
    const payload = { ...assignFor('RUN'), command: 'REVIEW', bashMode: 'raw', review: { prNumber: 42, botLogin: 'koda-fleet[bot]', trustDetectedChecks: true } };
    expect(parseAssign(cmd(payload))).toEqual({ ok: false, detail: 'invalid review' });
  });
  test('AC-7 rejects FIX without review', () => {
    const { review: _review, ...payload } = fix();
    expect(parseAssign(cmd(payload))).toEqual({ ok: false, detail: 'invalid review' });
  });
  test('AC-8 rejects FIX with gated bash mode', () => {
    expect(parseAssign(cmd(fix({ bashMode: 'gated' })))).toEqual({ ok: false, detail: 'invalid bashMode' });
  });
});

describe('REVIEW decisions (US-004)', () => {
  const decision = (over: Record<string, unknown> = {}) => ({ id: 'm1', statement: 's', source: 'koda:memory/m1', ...over });
  const withDecisions = (decisions: unknown) => ({ ...assignFor('RUN'), command: 'REVIEW', bashMode: 'raw', review: { prNumber: 42, botLogin: 'koda-fleet[bot]', decisions } });
  const withoutDecisions = () => ({ ...assignFor('RUN'), command: 'REVIEW', bashMode: 'raw', review: { prNumber: 42, botLogin: 'koda-fleet[bot]' } });

  test('AC-1 preserves valid decisions', () => {
    const decisions = [{ id: 'm1', statement: 's', source: 'koda:memory/m1' }];
    expect(parseAssign(cmd(withDecisions(decisions)))).toMatchObject({ ok: true, assign: { review: { decisions } } });
  });
  test('AC-2 preserves an empty decisions array', () => {
    const parsed = parseAssign(cmd(withDecisions([])));
    expect(parsed.ok && parsed.assign.command === 'REVIEW' && parsed.assign.review?.decisions).toEqual([]);
  });
  test('AC-3 leaves decisions absent when the key is absent', () => {
    const parsed = parseAssign(cmd(withoutDecisions()));
    expect(parsed.ok && parsed.assign.command === 'REVIEW' && parsed.assign.review).toEqual({ prNumber: 42, botLogin: 'koda-fleet[bot]' });
  });
  test('AC-4 accepts all 100 decisions at inclusive field limits', () => {
    const decisions = Array.from({ length: 100 }, (_, i) => decision(i === 0
      ? { id: 'i'.repeat(64), statement: 's'.repeat(2000), source: 'x'.repeat(200) }
      : { id: `m${i}` }));
    const parsed = parseAssign(cmd(withDecisions(decisions)));
    expect(parsed.ok && parsed.assign.command === 'REVIEW' && parsed.assign.review?.decisions).toEqual(decisions);
  });
  test.each([
    ['AC-5 over 100 entries', Array.from({ length: 101 }, (_, i) => decision({ id: `m${i}` }))],
    ['AC-6 invalid id syntax', [decision({ id: 'bad id' })]],
    ['AC-7 id over 64 characters', [decision({ id: 'i'.repeat(65) })]],
    ['AC-8 duplicate ids', [decision(), decision({ statement: 'second' })]],
    ['AC-9 empty statement', [decision({ statement: '' })]],
    ['AC-10 statement over 2000 characters', [decision({ statement: 's'.repeat(2001) })]],
    ['AC-11 non-string statement', [decision({ statement: 5 })]],
    ['AC-12 source over 200 characters', [decision({ source: 'x'.repeat(201) })]],
    ['AC-13 non-object decision entry', ['m1']],
    ['AC-14 decisions is not an array', { id: 'm1', statement: 's' }],
  ])('%s rejects with invalid review', (_name, decisions) => {
    expect(parseAssign(cmd(withDecisions(decisions)))).toEqual({ ok: false, detail: 'invalid review' });
  });
  test('copies only validated decision fields', () => {
    const entry = { id: 'm1', statement: 's', source: 'koda:memory/m1', extra: 'discard' };
    const parsed = parseAssign(cmd(withDecisions([entry])));
    expect(parsed.ok && parsed.assign.command === 'REVIEW' && parsed.assign.review?.decisions).toEqual([{ id: 'm1', statement: 's', source: 'koda:memory/m1' }]);
    expect(parsed.ok && parsed.assign.command === 'REVIEW' && parsed.assign.review?.decisions?.[0]).not.toBe(entry);
  });
});

describe('AGENT assignment (fleet-agent-job US-007)', () => {
  const agent = { name: 'spec-reviewer', task: 'Review' };
  const agentPayload = (over: Record<string, unknown> = {}) => ({ ...assignFor('AGENT'), agent: { ...agent }, ...over });

  test('AC-3: accepts an AGENT assign and returns its agent block', () => {
    expect(parseAssign(cmd(agentPayload()))).toEqual({ ok: true, assign: { ...assignFor('AGENT'), agent } });
  });
  test('AC-4: an AGENT assign without an agent block is refused', () => {
    const { agent: _agent, ...payload } = agentPayload();
    expect(parseAssign(cmd(payload))).toEqual({ ok: false, detail: 'agent' });
  });
  test.each([
    ['a name with ..', { name: '../x', task: 'Review' }],
    ['a task of 16,385 characters', { name: 'spec-reviewer', task: 'x'.repeat(16_385) }],
    ['a modelAliases value holding a space', { name: 'spec-reviewer', task: 'Review', modelAliases: { reviewer: 'acp:claude high' } }],
    ['timeoutSec 59', { name: 'spec-reviewer', task: 'Review', timeoutSec: 59 }],
  ])('AC-5: refuses an agent block with %s', (_label, value) => {
    expect(parseAssign(cmd(agentPayload({ agent: value })))).toEqual({ ok: false, detail: 'agent' });
  });
  test('AC-6: an agent block on a RUN is refused', () => {
    expect(parseAssign(cmd({ ...assignFor('RUN'), agent }))).toEqual({ ok: false, detail: 'agent' });
  });
  test('AC-7: an AGENT assign demands raw bash', () => {
    expect(parseAssign(cmd(agentPayload({ bashMode: 'gated' })))).toEqual({ ok: false, detail: 'bashMode' });
    expect(parseAssign(cmd(agentPayload({ bashMode: 'escalate' })))).toEqual({ ok: false, detail: 'bashMode' });
  });
  test('AC-13: an otherwise valid RUN assign carries no agent key and keeps its fields', () => {
    const run = assignFor('RUN', { ref: 'feat/x', profiles: ['fast', 'strict'], bashMode: 'raw' });
    const parsed = parseAssign(cmd(run));
    expect(parsed).toEqual({ ok: true, assign: run });
    expect(parsed.ok && Object.hasOwn(parsed.assign, 'agent')).toBe(false);
  });
  test('copies only the validated agent fields, at every inclusive bound', () => {
    const full = {
      name: 'spec-reviewer', task: 'x'.repeat(16_384), model: 'acp:claude[high]',
      modelAliases: { reviewer: 'acp:claude', fast: 'openrouter/qwen3[low]' }, timeoutSec: 60,
    };
    const parsed = parseAssign(cmd(agentPayload({ agent: { ...full, extra: 'dropped' } })));
    expect(parsed).toEqual({ ok: true, assign: { ...assignFor('AGENT'), agent: full } });
  });
  test.each([
    ['a whitespace-only task', { name: 'spec-reviewer', task: ' \n\t' }],
    ['a task with a NUL', { name: 'spec-reviewer', task: 'a\u0000b' }],
    ['an empty name', { name: '', task: 'Review' }],
    ['a name of 129 characters', { name: `a${'b'.repeat(128)}`, task: 'Review' }],
    ['a name with a dot pair', { name: 'a..b', task: 'Review' }],
    ['a model holding a space', { name: 'spec-reviewer', task: 'Review', model: 'acp: claude' }],
    ['a model of 201 characters', { name: 'spec-reviewer', task: 'Review', model: 'm'.repeat(201) }],
    ['nine model aliases', { name: 'spec-reviewer', task: 'Review', modelAliases: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`m${i}`, 'acp:claude'])) }],
    ['a modelAliases key with a colon', { name: 'spec-reviewer', task: 'Review', modelAliases: { 'a:b': 'acp:claude' } }],
    ['a modelAliases target without a provider or acp prefix', { name: 'spec-reviewer', task: 'Review', modelAliases: { reviewer: 'qwen3' } }],
    ['an unknown acp agent', { name: 'spec-reviewer', task: 'Review', modelAliases: { reviewer: 'acp:gemini' } }],
    ['a modelAliases value that is not a string', { name: 'spec-reviewer', task: 'Review', modelAliases: { reviewer: 5 } }],
    ['modelAliases that is an array', { name: 'spec-reviewer', task: 'Review', modelAliases: ['acp:claude'] }],
    ['timeoutSec 86,401', { name: 'spec-reviewer', task: 'Review', timeoutSec: 86_401 }],
    ['timeoutSec 60.5', { name: 'spec-reviewer', task: 'Review', timeoutSec: 60.5 }],
    ['timeoutSec as a string', { name: 'spec-reviewer', task: 'Review', timeoutSec: '600' }],
  ])('refuses %s', (_label, value) => {
    expect(parseAssign(cmd(agentPayload({ agent: value })))).toEqual({ ok: false, detail: 'agent' });
  });
  test.each([null, 'spec-reviewer', ['spec-reviewer']])('refuses an agent block of %p', (value) => {
    expect(parseAssign(cmd(agentPayload({ agent: value })))).toEqual({ ok: false, detail: 'agent' });
  });
  test('refuses an agent block on a PLAN and on a config job', () => {
    for (const command of ['PLAN', 'CONFIG_EDIT'] as const) {
      expect(parseAssign(cmd({ ...assignFor(command), agent }))).toEqual({ ok: false, detail: 'agent' });
    }
  });
  test('the unprefixed agent/bashMode details are AGENT-only: other kinds keep their legacy details', () => {
    expect(parseAssign(cmd(assignFor('PLAN', { bashMode: 'gated' })))).toEqual({ ok: false, detail: 'invalid bashMode' });
    expect(parseAssign(cmd({ ...assignFor('CONFIG_DRIFT'), bashMode: 'gated' }))).toEqual({ ok: false, detail: 'invalid bashMode' });
    expect(parseAssign(cmd({ ...assignFor('RUN'), bashMode: 'yolo' } as never))).toEqual({ ok: false, detail: 'invalid bashMode' });
    expect(parseAssign(cmd(agentPayload({ bashMode: 'yolo' })))).toEqual({ ok: false, detail: 'invalid bashMode' });
    expect(parseAssign(cmd({ ...assignFor('RUN'), review: { prNumber: 1, botLogin: 'nope' } }))).toEqual({ ok: false, detail: 'invalid review' });
  });
  test('an AGENT assign still refuses a planFrom, a review block and a thread block', () => {
    expect(parseAssign(cmd(agentPayload({ planFrom: 'docs/x.md' })))).toEqual({ ok: false, detail: 'invalid planFrom' });
    expect(parseAssign(cmd(agentPayload({ review: { prNumber: 1, botLogin: 'koda-fleet[bot]' } })))).toEqual({ ok: false, detail: 'invalid review' });
    expect(parseAssign(cmd(agentPayload({ thread: { threadId: 't1' } })))).toEqual({ ok: false, detail: 'invalid thread' });
  });
});

describe('bashMode and approvalTimeoutSec (S1.5 §4.1)', () => {
  test.each(['raw', 'gated', 'escalate'] as const)('accepts %s on RUN', (bashMode) => {
    const r = parseAssign(cmd(assignFor('RUN', { bashMode, approvalTimeoutSec: 90 })));
    expect(r.ok && r.assign.bashMode).toBe(bashMode);
    expect(r.ok && r.assign.approvalTimeoutSec).toBe(90);
  });
  test('refuses a non-raw PLAN', () => {
    expect(parseAssign(cmd(assignFor('PLAN', { bashMode: 'gated' })))).toEqual({ ok: false, detail: 'invalid bashMode' });
  });
  test('refuses an unknown mode', () => {
    expect(parseAssign(cmd({ ...assignFor('RUN'), bashMode: 'yolo' } as never))).toEqual({ ok: false, detail: 'invalid bashMode' });
  });
  test.each([29, 3601, 1.5, '60'])('refuses approvalTimeoutSec %p', (approvalTimeoutSec) => {
    expect(parseAssign(cmd({ ...assignFor('RUN'), approvalTimeoutSec } as never))).toEqual({ ok: false, detail: 'invalid approvalTimeoutSec' });
  });
  test('defaults a missing timeout to 600 (a server that predates the field)', () => {
    const { approvalTimeoutSec: _omit, ...legacy } = assignFor('RUN');
    const r = parseAssign(cmd(legacy as never));
    expect(r.ok && r.assign.approvalTimeoutSec).toBe(600);
  });
});

describe('parseAssign: config jobs (S3 §3)', () => {
  test.each(['CONFIG_EDIT', 'CONFIG_DRIFT'] as const)('accepts a well-formed %s payload with cost "0"', (command) => {
    const a = assignFor(command);
    expect(a.maxCostUsd).toBe('0');
    expect(parseAssign(cmd(a))).toEqual({ ok: true, assign: a });
  });
  test.each([
    ['a planFrom', { ...assignFor('CONFIG_EDIT'), planFrom: 'docs/x.md' }, 'planFrom'],
    ['a profile', { ...assignFor('CONFIG_EDIT'), profiles: ['fast'] }, 'profiles'],
    ['a gated bash mode', { ...assignFor('CONFIG_DRIFT'), bashMode: 'gated' }, 'bashMode'],
  ])('rejects a config job with %s', (_label, payload, detail) => {
    expect(parseAssign(cmd(payload))).toEqual({ ok: false, detail: `invalid ${detail}` });
  });
});

describe('handoff assignment (flow-handoff US-007)', () => {
  const RUN_ID = '8bd38595-ffbf-4092-89d0-f1ebbf375786';
  const RECORD: HandoffRecordFile[] = [
    { runId: RUN_ID, file: 'result.json', mtimeMs: 1763370000000, content: '{"schemaVersion":1}' },
    { runId: RUN_ID, file: 'ledger.md', mtimeMs: 1763370000000, content: '# ledger\n' },
  ];
  const withHandoff = (record: unknown, over: Record<string, unknown> = {}) => ({ ...assignFor('RUN'), handoff: { record }, ...over });

  test('AC-1: a RUN assign carrying a valid handoff block keeps the record', () => {
    const parsed = parseAssign(cmd(withHandoff(RECORD)));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.assign.handoff?.record).toEqual(RECORD);
  });

  test('AC-2: a run id of .. is refused', () => {
    expect(parseAssign(cmd(withHandoff([{ ...RECORD[0], runId: '..' }])))).toEqual({ ok: false, detail: 'invalid handoff' });
  });

  test('AC-3: contents over HANDOFF_RECORD_MAX_BYTES are refused', () => {
    const record = [{ runId: 'r1', file: 'result.json', mtimeMs: 1, content: 'x'.repeat(HANDOFF_RECORD_MAX_BYTES + 1) }];
    expect(parseAssign(cmd(withHandoff(record)))).toEqual({ ok: false, detail: 'invalid handoff' });
  });

  test('AC-4: a REVIEW assign never carries a handoff', () => {
    const payload = { ...assignFor('RUN'), command: 'REVIEW', bashMode: 'raw', review: { prNumber: 42, botLogin: 'koda-fleet[bot]' }, handoff: { record: RECORD } };
    expect(parseAssign(cmd(payload))).toEqual({ ok: false, detail: 'invalid handoff' });
  });

  test('a RUN assign without a handoff keeps no handoff key', () => {
    const parsed = parseAssign(cmd(assignFor('RUN')));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(Object.hasOwn(parsed.assign, 'handoff')).toBe(false);
  });

  test.each(['PLAN', 'THREAD', 'FIX', 'AGENT', 'CONFIG_EDIT', 'CONFIG_DRIFT'] as const)('only a RUN carries a handoff: %s is refused', (command) => {
    const base = assignFor(command);
    const payload = { ...base, handoff: { record: RECORD } };
    expect(parseAssign(cmd(payload))).toEqual({ ok: false, detail: 'invalid handoff' });
  });

  test('the record is copied, not held by reference', () => {
    const parsed = parseAssign(cmd(withHandoff(RECORD)));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.assign.handoff?.record[0]).not.toBe(RECORD[0]);
  });

  test.each([
    ['an empty record', []],
    ['a record that is not an array', {}],
    ['a handoff that is not an object', 'x'],
    ['an entry that is not an object', ['x']],
    ['a run id with a slash', [{ ...RECORD[0], runId: 'a/b' }]],
    ['a run id that starts with a dot', [{ ...RECORD[0], runId: '.run' }]],
    ['a run id of 129 characters', [{ ...RECORD[0], runId: `r${'a'.repeat(128)}` }]],
    ['a file outside the allowlist', [{ ...RECORD[0], file: 'prd.json' }]],
    ['a content that is not a string', [{ ...RECORD[0], content: 5 }]],
    ['a content with a NUL', [{ ...RECORD[0], content: `a${String.fromCharCode(0)}b` }]],
    ['a content with an unpaired surrogate', [{ ...RECORD[0], content: `a${String.fromCharCode(0xd800)}b` }]],
    ['an mtime that is not an integer', [{ ...RECORD[0], mtimeMs: 1.5 }]],
    ['a negative mtime', [{ ...RECORD[0], mtimeMs: -1 }]],
    ['an mtime beyond the Date range', [{ ...RECORD[0], mtimeMs: 8640000000000001 }]],
    ['a duplicate entry', [RECORD[0], { ...RECORD[0] }]],
    ['two spellings of one run id', [{ ...RECORD[0], runId: 'Run-A' }, { ...RECORD[1], runId: 'run-a' }]],
    ['a ledger entry without a result.json', [{ ...RECORD[1] }]],
    ['a record with no result.json at all', [{ ...RECORD[1] }]],
  ])('refuses %s', (_label, record) => {
    expect(parseAssign(cmd(withHandoff(record)))).toEqual({ ok: false, detail: 'invalid handoff' });
  });

  test('refuses more than HANDOFF_MAX_RUNS distinct run ids', () => {
    const record = Array.from({ length: HANDOFF_MAX_RUNS + 1 }, (_, i) => ({ runId: `run-${i}`, file: 'result.json', mtimeMs: 1, content: '{}' }));
    expect(parseAssign(cmd(withHandoff(record)))).toEqual({ ok: false, detail: 'invalid handoff' });
  });

  test('accepts exactly HANDOFF_MAX_RUNS distinct run ids', () => {
    const record = Array.from({ length: HANDOFF_MAX_RUNS }, (_, i) => ({ runId: `run-${i}`, file: 'result.json', mtimeMs: 1, content: '{}' }));
    const parsed = parseAssign(cmd(withHandoff(record)));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.assign.handoff?.record).toHaveLength(HANDOFF_MAX_RUNS);
  });

  test('accepts contents of exactly HANDOFF_RECORD_MAX_BYTES', () => {
    const record = [{ runId: 'r1', file: 'result.json', mtimeMs: 1, content: 'x'.repeat(HANDOFF_RECORD_MAX_BYTES) }];
    const parsed = parseAssign(cmd(withHandoff(record)));
    expect(parsed.ok).toBe(true);
  });

  test('the byte sum counts UTF-8 bytes, not characters', () => {
    // '€' is three UTF-8 bytes: two of them exceed the cap even though the string is short.
    const content = '€'.repeat(Math.floor(HANDOFF_RECORD_MAX_BYTES / 3) + 1);
    const record = [{ runId: 'r1', file: 'result.json', mtimeMs: 1, content }];
    expect(new TextEncoder().encode(content).length).toBeGreaterThan(HANDOFF_RECORD_MAX_BYTES);
    expect(parseAssign(cmd(withHandoff(record)))).toEqual({ ok: false, detail: 'invalid handoff' });
  });

  test('one run id may carry both record files', () => {
    const parsed = parseAssign(cmd(withHandoff(RECORD)));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.assign.handoff?.record.map((entry) => entry.file)).toEqual(['result.json', 'ledger.md']);
  });
});

describe('US-008 caller rulings', () => {
  const ruling = { item: 'D-1', ruling: 'confirm: checked', by: 'koda:agent:dev', at: '2026-01-01T00:00:00Z' };
  const rulings = { headSha: 'a'.repeat(40), rulings: [ruling] };
  const payload = (command = 'FIX', value: unknown = rulings) => ({ ...assignFor(), command, review: { prNumber: 4, botLogin: 'fleet[bot]', rulings: value } });
  test('AC-1 preserves valid FIX rulings and strips unknown fields', () => {
    const parsed = parseAssign(cmd(payload('FIX', { ...rulings, rulings: [{ ...ruling, rulingId: 'private' }] })));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.assign.review?.rulings).toEqual(rulings);
  });
  test('AC-2 refuses REVIEW rulings', () => {
    expect(parseAssign(cmd(payload('REVIEW')))).toEqual({ ok: false, detail: 'invalid review' });
  });
  test('AC-3 refuses newline in by', () => {
    expect(parseAssign(cmd(payload('FIX', { ...rulings, rulings: [{ ...ruling, by: 'a\nb' }] })))).toEqual({ ok: false, detail: 'invalid review' });
  });
  test.each([
    null, { ...rulings, headSha: 'abc' }, { ...rulings, rulings: [] },
    { ...rulings, rulings: Array(101).fill(ruling) }, { ...rulings, rulings: [ruling, ruling] },
    ...[{ item: 'bad/item' }, { ruling: '' }, { ruling: 'x'.repeat(2001) }, { by: '' }, { by: 'x'.repeat(101) }, { by: 'a\rb' }, { at: 'yesterday' }, { at: '2026-01-01' }, { at: '2999-01-01T00:00:00Z' }].map(over => ({ ...rulings, rulings: [{ ...ruling, ...over }] })),
  ])('refuses malformed rulings %j', value => {
    expect(parseAssign(cmd(payload('FIX', value)))).toEqual({ ok: false, detail: 'invalid review' });
  });
});
