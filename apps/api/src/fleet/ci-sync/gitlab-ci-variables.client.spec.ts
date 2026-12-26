import { Logger } from '@nestjs/common';
import { FleetHttpClient } from '../git-broker/fleet-http-client';
import { GitLabAccessChecker } from '../git-broker/gitlab-access-checker';
import { RepoCheckException } from '../git-broker/repo-check.exception';
import { FakeForge, FakeReply, startFakeForge } from '../../../test/helpers/fake-forge';
import { CiSyncError } from './ci-forge';
import type { CiDestination } from './ci-target.domain';
import { GitLabCiVariablesClient } from './gitlab-ci-variables.client';

// The fake forge listens on loopback over http, which the real host rule refuses. `lateLookup` bypasses the spy
// because a spy handles the promises it returns, which would hide an unhandled rejection.
const { allowed, lateLookup } = vi.hoisted(() => ({
  allowed: vi.fn(),
  lateLookup: { current: undefined as undefined | (() => Promise<void>) },
}));
vi.mock('../git-broker/gitlab-host', () => ({
  assertGitLabHostAllowed: (host: string) => (lateLookup.current ? lateLookup.current() : allowed(host)),
}));

const VALUE = 'plain-value-$HOME-0123456789';
const TOKEN = 'sentinel-sync-token-one';
const VARIABLES = '/api/v4/projects/42/variables';
const ONE = `${VARIABLES}/DEPLOY_VALUE`;
const SCOPE = 'filter[environment_scope]=*';
const DUMMY = /^[0-9A-Za-z]{32}$/;

