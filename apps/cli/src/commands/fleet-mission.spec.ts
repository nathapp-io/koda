jest.mock('chalk', () => ({
  cyan: { bold: (s: string) => s }, gray: (s: string) => s, green: (s: string) => s, red: (s: string) => s, yellow: (s: string) => s,
}));
const mockStore = { get: jest.fn(() => ''), set: jest.fn() };
jest.mock('conf', () => jest.fn(() => mockStore));
jest.mock('../generated', () => ({
  projectMissionsControllerList: jest.fn(),
  projectMissionsControllerCreate: jest.fn(),
  projectMissionsControllerGet: jest.fn(),
  projectMissionsControllerPause: jest.fn(),
  projectMissionsControllerResume: jest.fn(),
  projectMissionsControllerStop: jest.fn(),
  projectMissionsControllerAnswer: jest.fn(),
  fleetJobsControllerGet: jest.fn(),
  projectFleetReposControllerList: jest.fn(),
  projectFleetRunnersControllerList: jest.fn(),
}));
jest.mock('../config', () => ({ resolveContext: jest.fn() }));

import { Command } from 'commander';
import { fleetCommand } from './fleet';
import {
  fleetJobsControllerGet,
  projectFleetReposControllerList,
  projectMissionsControllerAnswer,
  projectMissionsControllerCreate,
  projectMissionsControllerGet,
  projectMissionsControllerList,
  projectMissionsControllerPause,
  projectMissionsControllerResume,
  projectMissionsControllerStop,
} from '../generated';
import { resolveContext } from '../config';

