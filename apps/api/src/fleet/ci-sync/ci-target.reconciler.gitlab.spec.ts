/**
 * The reconciler with the real GitLab client over a GitLab that keeps its variables: koda never changes or
 * deletes a variable it did not write.
 */
import { Logger } from '@nestjs/common';
import { FakeForge, FakeReply, startFakeForge } from '../../../test/helpers/fake-forge';
import { FleetHttpClient } from '../git-broker/fleet-http-client';
import { GitLabAccessChecker } from '../git-broker/gitlab-access-checker';
import { CiSyncError } from './ci-forge';
import type { CiTarget } from './ci-target.domain';
import { GitLabCiVariablesClient } from './gitlab-ci-variables.client';
import { reconcilerWorld, type ReconcilerWorld, VALUE } from './test-helpers/reconciler-world';

// The fake forge listens on loopback over http, which the real host rule refuses.
vi.mock('../git-broker/gitlab-host', async (original) => ({
  ...(await original<typeof import('../git-broker/gitlab-host')>()),
  assertGitLabHostAllowed: async () => undefined,
}));

const VARIABLES = '/api/v4/projects/41/variables';
const ONE = `${VARIABLES}/DEPLOY_VALUE`;
const BY_HAND = 'sentinel-made-by-a-person';
const ROTATED = 'sentinel-value-rotated-0001';
/** What one request may take here, so a slow answer is a timeout without waiting for the real budget. */
const REQUEST_MS = 250;

/** A real client whose requests give up early. */
class ImpatientHttpClient extends FleetHttpClient {
  override request(...args: Parameters<FleetHttpClient['request']>) {
    const [method, url, headers, body] = args;
    return super.request(method, url, headers, body, { timeoutMs: REQUEST_MS });
  }
}

interface Variable {
  hidden: boolean;
  value: string;
}