describe('GitLabCiVariablesClient', () => {
  let forge: FakeForge;
  let client: GitLabCiVariablesClient;
  let target: Extract<CiDestination, { kind: 'GITLAB_PROJECT' }>;
  let logged: unknown[];

  const soon = () => Date.now() + 5000;
  const reply = (route: string, answer: FakeReply) => forge.routes.set(route, () => answer);
  const calls = () => forge.requests.map((r) => `${r.method} ${r.path}`);
  const valueOf = (request: { body: unknown }) => (request.body as { value: string }).value;
  /** The methods of the requests that carried the real value. */
  const carriedValue = () => forge.requests.filter((r) => JSON.stringify(r).includes(VALUE)).map((r) => r.method);
  const caught = (promise: Promise<unknown>): Promise<CiSyncError> =>
    promise.then(() => { throw new Error('expected a failure'); }, (error: CiSyncError) => error);

  function variable(exists: boolean, hidden = true): void {
    reply(`GET ${ONE}`, exists ? { status: 200, body: { key: 'DEPLOY_VALUE', value: hidden ? null : VALUE, hidden } } : { status: 404 });
    reply(`POST ${VARIABLES}`, { status: 201, body: { key: 'DEPLOY_VALUE', value: null, hidden: true } });
    reply(`PUT ${ONE}`, { status: 200, body: { key: 'DEPLOY_VALUE', value: VALUE } });
    reply(`DELETE ${ONE}`, { status: 204 });
    reply(`GET ${VARIABLES}`, { status: 200, body: [] });
  }

  beforeAll(async () => {
    forge = await startFakeForge();
    const http = new FleetHttpClient({ httpTimeoutMs: 2000 });
    client = new GitLabCiVariablesClient(http, new GitLabAccessChecker(http));
  });
  afterAll(() => forge.close());
  beforeEach(() => {
    forge.routes.clear();
    forge.requests.length = 0;
    allowed.mockReset();
    lateLookup.current = undefined;
    target = { kind: 'GITLAB_PROJECT', apiBase: `${forge.url}/api/v4/`, projectId: 42, token: TOKEN, name: 'DEPLOY_VALUE', protected: true };
    logged = [];
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => { logged.push(args); });
    }
  });
  afterEach(() => vi.restoreAllMocks());

  it('answers whether the variable exists, with no updatedAt', async () => {
    variable(true);
    await expect(client.exists(target, soon())).resolves.toEqual({ exists: true, updatedAt: null });
    expect(forge.requests[0]).toMatchObject({ method: 'GET', path: ONE, query: SCOPE, headers: { 'private-token': TOKEN } });

    variable(false);
    await expect(client.exists(target, soon())).resolves.toEqual({ exists: false, updatedAt: null });
  });

  it.each([true, false])('creates a missing variable with a dummy, then writes the value (replace %s)', async (replace) => {
    variable(false);

    await expect(client.put(target, VALUE, { replace }, soon())).resolves.toEqual({ updatedAt: null });

    expect(calls()).toEqual([`GET ${ONE}`, `POST ${VARIABLES}`, `PUT ${ONE}`]);
    expect(forge.requests[1].body).toEqual({
      key: 'DEPLOY_VALUE', value: expect.stringMatching(DUMMY), masked_and_hidden: true, protected: true, raw: true,
      environment_scope: '*', variable_type: 'env_var',
    });
    expect(forge.requests[2]).toMatchObject({
      query: SCOPE, body: { value: VALUE, masked: true, protected: true, raw: true, variable_type: 'env_var' },
    });
    expect(carriedValue()).toEqual(['PUT']);
    expect(allowed).toHaveBeenCalledTimes(3);
    expect(allowed).toHaveBeenCalledWith(target.apiBase);
    expect(logged).toEqual([]);
  });

  it('updates an existing variable in place', async () => {
    variable(true);

    await expect(client.put(target, VALUE, { replace: false }, soon())).resolves.toEqual({ updatedAt: null });

    expect(calls()).toEqual([`GET ${ONE}`, `PUT ${ONE}`]);
    expect(forge.requests[1]).toMatchObject({
      query: SCOPE, body: { value: VALUE, masked: true, protected: true, raw: true, variable_type: 'env_var' },
    });
  });

  it('generates a new dummy for every create', async () => {
    variable(false);

    await client.put(target, VALUE, { replace: false }, soon());
    await client.put(target, VALUE, { replace: false }, soon());

    const dummies = forge.requests.filter((r) => r.method === 'POST').map(valueOf);
    expect(dummies).toHaveLength(2);
    expect(dummies[0]).not.toBe(dummies[1]);
  });

  describe('a 400 on the create', () => {
    /** The first lookup finds nothing; what the second finds is the case. */
    const thenFinds = (second: FakeReply) => {
      variable(false);
      reply(`POST ${VARIABLES}`, { status: 400, body: { message: 'refused' } });
      let lookups = 0;
      forge.routes.set(`GET ${ONE}`, () => (++lookups === 1 ? { status: 404 } : second));
    };

    it.each([true, false])('is already_exists when the name is taken by then (hidden %s)', async (hidden) => {
      thenFinds({ status: 200, body: { hidden } });

      const error = await caught(client.put(target, VALUE, { replace: false }, soon()));

      expect([error.failure, error.leftBehind, error.unsettled]).toEqual(['already_exists', false, false]);
      expect(calls()).toEqual([`GET ${ONE}`, `POST ${VARIABLES}`, `GET ${ONE}`]);
      expect(carriedValue()).toEqual([]);
    });

    it('is value_refused when the name is still free', async () => {
      thenFinds({ status: 404 });

      const error = await caught(client.put(target, VALUE, { replace: false }, soon()));

      expect([error.failure, error.leftBehind]).toEqual(['value_refused', false]);
    });

    it('is the failure of the second lookup, with nothing left behind, when that fails', async () => {
      thenFinds({ status: 500 });

      const error = await caught(client.put(target, VALUE, { replace: false }, soon()));

      expect([error.failure, error.leftBehind, error.unsettled]).toEqual(['provider_error', false, false]);
    });
  });

  it('deletes and creates again when replacing, so the variable ends hidden', async () => {
    variable(true);

    await client.put(target, VALUE, { replace: true }, soon());

    expect(calls()).toEqual([`GET ${ONE}`, `DELETE ${ONE}`, `POST ${VARIABLES}`, `PUT ${ONE}`]);
    expect(forge.requests[1].query).toBe(SCOPE);
    expect(carriedValue()).toEqual(['PUT']);
    expect(allowed).toHaveBeenCalledTimes(4);
  });

  it('takes a visible variable for somebody else\'s: without consent it changes nothing', async () => {
    variable(true, false);

    const error = await caught(client.put(target, VALUE, { replace: false }, soon()));

    expect([error.failure, error.leftBehind]).toEqual(['already_exists', false]);
    expect(calls()).toEqual([`GET ${ONE}`]);
  });

  it('replaces a visible variable with consent', async () => {
    variable(true, false);

    await client.put(target, VALUE, { replace: true }, soon());

    expect(calls()).toEqual([`GET ${ONE}`, `DELETE ${ONE}`, `POST ${VARIABLES}`, `PUT ${ONE}`]);
    expect(carriedValue()).toEqual(['PUT']);
  });

  it('treats a variable with no hidden field as visible', async () => {
    variable(true);
    reply(`GET ${ONE}`, { status: 200, body: { key: 'DEPLOY_VALUE', value: VALUE } });

    await expect(client.put(target, VALUE, { replace: false }, soon())).rejects.toMatchObject({ failure: 'already_exists' });

    expect(calls()).toEqual([`GET ${ONE}`]);
  });

  it.each([
    ['hidden false', { hidden: false }, { status: 204 }, 1],
    ['no hidden field', {}, { status: 204 }, 1],
    ['a clean-up that fails twice', { hidden: false }, { status: 500 }, 2],
  ] as const)('never sends the value to a GitLab that cannot hide: %s', async (_label, body, cleanUp, deletes) => {
    variable(false);
    reply(`POST ${VARIABLES}`, { status: 201, body });
    reply(`DELETE ${ONE}`, cleanUp);

    const error = await caught(client.put(target, VALUE, { replace: false }, soon()));

    expect(error.failure).toBe('hiding_unsupported');
    expect(calls()).toEqual([`GET ${ONE}`, `POST ${VARIABLES}`, ...Array<string>(deletes).fill(`DELETE ${ONE}`)]);
    expect(forge.requests[2].query).toBe(SCOPE);
    expect(carriedValue()).toEqual([]);
  });

  it('does not retry the clean-up once the deadline has passed', async () => {
    variable(false);
    reply(`POST ${VARIABLES}`, { status: 201, body: { hidden: false } });
    reply(`DELETE ${ONE}`, { status: 204, delayMs: 1500 });

    await expect(client.put(target, VALUE, { replace: false }, Date.now() + 300))
      .rejects.toMatchObject({ failure: 'hiding_unsupported' });

    expect(calls()).toEqual([`GET ${ONE}`, `POST ${VARIABLES}`, `DELETE ${ONE}`]);
  });

  it('leaves a visible placeholder it could not delete until a person consents to replace it', async () => {
    let left = false;
    forge.routes.set(`GET ${ONE}`, () => (left ? { status: 200, body: { value: VALUE, hidden: false } } : { status: 404 }));
    forge.routes.set(`POST ${VARIABLES}`, () => { left = true; return { status: 201, body: { hidden: false } }; });
    reply(`DELETE ${ONE}`, { status: 500 });
    await expect(client.put(target, VALUE, { replace: false }, soon())).rejects.toMatchObject({ failure: 'hiding_unsupported' });
    forge.requests.length = 0;
    reply(`DELETE ${ONE}`, { status: 204 });

    await expect(client.put(target, VALUE, { replace: false }, soon())).rejects.toMatchObject({ failure: 'already_exists' });
    expect(calls()).toEqual([`GET ${ONE}`]);

    forge.requests.length = 0;
    await expect(client.put(target, VALUE, { replace: true }, soon())).rejects.toMatchObject({ failure: 'hiding_unsupported' });
    expect(calls()).toEqual([`GET ${ONE}`, `DELETE ${ONE}`, `POST ${VARIABLES}`, `DELETE ${ONE}`]);
    expect(carriedValue()).toEqual([]);
  });

  it.each([
    [400, 'value_refused'],
    [403, 'permission_missing'],
    [500, 'provider_error'],
  ] as const)('keeps the hidden dummy when the value write answers %s, and the next put updates it', async (status, failure) => {
    let created = false;
    forge.routes.set(`GET ${ONE}`, () => (created ? { status: 200, body: { hidden: true } } : { status: 404 }));
    forge.routes.set(`POST ${VARIABLES}`, () => { created = true; return { status: 201, body: { hidden: true } }; });
    reply(`PUT ${ONE}`, { status, body: { message: VALUE } });

    const error = await caught(client.put(target, VALUE, { replace: false }, soon()));

    expect(error.failure).toBe(failure);
    expect(calls()).toEqual([`GET ${ONE}`, `POST ${VARIABLES}`, `PUT ${ONE}`]);
    const dummy = valueOf(forge.requests[1]);
    const seen = `${error.stack} ${JSON.stringify(error)} ${JSON.stringify(logged)}`;
    for (const hidden of [dummy, VALUE, TOKEN]) expect(seen).not.toContain(hidden);
    forge.requests.length = 0;
    reply(`PUT ${ONE}`, { status: 200 });

    await client.put(target, VALUE, { replace: false }, soon());

    expect(calls()).toEqual([`GET ${ONE}`, `PUT ${ONE}`]);
  });

  it.each([
    ['short', 'value_not_maskable'],
    ['x'.repeat(10_001), 'value_too_long'],
  ])('refuses a value GitLab cannot mask before any request (%#)', async (value, failure) => {
    await expect(client.put(target, value, { replace: false }, soon())).rejects.toMatchObject({ failure });
    expect(forge.requests).toEqual([]);
  });

  it.each([
    ['read 401', `GET ${ONE}`, { status: 401 }, 'token_invalid', false],
    ['read 403', `GET ${ONE}`, { status: 403 }, 'permission_missing', false],
    ['read 500', `GET ${ONE}`, { status: 500 }, 'provider_error', false],
    ['read 400', `GET ${ONE}`, { status: 400 }, 'provider_error', false],
    ['read redirect', `GET ${ONE}`, { status: 302, headers: { location: '/elsewhere' } }, 'provider_unreachable', false],
    ['read not JSON', `GET ${ONE}`, { status: 200, rawBody: VALUE }, 'provider_error', false],
    ['create 400', `POST ${VARIABLES}`, { status: 400, body: { message: VALUE } }, 'value_refused', false],
    ['create 404', `POST ${VARIABLES}`, { status: 404 }, 'destination_missing', false],
    ['update 400', `PUT ${ONE}`, { status: 400, body: { message: VALUE } }, 'value_refused', true],
    ['update 403', `PUT ${ONE}`, { status: 403, body: { message: TOKEN } }, 'permission_missing', true],
  ] as const)('%s', async (_label, route, answer, failure, exists) => {
    variable(exists);
    reply(route, answer);

    const error = await caught(client.put(target, VALUE, { replace: false }, soon()));

    expect(error).toBeInstanceOf(CiSyncError);
    expect(error.failure).toBe(failure);
    expect(error.message).toBe(failure);
    expect(error.cause).toBeUndefined();
    const seen = `${error.stack} ${JSON.stringify(error)} ${JSON.stringify(logged)}`;
    for (const hidden of [VALUE, TOKEN]) expect(seen).not.toContain(hidden);
  });

  it('does not create when the delete of a replaced variable fails', async () => {
    variable(true);
    reply(`DELETE ${ONE}`, { status: 403 });

    await expect(client.put(target, VALUE, { replace: true }, soon())).rejects.toMatchObject({ failure: 'permission_missing' });
    expect(calls()).toEqual([`GET ${ONE}`, `DELETE ${ONE}`]);
  });

  describe('remove', () => {
    const LIST = `GET ${VARIABLES}`;

    it('deletes a hidden variable', async () => {
      variable(true);

      await expect(client.remove(target, soon())).resolves.toBeUndefined();

      expect(calls()).toEqual([`GET ${ONE}`, `DELETE ${ONE}`]);
      expect(forge.requests[1].query).toBe(SCOPE);
    });

    it('leaves a variable that is not hidden alone, and counts it as removed', async () => {
      variable(true, false);

      await expect(client.remove(target, soon())).resolves.toBeUndefined();

      expect(calls()).toEqual([`GET ${ONE}`]);
    });

    it.each(['lookup', 'delete'] as const)('believes a 404 of the %s when the variables can still be listed', async (which) => {
      variable(which === 'delete');
      reply(`DELETE ${ONE}`, { status: 404 });

      await expect(client.remove(target, soon())).resolves.toBeUndefined();

      expect(forge.requests.at(-1)).toMatchObject({ method: 'GET', path: VARIABLES, query: 'per_page=1' });
    });

    it.each(['lookup', 'delete'] as const)('does not believe a 404 of the %s for a project the token cannot see', async (which) => {
      variable(which === 'delete');
      reply(`DELETE ${ONE}`, { status: 404 });

      for (const status of [404, 403]) {
        reply(LIST, { status });
        await expect(client.remove(target, soon())).rejects.toMatchObject({ failure: 'destination_missing' });
      }
      reply(LIST, { status: 500 });
      await expect(client.remove(target, soon())).rejects.toMatchObject({ failure: 'provider_error' });
    });

    it('fails a refused delete', async () => {
      variable(true);
      reply(`DELETE ${ONE}`, { status: 401 });

      await expect(client.remove(target, soon())).rejects.toMatchObject({ failure: 'token_invalid' });
    });
  });

  it('percent-encodes the variable name', async () => {
    await client.exists({ ...target, name: 'A/B?C' }, soon());

    expect(forge.requests[0].path).toBe(`${VARIABLES}/A%2FB%3FC`);
  });

  it.each(['.', '..'])('refuses the name "%s" before any request', async (name) => {
    await expect(client.remove({ ...target, name }, soon())).rejects.toMatchObject({ failure: 'destination_missing' });
    expect(forge.requests).toEqual([]);
  });

  it.each([
    ['gitlab_host_blocked', 'provider_error'],
    ['provider_unreachable', 'provider_unreachable'],
  ] as const)('sends nothing when the host check refuses with %s', async (reason, failure) => {
    allowed.mockRejectedValue(new RepoCheckException(reason));

    await expect(client.put(target, VALUE, { replace: false }, soon())).rejects.toMatchObject({ failure });
    expect(forge.requests).toEqual([]);
  });

  it('calls nothing once the deadline has passed', async () => {
    await expect(client.exists(target, Date.now())).rejects.toMatchObject({ failure: 'provider_unreachable' });
    expect(forge.requests).toEqual([]);
    expect(allowed).not.toHaveBeenCalled();
  });

  it('bounds a request by what is left of the deadline', async () => {
    variable(false);
    reply(`POST ${VARIABLES}`, { status: 201, body: { hidden: true }, delayMs: 1500 });
    const started = Date.now();

    await expect(client.put(target, VALUE, { replace: false }, started + 300))
      .rejects.toMatchObject({ failure: 'provider_unreachable' });

    expect(Date.now() - started).toBeLessThan(1200);
  });

  it('gives up on a host check that outlasts the deadline, and its late failure stays handled', async () => {
    lateLookup.current = () =>
      new Promise<void>((_resolve, reject) => setTimeout(() => reject(new Error('late lookup failure')), 400));
    const started = Date.now();

    await expect(client.put(target, VALUE, { replace: false }, started + 100))
      .rejects.toMatchObject({ failure: 'provider_unreachable' });

    expect(Date.now() - started).toBeLessThan(350);
    // Outlive the losing promise: left unhandled, its rejection fails the run.
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(forge.requests).toEqual([]);
  });

  it('leaves no timer behind after the host check', async () => {
    const stubbed = new GitLabCiVariablesClient({ request: vi.fn().mockResolvedValue({ status: 404 }) } as unknown as FleetHttpClient, {} as GitLabAccessChecker);
    vi.useFakeTimers();
    try {
      await stubbed.exists(target, Date.now() + 5000);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a GitHub destination', async () => {
    const github: CiDestination = { kind: 'GITHUB_REPO', installationId: 1n, owner: 'o', repo: 'r', environment: '', name: 'N' };

    await expect(client.exists(github, soon())).rejects.toMatchObject({ failure: 'provider_error' });
    expect(forge.requests).toEqual([]);
  });

  describe('what a failed put may have left behind', () => {
    type Answers = Record<string, FakeReply>;
    const LOOKUP = `GET ${ONE}`;
    const CREATE = `POST ${VARIABLES}`;
    const UPDATE = `PUT ${ONE}`;
    const DELETE = `DELETE ${ONE}`;
    const LIST = `GET ${VARIABLES}`;
    const LATE: FakeReply = { status: 201, body: { hidden: true }, delayMs: 800 };
    const VISIBLE_CREATE: FakeReply = { status: 201, body: { hidden: false } };

    it.each<[string, 'none' | 'hidden' | 'visible', boolean, Answers, string, boolean]>([
      ['the lookup refused', 'none', false, { [LOOKUP]: { status: 403 } }, 'permission_missing', false],
      ['the lookup failing', 'none', false, { [LOOKUP]: { status: 500 } }, 'provider_error', false],
      ['the lookup timing out', 'none', false, { [LOOKUP]: LATE }, 'provider_unreachable', false],
      ['a variable of somebody else', 'visible', false, {}, 'already_exists', false],
      ['the replacing delete refused', 'visible', true, { [DELETE]: { status: 403 } }, 'permission_missing', false],
      ['the replacing delete failing', 'visible', true, { [DELETE]: { status: 500 } }, 'provider_error', true],
      ['the replacing delete timing out', 'visible', true, { [DELETE]: LATE }, 'provider_unreachable', true],
      ['the replacing delete hiding the project', 'visible', true, { [DELETE]: { status: 404 }, [LIST]: { status: 404 } },
        'destination_missing', false],
      ['the create refused after a delete', 'visible', true, { [CREATE]: { status: 403 } }, 'permission_missing', false],
      ['the create refused with 400', 'none', false, { [CREATE]: { status: 400 } }, 'value_refused', false],
      ['the create refused with 403', 'none', false, { [CREATE]: { status: 403 } }, 'permission_missing', false],
      ['the create refused with 404', 'none', false, { [CREATE]: { status: 404 } }, 'destination_missing', false],
      ['the create answering 408', 'none', false, { [CREATE]: { status: 408 } }, 'provider_error', true],
      ['the create answering 500', 'none', false, { [CREATE]: { status: 500 } }, 'provider_error', true],
      ['the create timing out', 'none', false, { [CREATE]: LATE }, 'provider_unreachable', true],
      ['the create redirected', 'none', false, { [CREATE]: { status: 302, headers: { location: '/x' } } },
        'provider_unreachable', true],
      ['the create answering no JSON', 'none', false, { [CREATE]: { status: 201, rawBody: '<html>' } }, 'provider_error', true],
      ['a placeholder deleted again', 'none', false, { [CREATE]: VISIBLE_CREATE }, 'hiding_unsupported', false],
      ['a placeholder already gone', 'none', false, { [CREATE]: VISIBLE_CREATE, [DELETE]: { status: 404 } },
        'hiding_unsupported', false],
      ['a placeholder that could not be deleted', 'none', false, { [CREATE]: VISIBLE_CREATE, [DELETE]: { status: 403 } },
        'hiding_unsupported', true],
      ['a placeholder nobody can see', 'none', false,
        { [CREATE]: VISIBLE_CREATE, [DELETE]: { status: 404 }, [LIST]: { status: 404 } }, 'hiding_unsupported', true],
      ['the value refused after a hidden placeholder', 'none', false, { [UPDATE]: { status: 403 } }, 'permission_missing', true],
      ['the value refused with 400 after a hidden placeholder', 'none', false, { [UPDATE]: { status: 400 } },
        'value_refused', true],
      ['the update of a hidden variable refused with 400', 'hidden', false, { [UPDATE]: { status: 400 } },
        'value_refused', false],
      ['the update of a hidden variable refused', 'hidden', false, { [UPDATE]: { status: 403 } }, 'permission_missing', false],
      ['the update of a hidden variable failing', 'hidden', false, { [UPDATE]: { status: 500 } }, 'provider_error', true],
      ['the update of a hidden variable timing out', 'hidden', false, { [UPDATE]: LATE }, 'provider_unreachable', true],
    ])('%s', async (_label, there, replace, answers, failure, leftBehind) => {
      variable(there !== 'none', there === 'hidden');
      for (const [route, answer] of Object.entries(answers)) reply(route, answer);

      const error = await caught(client.put(target, VALUE, { replace }, Date.now() + 400));

      expect([error.failure, error.leftBehind]).toEqual([failure, leftBehind]);
    });

    it.each<[string, Answers, boolean]>([
      ['the lookup timing out', { [LOOKUP]: LATE }, false],
      ['the replacing delete refused', { [DELETE]: { status: 403 } }, true],
      ['the replacing delete timing out', { [DELETE]: LATE }, true],
      ['the create refused after the delete', { [CREATE]: { status: 403 } }, true],
    ])('says whether a write was sent: %s', async (_label, answers, writeSent) => {
      variable(true, false);
      for (const [route, answer] of Object.entries(answers)) reply(route, answer);

      const error = await caught(client.put(target, VALUE, { replace: true }, Date.now() + 400));

      expect(error.writeSent).toBe(writeSent);
    });

    it.each<[string, 'none' | 'hidden' | 'visible', Answers, boolean]>([
      ['the lookup timing out', 'none', { [LOOKUP]: LATE }, false],
      ['the lookup failing', 'none', { [LOOKUP]: { status: 500 } }, false],
      ['the create refused', 'none', { [CREATE]: { status: 403 } }, false],
      ['the create answering 408', 'none', { [CREATE]: { status: 408 } }, true],
      ['the create answering 500', 'none', { [CREATE]: { status: 500 } }, true],
      ['the create timing out', 'none', { [CREATE]: LATE }, true],
      ['the value refused after the placeholder', 'none', { [UPDATE]: { status: 403 } }, false],
      ['the value failing after the placeholder', 'none', { [UPDATE]: { status: 500 } }, true],
      ['the value timing out after the placeholder', 'none', { [UPDATE]: LATE }, true],
      ['the update timing out', 'hidden', { [UPDATE]: LATE }, true],
      ['the replacing delete refused', 'visible', { [DELETE]: { status: 403 } }, false],
      ['the replacing delete failing', 'visible', { [DELETE]: { status: 500 } }, true],
      ['a placeholder that could not be deleted', 'none', { [CREATE]: VISIBLE_CREATE, [DELETE]: { status: 403 } }, false],
      ['a placeholder delete failing', 'none', { [CREATE]: VISIBLE_CREATE, [DELETE]: { status: 500 } }, true],
    ])('says whether a write is still unanswered: %s', async (_label, there, answers, unsettled) => {
      variable(there !== 'none', there === 'hidden');
      for (const [route, answer] of Object.entries(answers)) reply(route, answer);

      const error = await caught(client.put(target, VALUE, { replace: true }, Date.now() + 400));

      expect(error.unsettled).toBe(unsettled);
    });

    it.each<[string, Answers, boolean]>([
      ['the lookup failing', { [LOOKUP]: { status: 500 } }, false],
      ['the delete refused', { [DELETE]: { status: 403 } }, false],
      ['the delete failing', { [DELETE]: { status: 500 } }, true],
      ['the delete timing out', { [DELETE]: LATE }, true],
    ])('says the same of a remove: %s', async (_label, answers, unsettled) => {
      variable(true);
      for (const [route, answer] of Object.entries(answers)) reply(route, answer);

      const error = await caught(client.remove(target, Date.now() + 400));

      expect(error.unsettled).toBe(unsettled);
    });

    it('is nothing for a value refused before any request, and for a spent deadline', async () => {
      variable(false);

      await expect(client.put(target, 'short', { replace: false }, soon())).rejects.toMatchObject({ leftBehind: false });
      await expect(client.put(target, VALUE, { replace: false }, Date.now())).rejects.toMatchObject({ leftBehind: false });
    });
  });

  describe('checkAccess', () => {
    const USER = '/api/v4/user';
    const SELF = '/api/v4/personal_access_tokens/self';
    const access = () => ({ apiBase: target.apiBase, projectId: 42, token: TOKEN });
    const healthy = (): void => {
      reply(`GET ${VARIABLES}`, { status: 200, body: [{ key: 'DEPLOY_VALUE', value: VALUE }] });
      reply(`GET ${USER}`, { status: 200, body: { id: 7, username: 'sync-bot' } });
      reply(`GET ${SELF}`, { status: 200, body: { scopes: ['api'], expires_at: '2027-05-01' } });
    };

    it('lists the variables with the token and answers its user and expiry', async () => {
      healthy();

      await expect(client.checkAccess(access(), soon()))
        .resolves.toEqual({ username: 'sync-bot', expiresAt: new Date('2027-05-01') });

      expect(forge.requests[0]).toMatchObject({ method: 'GET', path: VARIABLES, query: 'per_page=1', headers: { 'private-token': TOKEN } });
    });

    it.each([[401, 'token_invalid'], [403, 'permission_missing'], [404, 'destination_missing'], [500, 'provider_error']] as const)(
      'fails a listing answered %i as %s, without asking about the token',
      async (status, failure) => {
        reply(`GET ${VARIABLES}`, { status, body: { message: `refused ${TOKEN}` } });

        const error = await caught(client.checkAccess(access(), soon()));

        expect(error.failure).toBe(failure);
        expect(JSON.stringify([error.message, error, logged])).not.toContain(TOKEN);
        expect(forge.requests).toHaveLength(1);
      },
    );

    it.each([[['read_api']], [['read_api', 'read_repository']], [[]]])(
      'refuses a token whose scopes are %j, which lists variables but cannot write them',
      async (scopes) => {
        healthy();
        reply(`GET ${SELF}`, { status: 200, body: { scopes, expires_at: '2027-05-01' } });

        const error = await caught(client.checkAccess(access(), soon()));

        expect(error.failure).toBe('token_scope_missing');
        expect(JSON.stringify([error.message, error, logged])).not.toContain(TOKEN);
      },
    );

    it('accepts a token with the api scope among others', async () => {
      healthy();
      reply(`GET ${SELF}`, { status: 200, body: { scopes: ['read_api', 'api'], expires_at: null } });

      await expect(client.checkAccess(access(), soon())).resolves.toEqual({ username: 'sync-bot', expiresAt: null });
    });

    it('answers an empty user and no expiry when neither can be read', async () => {
      healthy();
      reply(`GET ${USER}`, { status: 403 });
      reply(`GET ${SELF}`, { status: 404 });

      await expect(client.checkAccess(access(), soon())).resolves.toEqual({ username: '', expiresAt: null });
    });

    it('keeps the user when only the expiry cannot be read in time', async () => {
      healthy();
      reply(`GET ${SELF}`, { status: 200, body: { scopes: ['api'] }, delayMs: 300 });

      await expect(client.checkAccess(access(), Date.now() + 150)).resolves.toEqual({ username: 'sync-bot', expiresAt: null });
    });

    it('sends nothing to a host the guard refuses', async () => {
      healthy();
      allowed.mockRejectedValue(new RepoCheckException('gitlab_host_blocked'));

      await expect(client.checkAccess(access(), soon())).rejects.toMatchObject({ failure: 'provider_error' });
      expect(forge.requests).toEqual([]);
    });
  });
});