const CTX = { apiKey: 'key', apiUrl: 'https://koda.example.com', projectSlug: 'web' };
const ok = (data: unknown) => ({ ret: 0, data });
const REPOS = ok({ total: 1, current: 1, size: 100, hasNext: false, records: [{ id: 'fr1', projectId: 'p', provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main' }] });
const mission = (over: Record<string, unknown> = {}) => ({
  id: 'm1', projectId: 'p', repoId: 'fr1', name: 'demo', branch: 'mission/demo', planPath: 'docs/PLAN.md', model: 'openai/gpt-x',
  costCapUsd: '5.0000', spentUsd: '1.2500', maxPhases: 50, minutesPerPhase: 60, protectedPaths: ['.github/workflows/**'],
  state: 'RUNNING', stopReason: null, stopDetail: null, createdBy: { type: 'USER', id: 'u1' }, approvalRequestId: 'ap1', ...over,
});
const phase = (over: Record<string, unknown> = {}) => ({
  id: 'ph1', number: 1, attempt: 1, jobId: 'j1', outcome: 'green', status: 'done', summary: 'added the list page', unverified: [],
  progressed: true, headSha: 'abcdef0123456789abcdef0123456789abcdef01', ...over,
});
const item = (over: Record<string, unknown> = {}) => ({
  id: 'it1', phaseId: 'ph1', kind: 'question', text: 'Which database?', answer: null, answeredById: null, deliveredPhase: null, ...over,
});
const detail = (over: Record<string, unknown> = {}) => ({ ...mission(), reviewModel: 'openai/y', checkpoints: [], phases: [], items: [], ...over });
const checkpoint = (over: Record<string, unknown> = {}) => ({
  id: 'cp1', number: 1, phaseNumber: 5, reviewAttempt: 1, reviewed: true, findings: [], changes: [], violations: [],
  outcome: 'clean', ciState: 'green', prUrl: 'https://github.com/acme/app/pull/7', detail: null, ...over,
});

describe('koda fleet mission', () => {
  let program: Command;
  let exitSpy: jest.SpyInstance;
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  const run = (...args: string[]) => program.parseAsync(['node', 'koda', 'fleet', 'mission', ...args]);
  const out = () => logSpy.mock.calls.flat().join('\n');
  const err = () => errorSpy.mock.calls.flat().join('\n');
  const START = ['start', '--repo', 'acme/app', '--name', 'demo', '--plan', 'docs/PLAN.md', '--model', 'openai/gpt-x', '--review-model', 'openai/y', '--max-cost', '5'];

  beforeEach(() => {
    program = new Command();
    program.exitOverride();
    fleetCommand(program);
    (resolveContext as jest.Mock).mockResolvedValue(CTX);
    (projectFleetReposControllerList as jest.Mock).mockResolvedValue(REPOS);
    (projectMissionsControllerCreate as jest.Mock).mockResolvedValue(ok(mission({ state: 'PENDING', spentUsd: '0.0000' })));
    exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as never);
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.clearAllMocks());

  describe('start', () => {
    it('sends only the required terms and says it waits for an approval, and where', async () => {
      await run(...START);
      expect(projectMissionsControllerCreate).toHaveBeenCalledWith({
        path: { slug: 'web' },
        body: { repoId: 'fr1', name: 'demo', planPath: 'docs/PLAN.md', model: 'openai/gpt-x', reviewModel: 'openai/y', costCapUsd: 5 },
      });
      expect(out()).toContain('m1');
      expect(out()).toContain("waits for a person's approval");
      expect(out()).toContain('koda approval show ap1');
      expect(out()).toContain('koda approval approve ap1');
      expect(out()).toContain('/web/approvals');
      expect(exitSpy).toHaveBeenCalledWith(0);
    });

    it('requires --review-model and sends no request when it is missing', async () => {
      await expect(run('start', '--repo', 'acme/app', '--name', 'demo', '--plan', 'docs/PLAN.md', '--model', 'openai/gpt-x', '--max-cost', '5')).rejects.toThrow();
      expect(projectMissionsControllerCreate).not.toHaveBeenCalled();
    });

    it('sends the optional limits and every --protect pattern', async () => {
      await run(...START, '--max-phases', '8', '--phase-minutes', '30', '--protect', 'deploy/**', '--protect', 'secrets.yml');
      expect((projectMissionsControllerCreate as jest.Mock).mock.calls[0][0].body).toMatchObject({
        maxPhases: 8, minutesPerPhase: 30, protectedPaths: ['deploy/**', 'secrets.yml'],
      });
    });

    it('does not keep the patterns of an earlier invocation', async () => {
      await run(...START, '--protect', 'deploy/**');
      await run(...START);
      expect((projectMissionsControllerCreate as jest.Mock).mock.calls[1][0].body).not.toHaveProperty('protectedPaths');
    });

    it('--json prints the mission', async () => {
      await run(...START, '--json');
      expect(JSON.parse(out())).toMatchObject({ id: 'm1', state: 'PENDING' });
    });

    it('refuses an unknown repository before the request', async () => {
      await run('start', '--repo', 'acme/nope', '--name', 'demo', '--plan', 'p.md', '--model', 'a/b', '--review-model', 'openai/y', '--max-cost', '1');
      expect(exitSpy).toHaveBeenCalledWith(3);
      expect(projectMissionsControllerCreate).not.toHaveBeenCalled();
    });

    it("prints the API's message and exits 1 when the repository has a live mission", async () => {
      (projectMissionsControllerCreate as jest.Mock).mockRejectedValue({ ret: 409, message: 'This repository already has a live mission' });
      await run(...START);
      expect(err()).toContain('This repository already has a live mission');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
  });

  describe('list', () => {
    const page = ok({ total: 1, current: 1, size: 20, hasNext: true, hasPrev: false, records: [mission({ state: 'STOPPED', stopReason: 'budget' })] });

    it('prints state, stop reason, spend and the next page', async () => {
      (projectMissionsControllerList as jest.Mock).mockResolvedValue(page);
      await run('list');
      expect(projectMissionsControllerList).toHaveBeenCalledWith({ path: { slug: 'web' }, query: { current: 1, size: 20 } });
      for (const text of ['m1', 'demo', 'acme/app', 'STOPPED', 'budget', '1.2500/5.0000', 'Next: --page 2']) expect(out()).toContain(text);
    });

    it('--json prints the page', async () => {
      (projectMissionsControllerList as jest.Mock).mockResolvedValue(page);
      await run('list', '--json');
      expect(JSON.parse(out()).records[0].id).toBe('m1');
    });
  });

  describe('show', () => {
    const full = () => detail({
      state: 'PAUSED', stopDetail: 'refused by budget rule b1 (project)',
      phases: [
        phase({ unverified: ['the page on a phone'] }),
        phase({ id: 'ph2', number: 2, outcome: 'red', summary: 'broke the gates', headSha: '1234567890abcdef1234567890abcdef12345678' }),
      ],
      items: [
        item(),
        item({ id: 'it2', kind: 'needs_person', phaseId: 'ph2', text: 'Paths:\n- .github/workflows/ci.yml' }),
        item({ id: 'it3', text: 'Already answered?', answer: 'yes' }),
      ],
    });

    it('prints checkpoints, open/review attempt state, findings, and failed details safely', async () => {
      const badText = `unsafe${String.fromCharCode(27)}text`;
      (projectMissionsControllerGet as jest.Mock).mockResolvedValue(ok(detail({
        reviewModel: null,
        checkpoints: [
          checkpoint({ outcome: 'clean', ciState: 'green' }),
          checkpoint({ id: 'cp2', number: 2, outcome: null, reviewed: false, reviewAttempt: 2, ciState: null, prUrl: null }),
          checkpoint({ id: 'cp3', number: 3, outcome: 'failed', detail: 'forge failed', findings: [{ severity: 'major', source: 'review', text: badText }] }),
        ],
      })));
      await run('show', 'm1');
      expect(out()).toContain('Plan: docs/PLAN.md; model openai/gpt-x; review model none');
      expect(out()).toContain('  1  phase 5  clean  review done  CI green  https://github.com/acme/app/pull/7');
      expect(out()).toContain('  2  phase 5  open  review attempt 2  CI -  -');
      expect(out()).toContain('  3  phase 5  failed');
      expect(out()).toContain('forge failed');
      expect(out()).toContain('major (review): unsafe\\x1btext');
      // eslint-disable-next-line no-control-regex
      expect(out()).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
    });

    it('AC-1: prints merge term when merging is allowed', async () => {
      (projectMissionsControllerGet as jest.Mock).mockResolvedValue(ok(detail({ mergeAllowed: true })));
      await run('show', 'm1');
      expect(out()).toContain('Merge: koda merges clean checkpoints with green CI');
      expect(out().indexOf('Merge:')).toBeGreaterThan(out().indexOf('Plan:'));
    });

    it('AC-2: omits merge term when merging is not allowed', async () => {
      (projectMissionsControllerGet as jest.Mock).mockResolvedValue(ok(detail({ mergeAllowed: false })));
      await run('show', 'm1');
      expect(out().split('\n').some((line) => line.startsWith('Merge:'))).toBe(false);
    });

    it('AC-3: prints merged checkpoint SHA abbreviated to 12 characters', async () => {
      (projectMissionsControllerGet as jest.Mock).mockResolvedValue(ok(detail({
        checkpoints: [checkpoint({ mergeOutcome: 'merged', mergeSha: 'abcdef0123456789abcdef' })],
      })));
      await run('show', 'm1');
      expect(out()).toContain('      merged as abcdef012345');
    });

    it('AC-4: prefixes blocked checkpoint detail with not merged', async () => {
      (projectMissionsControllerGet as jest.Mock).mockResolvedValue(ok(detail({
        checkpoints: [checkpoint({ mergeOutcome: 'blocked', detail: 'the default branch is not protected' })],
      })));
      await run('show', 'm1');
      expect(out()).toContain('      not merged: the default branch is not protected');
    });

    it('AC-5: prints blocked checkpoint detail only once', async () => {
      const detailText = 'the default branch is not protected';
      (projectMissionsControllerGet as jest.Mock).mockResolvedValue(ok(detail({
        checkpoints: [checkpoint({ mergeOutcome: 'blocked', detail: detailText })],
      })));
      await run('show', 'm1');
      expect(out().split(`not merged: ${detailText}`)).toHaveLength(2);
      expect(out().split(`      ${detailText}`).length).toBe(1);
    });

    it('AC-6: escapes control characters in blocked checkpoint detail', async () => {
      (projectMissionsControllerGet as jest.Mock).mockResolvedValue(ok(detail({
        checkpoints: [checkpoint({ mergeOutcome: 'blocked', detail: `unsafe${String.fromCharCode(27)}text` })],
      })));
      await run('show', 'm1');
      expect(out()).toContain('not merged: unsafe\\x1btext');
      // eslint-disable-next-line no-control-regex
      expect(out()).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
    });

    it('prints no checkpoint section when there are no checkpoints', async () => {
      (projectMissionsControllerGet as jest.Mock).mockResolvedValue(ok(detail()));
      await run('show', 'm1');
      expect(out()).not.toContain('Checkpoints');
    });

    it('--json preserves the API checkpoints unchanged', async () => {
      const checkpoints = [checkpoint({ findings: [{ severity: 'major', source: 'review', text: 'raw' }] })];
      (projectMissionsControllerGet as jest.Mock).mockResolvedValue(ok(detail({ checkpoints })));
      await run('show', 'm1', '--json');
      expect(JSON.parse(out()).checkpoints).toEqual(checkpoints);
    });

    it('prints what a person needs without the web', async () => {
      (projectMissionsControllerGet as jest.Mock).mockResolvedValue(ok(full()));
      await run('show', 'm1');
      expect(projectMissionsControllerGet).toHaveBeenCalledWith({ path: { slug: 'web', id: 'm1' } });
      for (const text of [
        'PAUSED', 'refused by budget rule b1', 'mission/demo', 'acme/app', '$1.2500 of $5.0000', 'green', 'red', 'added the list page',
        'abcdef012345', '1234567890ab', 'it1', 'Which database?', 'koda fleet mission answer m1', 'Needs a person', 'it2',
        '.github/workflows/ci.yml', 'the page on a phone',
      ]) expect(out()).toContain(text);
      expect(out()).not.toContain('Already answered?');
      expect(exitSpy).toHaveBeenCalledWith(0);
    });

    it('prints the stop reason of a stopped mission and offers no answer', async () => {
      (projectMissionsControllerGet as jest.Mock).mockResolvedValue(ok(detail({
        state: 'STOPPED', stopReason: 'red_phases', phases: [phase()], items: [item()],
      })));
      await run('show', 'm1');
      expect(out()).toContain('Stop reason: red_phases');
      expect(out()).toContain('Which database?');
      expect(out()).not.toContain('koda fleet mission answer');
    });

    it.each([
      ['waiting_for_answers', true],
      [null, false],
    ])('a mission paused with reason %s offers the resume after the answer: %s', async (stopReason, offered) => {
      (projectMissionsControllerGet as jest.Mock).mockResolvedValue(ok(detail({
        state: 'PAUSED', stopReason, phases: [phase({ status: 'blocked' })], items: [item()],
      })));
      await run('show', 'm1');
      expect(out()).not.toContain('Stop reason');
      expect(out()).toContain('koda fleet mission answer m1');
      expect(out().includes('Pause reason: waiting_for_answers')).toBe(offered);
      expect(out().toLowerCase().includes('go on with: koda fleet mission resume m1')).toBe(offered);
    });

    it('still offers the resume once every question is answered', async () => {
      (projectMissionsControllerGet as jest.Mock).mockResolvedValue(ok(detail({
        state: 'PAUSED', stopReason: 'waiting_for_answers', phases: [phase({ status: 'blocked' })], items: [item({ answer: 'PostgreSQL' })],
      })));
      await run('show', 'm1');
      expect(out()).not.toContain('koda fleet mission answer');
      expect(out()).toContain('Go on with: koda fleet mission resume m1');
    });

    it('says where to approve a pending mission', async () => {
      (projectMissionsControllerGet as jest.Mock).mockResolvedValue(ok(detail({ state: 'PENDING', spentUsd: '0.0000' })));
      await run('show', 'm1');
      expect(out()).toContain('koda approval approve ap1');
    });

    it.each([
      ['not eligible', 'Reason: not eligible'],
      [null, 'Reason: none given'],
    ])('says the phase job is queued, with its reason %s', async (stateReason, line) => {
      (projectMissionsControllerGet as jest.Mock).mockResolvedValue(ok(detail({ phases: [phase({ outcome: null, status: null, summary: null, headSha: null })] })));
      (fleetJobsControllerGet as jest.Mock).mockResolvedValue(ok({ id: 'j1', state: 'QUEUED', stateReason }));
      await run('show', 'm1');
      expect(fleetJobsControllerGet).toHaveBeenCalledWith({ path: { slug: 'web', id: 'j1' } });
      expect(out()).toContain('job j1 is queued');
      expect(out()).toContain(line);
      expect(out()).toContain('koda fleet status');
    });

    it('says a running phase job is running', async () => {
      (projectMissionsControllerGet as jest.Mock).mockResolvedValue(ok(detail({ phases: [phase({ outcome: null })] })));
      (fleetJobsControllerGet as jest.Mock).mockResolvedValue(ok({ id: 'j1', state: 'RUNNING', stateReason: null }));
      await run('show', 'm1');
      expect(out()).toContain('job j1 is RUNNING');
      expect(out()).not.toContain('queued');
    });

    it('says a claimed phase has no job yet', async () => {
      (projectMissionsControllerGet as jest.Mock).mockResolvedValue(ok(detail({ phases: [phase({ outcome: null, jobId: null })] })));
      await run('show', 'm1');
      expect(out()).toContain('no job yet');
      expect(fleetJobsControllerGet).not.toHaveBeenCalled();
    });

    it('still prints the mission when the job cannot be read', async () => {
      (projectMissionsControllerGet as jest.Mock).mockResolvedValue(ok(detail({ phases: [phase({ outcome: null })] })));
      (fleetJobsControllerGet as jest.Mock).mockRejectedValue({ ret: 40003, message: 'no' });
      await run('show', 'm1');
      expect(out()).toContain('job j1 could not be read');
      expect(exitSpy).toHaveBeenCalledWith(0);
    });

    it('lets no control character of agent text reach the terminal', async () => {
      const bad = 'a\u001b[31mb\u0007c\u009bd\rz';
      (projectMissionsControllerGet as jest.Mock).mockResolvedValue(ok(detail({
        state: 'PAUSED', stopDetail: bad,
        phases: [phase({ summary: bad, unverified: [bad] })],
        items: [item({ text: bad }), item({ id: 'it2', kind: 'needs_person', text: `line one\n\t${bad}` })],
      })));
      await run('show', 'm1');
      // eslint-disable-next-line no-control-regex
      expect(out()).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
      expect(out()).toContain('a\\x1b[31mb\\x07c\\x9bd\\x0dz');
      expect(out()).toContain('line one\n');
    });

    it('--json prints the detail and asks for no job', async () => {
      (projectMissionsControllerGet as jest.Mock).mockResolvedValue(ok(full()));
      await run('show', 'm1', '--json');
      expect(JSON.parse(out()).phases).toHaveLength(2);
      expect(fleetJobsControllerGet).not.toHaveBeenCalled();
    });

    it('exits 4 for an unknown mission', async () => {
      (projectMissionsControllerGet as jest.Mock).mockRejectedValue({ ret: 404, message: 'Mission not found' });
      await run('show', 'nope');
      expect(err()).toContain('Mission not found: nope');
      expect(exitSpy).toHaveBeenCalledWith(4);
    });
  });

  describe.each([
    ['pause', projectMissionsControllerPause, 'PAUSED'],
    ['resume', projectMissionsControllerResume, 'RUNNING'],
    ['stop', projectMissionsControllerStop, 'STOPPED'],
  ] as const)('%s', (verb, call, state) => {
    it('steers the mission and prints its new state', async () => {
      (call as unknown as jest.Mock).mockResolvedValue(ok(mission({ state })));
      await run(verb, 'm1');
      expect(call).toHaveBeenCalledWith({ path: { slug: 'web', id: 'm1' } });
      expect(out()).toContain(`m1 is ${state}`);
      expect(exitSpy).toHaveBeenCalledWith(0);
    });

    it('--json prints the mission', async () => {
      (call as unknown as jest.Mock).mockResolvedValue(ok(mission({ state })));
      await run(verb, 'm1', '--json');
      expect(JSON.parse(out()).state).toBe(state);
    });

    it("prints the API's message and exits 1 for a refused state", async () => {
      (call as unknown as jest.Mock).mockRejectedValue({ ret: 409, message: 'The mission is COMPLETED; this action is not allowed' });
      await run(verb, 'm1');
      expect(err()).toContain('The mission is COMPLETED; this action is not allowed');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
  });

  describe('answer', () => {
    it('records the answer', async () => {
      (projectMissionsControllerAnswer as jest.Mock).mockResolvedValue(ok(item({ answer: 'PostgreSQL' })));
      await run('answer', 'm1', 'it1', '--text', 'PostgreSQL');
      expect(projectMissionsControllerAnswer).toHaveBeenCalledWith({ path: { slug: 'web', id: 'm1', itemId: 'it1' }, body: { answer: 'PostgreSQL' } });
      expect(out()).toContain('it1');
      expect(exitSpy).toHaveBeenCalledWith(0);
    });

    it('--json prints the item', async () => {
      (projectMissionsControllerAnswer as jest.Mock).mockResolvedValue(ok(item({ answer: 'PostgreSQL' })));
      await run('answer', 'm1', 'it1', '--text', 'PostgreSQL', '--json');
      expect(JSON.parse(out()).answer).toBe('PostgreSQL');
    });

    it("prints the API's message and exits 1 for an answered item", async () => {
      (projectMissionsControllerAnswer as jest.Mock).mockRejectedValue({ ret: 409, message: 'This item is already answered' });
      await run('answer', 'm1', 'it1', '--text', 'x');
      expect(err()).toContain('This item is already answered');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('tells an agent key that a person answers', async () => {
      (projectMissionsControllerAnswer as jest.Mock).mockRejectedValue({ ret: 40003, message: "Only a human can answer a mission's questions" });
      await run('answer', 'm1', 'it1', '--text', 'x');
      expect(err()).toContain('Only a human can answer');
      expect(err()).toContain('KODA_API_KEY=<token>');
      expect(exitSpy).toHaveBeenCalledWith(2);
    });
  });
});