describe('CiTargetReconciler on GitLab', () => {
  let forge: FakeForge;
  let client: GitLabCiVariablesClient;
  let world: ReconcilerWorld;
  let variables: Map<string, Variable>;
  /** False once the token may no longer see the project. */
  let visible: boolean;

  const gone: FakeReply = { status: 404 };
  const held = () => variables.get('DEPLOY_VALUE');
  const row = () => world.target() as CiTarget;
  const written = () => forge.requests.filter((r) => r.method === 'PUT' || r.method === 'DELETE').map((r) => r.method);
  const run = () => world.reconciler.reconcile('target-1');
  /** What comes next comes after a lease a run may have kept. */
  const leaseRunsOut = () => world.targets.rows.set('target-1', { ...row(), leaseUntil: null });
  const rotate = async (value = ROTATED) => {
    leaseRunsOut();
    await world.putSecret(value);
    world.change({});
    forge.requests.length = 0;
    await run();
  };
  const removeTarget = async () => {
    leaseRunsOut();
    world.change({ removing: true });
    forge.requests.length = 0;
    await run();
  };
  const addByHand = (hidden = false) => variables.set('DEPLOY_VALUE', { hidden, value: BY_HAND });

  /** A GitLab that does what it is asked; `hides` false stands for one older than hidden variables. */
  const gitlab = (hides = true) => {
    const route = (key: string, answer: (body: Record<string, unknown>) => FakeReply) =>
      forge.routes.set(key, (request) => (visible ? answer(request.body as Record<string, unknown>) : gone));
    route(`GET ${VARIABLES}`, () => ({ status: 200, body: [] }));
    route(`GET ${ONE}`, () => (held() ? { status: 200, body: { hidden: held()?.hidden } } : gone));
    route(`POST ${VARIABLES}`, (body) => {
      variables.set('DEPLOY_VALUE', { hidden: hides, value: body['value'] as string });
      return { status: 201, body: { hidden: hides } };
    });
    route(`PUT ${ONE}`, (body) => {
      variables.set('DEPLOY_VALUE', { hidden: held()?.hidden === true, value: body['value'] as string });
      return { status: 200 };
    });
    route(`DELETE ${ONE}`, () => (variables.delete('DEPLOY_VALUE') ? { status: 204 } : gone));
  };

  /** What the add route accepts as consent: a refused row that is not koda's. Then the push it queues. */
  const replaceIt = async () => {
    expect(row()).toMatchObject({ lastError: 'already_exists', managed: false });
    gitlab();
    leaseRunsOut();
    world.change({ replaceExisting: true });
    await run();
    expect(held()).toEqual({ hidden: true, value: ROTATED });
    expect(row()).toMatchObject({ lastError: null, managed: true, replaceExisting: false, syncedRevision: row().revision });
  };

  beforeAll(async () => {
    forge = await startFakeForge();
    const http = new ImpatientHttpClient({ httpTimeoutMs: REQUEST_MS });
    client = new GitLabCiVariablesClient(http, new GitLabAccessChecker(http));
  });
  afterAll(() => forge.close());
  beforeEach(async () => {
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
    forge.routes.clear();
    forge.requests.length = 0;
    variables = new Map();
    visible = true;
    world = reconcilerWorld({ gitlab: { client, apiBase: `${forge.url}/api/v4` } });
    await world.putSecret(VALUE);
    world.addTarget({ kind: 'GITLAB_PROJECT' });
    gitlab();
  });
  afterEach(() => vi.restoreAllMocks());

  describe('after a first write that left nothing behind', () => {
    /** A GitLab that cannot hide: the placeholder is taken back. */
    const failToHide = async () => {
      gitlab(false);
      await run();
      expect(row()).toMatchObject({ lastError: 'hiding_unsupported', managed: false });
      expect(held()).toBeUndefined();
      gitlab();
    };

    it('does not touch a variable a person then made by hand, on a rotation', async () => {
      await failToHide();
      addByHand();

      await rotate();

      expect(written()).toEqual([]);
      expect(held()).toEqual({ hidden: false, value: BY_HAND });
      await replaceIt();
    });

    it('leaves that variable when the target is removed with its copy', async () => {
      await failToHide();
      addByHand();

      await removeTarget();

      expect(written()).toEqual([]);
      expect(held()).toEqual({ hidden: false, value: BY_HAND });
      expect(world.target()).toBeNull();
    });

    it('gives the mark back when GitLab refuses the create', async () => {
      forge.routes.set(`POST ${VARIABLES}`, () => ({ status: 403 }));

      await run();

      expect(row()).toMatchObject({ lastError: 'permission_missing', managed: false });
      gitlab();
      addByHand(true);
      await rotate();
      expect(written()).toEqual([]);
      expect(held()).toEqual({ hidden: true, value: BY_HAND });
      await replaceIt();
    });

    it('gives the mark back when the lookup before the write times out', async () => {
      let lookups = 0;
      forge.routes.set(`GET ${ONE}`, () => (++lookups === 1 ? gone : { status: 404, delayMs: REQUEST_MS * 3 }));

      await expect(run()).rejects.toThrow(CiSyncError);

      expect(row()).toMatchObject({ lastError: 'provider_unreachable', managed: false });
      expect(written()).toEqual([]);
      gitlab();
      addByHand();
      await rotate();
      expect(written()).toEqual([]);
      await replaceIt();
    });
  });

  describe('after a write whose outcome is unknown', () => {
    it('keeps the mark when the create times out, and still leaves a visible variable alone', async () => {
      forge.routes.set(`POST ${VARIABLES}`, () => ({ status: 201, body: { hidden: true }, delayMs: REQUEST_MS * 3 }));

      await expect(run()).rejects.toThrow(CiSyncError);

      expect(row()).toMatchObject({ lastError: 'provider_unreachable', managed: true });
      gitlab();
      addByHand();
      await rotate();
      expect(written()).toEqual([]);
      expect(held()).toEqual({ hidden: false, value: BY_HAND });
      await replaceIt();
    });

    it('keeps the mark over a placeholder it could not delete', async () => {
      gitlab(false);
      forge.routes.set(`DELETE ${ONE}`, () => ({ status: 500 }));

      await run();

      expect(row()).toMatchObject({ lastError: 'hiding_unsupported', managed: true });
      gitlab();
      addByHand();
      await removeTarget();
      expect(written()).toEqual([]);
      expect(held()).toEqual({ hidden: false, value: BY_HAND });
      expect(world.target()).toBeNull();
    });
  });

  describe('a visible variable under a row koda marked', () => {
    beforeEach(async () => {
      await run();
      expect(row()).toMatchObject({ managed: true, syncedVersion: 1 });
      addByHand();
    });

    it('is not overwritten by a rotation, and can then be replaced', async () => {
      await rotate();

      expect(written()).toEqual([]);
      expect(held()).toEqual({ hidden: false, value: BY_HAND });
      await replaceIt();
    });

    it('is not deleted with the target', async () => {
      await removeTarget();

      expect(written()).toEqual([]);
      expect(held()).toEqual({ hidden: false, value: BY_HAND });
      expect(world.target()).toBeNull();
    });
  });

  describe('consent to replace', () => {
    /** A person's variable is there, koda said so, and they consented to it being replaced. */
    beforeEach(async () => {
      addByHand();
      await run();
      expect(row()).toMatchObject({ lastError: 'already_exists', managed: false });
      world.change({ replaceExisting: true });
      forge.requests.length = 0;
    });

    const expectLeftAloneByTheNextRotation = async () => {
      gitlab();
      addByHand();
      await rotate();
      expect(written()).toEqual([]);
      expect(held()).toEqual({ hidden: false, value: BY_HAND });
      expect(row()).toMatchObject({ lastError: 'already_exists', managed: false, replaceExisting: false });
    };

    it('is spent once the delete worked, though the create was refused', async () => {
      forge.routes.set(`POST ${VARIABLES}`, () => ({ status: 403 }));

      await run();

      expect(written()).toEqual(['DELETE']);
      expect(row()).toMatchObject({ lastError: 'permission_missing', managed: false, replaceExisting: false });
      await expectLeftAloneByTheNextRotation();
    });

    it('is spent once the delete was sent, though it timed out', async () => {
      forge.routes.set(`DELETE ${ONE}`, () => ({ status: 204, delayMs: REQUEST_MS * 3 }));

      await expect(run()).rejects.toThrow(CiSyncError);

      expect(row()).toMatchObject({ lastError: 'provider_unreachable', managed: true, replaceExisting: false });
      await expectLeftAloneByTheNextRotation();
    });

    it('is kept while the store is down, and the next run replaces', async () => {
      world.store.setFailure('locked');

      await expect(run()).rejects.toThrow(CiSyncError);

      expect(row()).toMatchObject({ lastError: 'store_unavailable', replaceExisting: true });
      expect(forge.requests).toEqual([]);
      world.store.setFailure(null);
      await run();
      expect(held()).toEqual({ hidden: true, value: VALUE });
      expect(row()).toMatchObject({ lastError: null, managed: true, replaceExisting: false });
    });

    it('is kept when the lookup before the delete times out', async () => {
      let lookups = 0;
      forge.routes.set(`GET ${ONE}`, () => (++lookups === 1
        ? { status: 200, body: { hidden: false } }
        : { status: 200, body: { hidden: false }, delayMs: REQUEST_MS * 3 }));

      await expect(run()).rejects.toThrow(CiSyncError);

      expect(written()).toEqual([]);
      expect(row()).toMatchObject({ lastError: 'provider_unreachable', managed: false, replaceExisting: true });
    });

    it('is spent by a run that lost its lease while it wrote', async () => {
      forge.routes.set(`DELETE ${ONE}`, () => {
        world.targets.rows.set('target-1', { ...row(), leaseUntil: new Date(Date.now() + 60_000) });
        return { status: 403 };
      });

      await expect(run()).rejects.toThrow('ci target lease was lost');

      expect(row()).toMatchObject({ replaceExisting: false, syncedVersion: null });
    });
  });

  it('keeps the row and reports the failure when the token can no longer see the project', async () => {
    await run();
    visible = false;
    await world.putSecret(VALUE, { version: 1, disabledAt: new Date() });
    world.change({});

    await run();

    expect(row()).toMatchObject({ lastError: 'destination_missing', managed: true, syncedVersion: null });

    world.secrets.clear();
    world.change({ secretId: null, removing: true });
    await run();

    expect(row()).toMatchObject({ lastError: 'destination_missing', managed: true, removing: true });
    expect(held()).toEqual({ hidden: true, value: VALUE });
    expect(world.activity.filter((entry) => entry.action === 'secret.sync_failed')).toHaveLength(2);
  });
});
