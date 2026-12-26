import { Logger } from '@nestjs/common';
import { outboxConfig } from '../../config/outbox.config';
import { CiSyncError } from './ci-forge';
import { CI_SYNC_BUDGET_MS, CI_SYNC_LEASE_MS, CI_SYNC_OUTBOX_RETRY_MS } from './ci-target.reconciler';
import type { CiCredential, CiSyncFailure, CiTarget } from './ci-target.domain';
import type { Secret } from '../secrets/secret.domain';
import {
  PUSHED_AT,
  reconcilerWorld,
  SYNC_TOKEN,
  VALUE,
  type ReconcilerWorld,
} from './test-helpers/reconciler-world';

/** A target whose copy is up to date. */
const SYNCED = { managed: true, syncedVersion: 1, syncedRevision: 1 } as const;
const LOST = 'ci target lease was lost';
/** What a row says about its copy while no write is confirmed. */
const UNCONFIRMED = { syncedVersion: null, syncedRevision: null, syncedAt: null, forgeUpdatedAt: null } as const;

describe('CiTargetReconciler', () => {
  let world: ReconcilerWorld;
  let logged: unknown[];

  const run = (id = 'target-1') => world.reconciler.reconcile(id);
  const secretRow = () => world.secrets.get('secret-1') as Secret;
  const targetRow = () => world.target() as CiTarget;
  const actions = () => world.activity.map((entry) => entry.action);
  const summaries = () => world.audit.map((entry) => entry.summary);
  const failureOf = async (promise: Promise<unknown>): Promise<CiSyncFailure> => {
    const error = await promise.then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(CiSyncError);
    return (error as CiSyncError).failure;
  };
  /** Nothing koda keeps or says may hold the value or the sync token. */
  const expectNoSentinel = () => {
    const kept = JSON.stringify([...world.targets.rows.values(), world.activity, world.audit, logged], (_key, v) =>
      typeof v === 'bigint' ? String(v) : v);
    expect(kept).not.toContain(VALUE);
    expect(kept).not.toContain(SYNC_TOKEN);
  };

  beforeEach(async () => {
    logged = [];
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => { logged.push(args); });
    }
    world = reconcilerWorld();
    await world.putSecret(VALUE);
  });
  afterEach(() => {
    expectNoSentinel();
    vi.restoreAllMocks();
  });

  describe('lease', () => {
    it('holds the target for 15 seconds while it works and gives it back', async () => {
      world.addTarget();
      const hold = world.github.holdNext('put');
      const before = Date.now();
      const running = run();
      await hold.entered;

      const until = world.target()?.leaseUntil?.getTime() ?? 0;
      expect(CI_SYNC_LEASE_MS).toBe(15_000);
      expect(until - before).toBeGreaterThanOrEqual(CI_SYNC_LEASE_MS);
      expect(until - Date.now()).toBeLessThanOrEqual(CI_SYNC_LEASE_MS);
      hold.release();
      await running;
      expect(world.target()?.leaseUntil).toBeNull();
    });

    it('throws and writes nothing while another holds the target', async () => {
      const held = world.addTarget({ leaseUntil: new Date(Date.now() + 10_000) });

      await expect(run()).rejects.toThrow('ci target is busy');

      expect(world.target()).toEqual(held);
      expect(world.github.calls).toEqual([]);
    });

    it('lets one of two concurrent runs work', async () => {
      world.addTarget();
      const hold = world.github.holdNext('put');
      const first = run();
      await hold.entered;

      await expect(run()).rejects.toThrow('ci target is busy');
      hold.release();
      await first;

      expect(world.github.ops()).toEqual(['exists', 'put']);
    });

    it('is given back after a failure', async () => {
      world.addTarget();
      world.github.failNext('put', new CiSyncError('provider_error', false));

      await failureOf(run());

      expect(world.target()?.leaseUntil).toBeNull();
    });

    it('is done for a target that is gone', async () => {
      await expect(run('missing')).resolves.toBeUndefined();
      expect(world.github.calls).toEqual([]);
    });
  });

  describe('push', () => {
    it('tries a permanent failure again when queued, though nothing changed', async () => {
      world.addTarget({ lastError: 'permission_missing', lastErrorAt: new Date(), failedRevision: 1 });

      await run();

      expect(world.github.ops()).toEqual(['exists', 'put']);
      expect(world.target()).toMatchObject({ lastError: null, syncedVersion: 1, revision: 1 });
    });

    it('writes a new copy and records the version', async () => {
      world.addTarget({ replaceExisting: true });
      const started = Date.now();

      await run();

      expect(world.github.ops()).toEqual(['exists', 'put']);
      expect(world.github.calls[1]).toMatchObject({
        value: VALUE,
        replace: true,
        target: {
          kind: 'GITHUB_REPO', installationId: 7n, owner: 'acme', repo: 'app', environment: '', name: 'DEPLOY_VALUE',
        },
      });
      expect(CI_SYNC_BUDGET_MS).toBe(8_000);
      expect(world.github.calls[1].deadline - started).toBeGreaterThanOrEqual(CI_SYNC_BUDGET_MS);
      expect(world.github.calls[1].deadline - Date.now()).toBeLessThanOrEqual(CI_SYNC_BUDGET_MS);
      expect(world.target()).toMatchObject({
        syncedVersion: 1, syncedRevision: 1, syncedAt: expect.any(Date), forgeUpdatedAt: PUSHED_AT, managed: true,
        replaceExisting: false, lastError: null, lastErrorAt: null, failedRevision: null,
      });
      expect(world.activity).toEqual([expect.objectContaining({
        actorType: 'SYSTEM', action: 'secret.synced', entityType: 'secret', entityId: 'secret-1',
        projectId: 'project-1',
        payload: { name: 'DEPLOY_VALUE', kind: 'GITHUB_REPO', repo: 'acme/app', environment: '', version: 1 },
      })]);
      expect(world.audit).toEqual([expect.objectContaining({
        key: 'system.secret.ci-sync', resourceType: 'secret-ci-target', resourceId: 'target-1',
        projectId: 'project-1',
      })]);
    });

    it('does nothing when the version is already there', async () => {
      world.addTarget({ ...SYNCED });

      await run();

      expect(world.github.calls).toEqual([]);
      expect(world.activity).toEqual([]);
      expect(world.audit).toEqual([]);
    });

    it('updates its own copy without asking whether it exists or replacing it', async () => {
      world.addTarget({ ...SYNCED, replaceExisting: true });
      await world.putSecret('the-second-value');

      await run();

      expect(world.github.ops()).toEqual(['put']);
      expect(world.github.calls[0]).toMatchObject({ value: 'the-second-value', replace: false });
      expect(world.target()).toMatchObject({ syncedVersion: 2 });
    });

    it('refuses to overwrite a copy it does not own', async () => {
      world.addTarget();
      world.github.copies.set('DEPLOY_VALUE', 'somebody-else');

      await expect(run()).resolves.toBeUndefined();

      expect(world.github.ops()).toEqual(['exists']);
      expect(world.target()).toMatchObject({ lastError: 'already_exists', managed: false, syncedVersion: null });
      expect(actions()).toEqual(['secret.sync_failed']);
    });

    it('never counts a copy that exists as synced', async () => {
      world.addTarget({ replaceExisting: true });
      world.github.copies.set('DEPLOY_VALUE', 'somebody-else');
      world.github.failNext('put', new CiSyncError('provider_error'));

      await failureOf(run());

      expect(world.target()).toMatchObject({ syncedVersion: null, replaceExisting: false });
      expect(actions()).toEqual(['secret.sync_failed']);
    });

    it('marks the copy as its own before the push', async () => {
      world.addTarget();
      const hold = world.github.holdNext('put');
      const running = run();
      await hold.entered;

      expect(world.target()).toMatchObject({ managed: true, syncedVersion: null });
      hold.release();
      await running;
    });

    it('updates its own copy after a crash right after the put, with no already_exists', async () => {
      world.addTarget();
      const push = world.github.put.bind(world.github);
      vi.spyOn(world.github, 'put').mockImplementationOnce(async (...args) => {
        await push(...args);
        throw new Error('the process died');
      });

      await failureOf(run());
      expect(world.target()).toMatchObject({ managed: true, syncedVersion: null });
      world.targets.rows.set('target-1', { ...targetRow(), leaseUntil: new Date(0) });
      await run();

      expect(world.github.ops()).toEqual(['exists', 'put', 'put']);
      expect(world.target()).toMatchObject({ syncedVersion: 1, lastError: null });
    });

    it('reads as not synced after a failed put, which may have left a placeholder', async () => {
      world.addTarget({ kind: 'GITLAB_PROJECT', ...SYNCED });
      await world.putSecret('the-second-value');
      world.gitlab.failNext('put', new CiSyncError('provider_unreachable'));

      await failureOf(run());

      expect(world.target()).toMatchObject({ syncedVersion: null, lastError: 'provider_unreachable' });
    });

    it('writes nothing to the forge when the row is gone before the push', async () => {
      world.addTarget();
      const exists = world.github.holdNext('exists');
      const running = run();
      await exists.entered;
      world.targets.rows.clear();
      exists.release();

      await running;

      expect(world.github.ops()).toEqual(['exists']);
    });
  });

  describe('a name that changes how CI jobs run', () => {
    const named = (patch: Partial<CiTarget> = {}) =>
      world.addTarget({ kind: 'GITLAB_PROJECT', name: 'NODE_OPTIONS', ...patch });

    it('is a permanent failure with no forge call and nothing written', async () => {
      named();

      await run();

      expect(world.gitlab.calls).toEqual([]);
      expect(targetRow()).toMatchObject({ lastError: 'name_reserved', managed: false, syncedRevision: null });
    });

    it('records the failure activity once over two runs', async () => {
      named();

      await run();
      await run();

      expect(actions()).toEqual(['secret.sync_failed']);
    });

    it('leaves a copy koda already wrote as it is', async () => {
      named({ ...SYNCED, revision: 2 });
      world.gitlab.copies.set('NODE_OPTIONS', 'an-earlier-value');

      await run();

      expect(world.gitlab.calls).toEqual([]);
      expect(targetRow()).toMatchObject({ lastError: 'name_reserved', ...SYNCED, revision: 2 });
      expect(world.gitlab.copies.get('NODE_OPTIONS')).toBe('an-earlier-value');
    });

    it('does not block a removal', async () => {
      named({ ...SYNCED, revision: 2, removing: true });
      world.gitlab.copies.set('NODE_OPTIONS', 'an-earlier-value');

      await run();

      expect(world.gitlab.ops()).toEqual(['remove']);
      expect(world.target()).toBeNull();
    });
  });

  describe('a repo whose project is deleted', () => {
    const deleteProjectOf = (id: string) => {
      const repo = world.repos.get(id);
      if (repo) world.repos.set(id, { ...repo, projectDeleted: true });
    };

    it('is a permanent failure before the store, the token or the forge is asked', async () => {
      world.addTarget({ kind: 'GITLAB_PROJECT', replaceExisting: true });
      deleteProjectOf('lab');
      const get = vi.spyOn(world.store, 'get');

      await run();
      await run();

      expect(get).not.toHaveBeenCalled();
      expect(world.syncTokens.resolve).not.toHaveBeenCalled();
      expect(world.gitlab.calls).toEqual([]);
      expect(targetRow()).toMatchObject({
        lastError: 'project_deleted', managed: false, replaceExisting: true, syncedRevision: null,
      });
      expect(actions()).toEqual(['secret.sync_failed']);
    });

    it('leaves what koda wrote earlier and the confirmed state as they are', async () => {
      world.addTarget({ ...SYNCED, revision: 2 });
      world.github.copies.set('DEPLOY_VALUE', 'an-earlier-value');
      deleteProjectOf('app');

      await run();

      expect(world.github.calls).toEqual([]);
      expect(targetRow()).toMatchObject({ lastError: 'project_deleted', ...SYNCED, revision: 2 });
      expect(world.github.copies.get('DEPLOY_VALUE')).toBe('an-earlier-value');
    });

    it('does not flag a copy that is up to date', async () => {
      world.addTarget({ ...SYNCED });
      deleteProjectOf('app');

      await run();

      expect(world.github.calls).toEqual([]);
      expect(targetRow()).toMatchObject({ lastError: null, ...SYNCED });
    });

    it('flags a copy that was still being retried when the project was deleted', async () => {
      world.addTarget();
      world.github.failNext('exists', new CiSyncError('provider_unreachable'));
      await failureOf(run());
      deleteProjectOf('app');
      world.github.calls.length = 0;

      await run();

      expect(world.github.calls).toEqual([]);
      expect(targetRow()).toMatchObject({ lastError: 'project_deleted' });
    });

    it.each([
      ['a removal', 'GITHUB_REPO', { removing: true }, {}],
      ['the withdrawal of a disabled secret', 'GITHUB_REPO', {}, { disabledAt: new Date() }],
      ['a removal on GitLab', 'GITLAB_PROJECT', { removing: true }, {}],
    ] as const)('does not block %s', async (_case, kind, row, secret) => {
      const gitlab = kind === 'GITLAB_PROJECT';
      const forge = gitlab ? world.gitlab : world.github;
      await world.putSecret(VALUE, secret);
      world.addTarget({ ...SYNCED, kind, revision: 2, lastError: 'project_deleted', ...row });
      forge.copies.set('DEPLOY_VALUE', VALUE);
      deleteProjectOf(gitlab ? 'lab' : 'app');

      await run();

      expect(forge.ops()).toEqual(['remove']);
      expect(forge.copies.size).toBe(0);
    });
  });

  describe('consent to replace', () => {
    it('is spent by a GitHub put that was sent and timed out', async () => {
      world.addTarget({ replaceExisting: true });
      world.github.copies.set('DEPLOY_VALUE', 'somebody-else');
      world.github.failNext('put', new CiSyncError('provider_unreachable'));

      await failureOf(run());

      expect(world.target()).toMatchObject({ lastError: 'provider_unreachable', replaceExisting: false });
    });

    it('is kept when the put failed before anything was sent', async () => {
      world.addTarget({ replaceExisting: true });
      world.github.failNext('put', new CiSyncError('provider_error', false, false));

      await failureOf(run());

      expect(world.target()).toMatchObject({ managed: false, replaceExisting: true });
    });

    it('goes with a copy that is withdrawn', async () => {
      world.addTarget({ ...SYNCED, replaceExisting: true });
      world.secrets.set('secret-1', { ...secretRow(), disabledAt: new Date() });

      await run();

      expect(world.github.ops()).toEqual(['remove']);
      expect(world.target()).toMatchObject({ managed: false, replaceExisting: false });
    });
  });

  describe('minor outcomes', () => {
    it.each(['permission_missing', 'destination_missing', 'token_invalid', 'provider_error'] as const)(
      'gives the mark back when the first put left nothing behind: %s',
      async (failure) => {
        world.addTarget();
        world.github.failNext('put', new CiSyncError(failure, false));

        await run().catch(() => undefined);

        expect(world.target()).toMatchObject({ managed: false, lastError: failure });
      },
    );

    it('keeps the mark of a copy an earlier run wrote', async () => {
      world.addTarget({ ...SYNCED, syncedRevision: null });
      world.github.failNext('put', new CiSyncError('permission_missing', false));

      await run();

      expect(world.target()).toMatchObject({ managed: true });
    });

    it('keeps the mark when the put may have left something behind', async () => {
      world.addTarget({ kind: 'GITLAB_PROJECT' });
      world.gitlab.failNext('put', new CiSyncError('permission_missing'));

      await run();

      expect(world.target()).toMatchObject({ managed: true, lastError: 'permission_missing' });
    });

    it('records no withdrawal when there was nothing to withdraw', async () => {
      world.addTarget({ lastError: 'already_exists', failedRevision: 1 });
      world.secrets.set('secret-1', { ...secretRow(), disabledAt: new Date() });

      await run();

      expect(world.github.calls).toEqual([]);
      expect(world.target()).toMatchObject({ lastError: null, lastErrorAt: null, failedRevision: null });
      expect(world.audit).toEqual([]);
    });
  });

  describe('unconfirmed writes', () => {
    const enable = () => world.secrets.set('secret-1', { ...secretRow(), disabledAt: null });
    const disable = () => world.secrets.set('secret-1', { ...secretRow(), disabledAt: new Date() });
    const expireLease = () => world.targets.rows.set('target-1', { ...targetRow(), leaseUntil: new Date(0) });
    const copy = () => world.github.copies.get('DEPLOY_VALUE');
    const upToDate = { syncedVersion: 1, syncedRevision: 1, managed: true, lastError: null };
    /** The forge takes the call and the run never hears of it again: the process died. */
    const crashAfter = (op: 'put' | 'remove') => {
      let reached: () => void = () => undefined;
      const done = new Promise<void>((resolve) => { reached = resolve; });
      const real = op === 'put' ? world.github.put.bind(world.github) : world.github.remove.bind(world.github);
      vi.spyOn(world.github, op).mockImplementationOnce(async (...args: unknown[]) => {
        await (real as (...a: unknown[]) => Promise<unknown>)(...args);
        reached();
        return new Promise<never>(() => undefined);
      });
      return done;
    };

    beforeEach(() => {
      world.github.copies.set('DEPLOY_VALUE', VALUE);
    });

    it.each(['put', 'remove'] as const)('reads as not synced while a %s is in flight', async (op) => {
      world.addTarget({ ...SYNCED, revision: 2, syncedAt: PUSHED_AT, forgeUpdatedAt: PUSHED_AT, removing: op === 'remove' });
      const hold = world.github.holdNext(op);
      const running = run();
      await hold.entered;

      expect(world.target()).toMatchObject({ ...UNCONFIRMED, managed: true });
      hold.release();
      await running;
    });

    it('brings the copy back after the secret is enabled again during the remove', async () => {
      world.addTarget(SYNCED);
      disable();
      const remove = world.github.holdNext('remove');
      const running = run();
      await remove.entered;
      enable();
      remove.release();

      await running;

      expect(world.github.ops()).toEqual(['remove', 'put']);
      expect(copy()).toBe(VALUE);
      expect(world.target()).toMatchObject(upToDate);
    });

    it('pushes again after a run that ended between the remove and the record, then an enable', async () => {
      world.addTarget(SYNCED);
      disable();
      await Promise.race([crashAfter('remove'), run()]);
      expect(copy()).toBeUndefined();
      enable();
      expireLease();

      await run();

      expect(copy()).toBe(VALUE);
      expect(world.target()).toMatchObject(upToDate);
    });

    it('pushes to its own copy after a process that died right after the put', async () => {
      world.github.copies.clear();
      world.addTarget();
      await Promise.race([crashAfter('put'), run()]);
      expect(world.target()).toMatchObject({ ...UNCONFIRMED, managed: true, lastError: null });
      expireLease();

      await run();

      expect(world.github.ops()).toEqual(['exists', 'put', 'put']);
      expect(copy()).toBe(VALUE);
      expect(world.target()).toMatchObject(upToDate);
    });

    /** A reads v1 and stalls in its put; its lease runs out, and B pushes and records v2. */
    const stalledBehindANewerRun = async () => {
      world.addTarget();
      world.github.copies.clear();
      const stalled = world.github.holdNext('put');
      const late = run();
      await stalled.entered;
      expireLease();
      await world.putSecret('the-second-value');
      world.change({});
      await run();
      expect(copy()).toBe('the-second-value');
      expect(world.target()).toMatchObject({ syncedVersion: 2, syncedRevision: 2 });
      return { stalled, late };
    };

    it('repairs the copy after a stalled run whose lease ran out writes last', async () => {
      const { stalled, late } = await stalledBehindANewerRun();
      stalled.release();

      await expect(late).rejects.toThrow(LOST);

      expect(copy()).toBe(VALUE);
      expect(world.target()).toMatchObject({ ...UNCONFIRMED, managed: true, lastError: null });
      await run();
      expect(copy()).toBe('the-second-value');
      expect(world.target()).toMatchObject({ syncedVersion: 2, syncedRevision: 2, managed: true, lastError: null });
    });

    it('puts no error over the newer run when the stalled write fails', async () => {
      const { stalled, late } = await stalledBehindANewerRun();
      world.github.failNext('put', new CiSyncError('provider_unreachable'));
      stalled.release();

      await expect(late).rejects.toThrow(LOST);

      expect(copy()).toBe('the-second-value');
      expect(world.target()).toMatchObject({
        ...UNCONFIRMED, managed: true, lastError: null, lastErrorAt: null, failedRevision: null,
      });
      expect(actions()).toEqual(['secret.synced']);
      await run();
      expect(world.target()).toMatchObject({ syncedVersion: 2, syncedRevision: 2 });
    });

    it('takes back a late copy that lands after a newer run withdrew it', async () => {
      world.addTarget();
      world.github.copies.clear();
      const stalled = world.github.holdNext('put');
      const late = run();
      await stalled.entered;
      expireLease();
      disable();
      world.change({});
      await run();
      expect(world.target()).toMatchObject({ managed: false });
      stalled.release();

      await expect(late).rejects.toThrow(LOST);
      await run();

      expect(copy()).toBeUndefined();
      expect(world.target()).toMatchObject({ ...UNCONFIRMED, managed: false, lastError: null });
    });

    /** A stalls in its put while the secret is disabled and B withdraws the copy. */
    const stalledBehindAWithdrawal = async () => {
      world.addTarget();
      world.github.copies.clear();
      const push = world.github.put.bind(world.github);
      let release: () => void = () => undefined;
      let entered: () => void = () => undefined;
      const reached = new Promise<void>((resolve) => { entered = resolve; });
      const held = new Promise<void>((resolve) => { release = resolve; });
      return {
        start: async (outcome: (land: () => Promise<unknown>) => Promise<never>) => {
          vi.spyOn(world.github, 'put').mockImplementationOnce(async (...args) => {
            entered();
            await held;
            return outcome(() => push(...args));
          });
          const late = run();
          await reached;
          expireLease();
          disable();
          world.change({});
          await run();
          expect(world.target()).toMatchObject({ managed: false });
          return { late, release };
        },
      };
    };

    it('removes a copy whose put timed out after a newer run had withdrawn it', async () => {
      const { start } = await stalledBehindAWithdrawal();
      const { late, release } = await start(async (land) => {
        await land();
        throw new CiSyncError('provider_unreachable');
      });
      release();

      await expect(late).rejects.toThrow(LOST);
      expect(copy()).toBe(VALUE);
      expect(world.target()).toMatchObject({ ...UNCONFIRMED, managed: true, lastError: null });
      await run();

      expect(copy()).toBeUndefined();
      expect(world.target()).toMatchObject({ ...UNCONFIRMED, managed: false, lastError: null });
    });

    it('claims nothing after a late put that GitHub definitely refused', async () => {
      const { start } = await stalledBehindAWithdrawal();
      const { late, release } = await start(async () => { throw new CiSyncError('permission_missing', false); });
      release();

      await expect(late).rejects.toThrow(LOST);

      expect(copy()).toBeUndefined();
      expect(world.target()).toMatchObject({ managed: false, lastError: null });
    });

    it('claims nothing after a late remove that failed', async () => {
      world.addTarget(SYNCED);
      disable();
      const remove = world.github.holdNext('remove');
      const late = run();
      await remove.entered;
      expireLease();
      await run();
      world.github.failNext('remove', new CiSyncError('provider_unreachable'));
      remove.release();

      await expect(late).rejects.toThrow(LOST);

      expect(copy()).toBeUndefined();
      expect(world.target()).toMatchObject({ ...UNCONFIRMED, managed: false, lastError: null });
    });

    it('pushes again for a revision raised with the same secret version', async () => {
      world.addTarget({ kind: 'GITLAB_PROJECT', ...SYNCED });
      world.change({ protected: true });

      await run();

      expect(world.gitlab.calls).toEqual([expect.objectContaining({ op: 'put', value: VALUE })]);
      expect(world.gitlab.calls[0].target).toMatchObject({ protected: true });
      expect(world.gitlab.copies.get('DEPLOY_VALUE')).toBe(VALUE);
      expect(world.target()).toMatchObject({ syncedVersion: 1, syncedRevision: 2 });
    });

    it('announces the same failure again for a new revision', async () => {
      world.addTarget();
      world.store.setFailure('locked');
      await failureOf(run());
      world.change({});

      await failureOf(run());

      expect(actions()).toEqual(['secret.sync_failed', 'secret.sync_failed']);
      expect(world.target()).toMatchObject({ failedRevision: 2 });
    });
  });

  describe('a lost lease', () => {
    /** Another run claims the target, as it may once this one's lease has passed. */
    const takeLease = () =>
      world.targets.rows.set('target-1', { ...targetRow(), leaseUntil: new Date(Date.now() + 60_000) });

    it('writes nothing to the forge when the lease is gone before the put', async () => {
      world.addTarget();
      const exists = world.github.holdNext('exists');
      const running = run();
      await exists.entered;
      takeLease();
      const taken = targetRow();
      exists.release();

      await expect(running).rejects.toThrow(LOST);

      expect(world.github.ops()).toEqual(['exists']);
      expect(world.github.copies.size).toBe(0);
      expect(world.target()).toEqual(taken);
      expect(world.audit).toEqual([]);
    });

    it('removes nothing when the lease is gone before the remove', async () => {
      world.addTarget({ ...SYNCED, kind: 'GITLAB_PROJECT', removing: true });
      world.gitlab.copies.set('DEPLOY_VALUE', VALUE);
      world.syncTokens.resolve.mockImplementationOnce(async () => {
        takeLease();
        return { token: SYNC_TOKEN, storeKey: 'sync-key-1' };
      });

      await expect(run()).rejects.toThrow(LOST);

      expect(world.gitlab.calls).toEqual([]);
      expect(world.gitlab.copies.get('DEPLOY_VALUE')).toBe(VALUE);
      expect(world.target()).toMatchObject({ syncedVersion: 1, syncedRevision: 1 });
    });

    it.each(['put', 'remove'] as const)('leaves a row to be worked again when the lease goes during a %s', async (op) => {
      world.addTarget({ removing: op === 'remove', managed: op === 'remove' });
      const hold = world.github.holdNext(op);
      const running = run();
      await hold.entered;
      takeLease();
      hold.release();

      await expect(running).rejects.toThrow(LOST);

      expect(world.target()).toMatchObject({ ...UNCONFIRMED, managed: true, lastError: null });
      expect(world.audit).toEqual([]);
      world.targets.rows.set('target-1', { ...targetRow(), leaseUntil: null });
      await run();
      expect(world.github.ops().filter((name) => name === op)).toHaveLength(2);
      if (op === 'put') expect(world.target()).toMatchObject({ syncedVersion: 1, syncedRevision: 1 });
      else expect(world.target()).toBeNull();
    });
  });

  describe('value', () => {
    it.each(['locked', 'unreachable', 'denied'] as const)('is store_unavailable when the store is %s', async (mode) => {
      world.addTarget();
      world.store.setFailure(mode);

      expect(await failureOf(run())).toBe('store_unavailable');

      expect(world.github.calls).toEqual([]);
      expect(world.target()).toMatchObject({ lastError: 'store_unavailable', lastErrorAt: expect.any(Date) });
    });

    it('is store_unavailable for a store that is not configured', async () => {
      await world.putSecret('other', { storeId: 'elsewhere' });
      world.addTarget();

      expect(await failureOf(run())).toBe('store_unavailable');
    });

    it('is store_unavailable for a value that is not there', async () => {
      world.addTarget();
      vi.spyOn(world.store, 'get').mockResolvedValue(null);

      expect(await failureOf(run())).toBe('store_unavailable');
      expect(world.github.calls).toEqual([]);
    });

    it('reads the new row when the secret moved on between the row and the value', async () => {
      world.addTarget();
      const get = world.store.get.bind(world.store);
      vi.spyOn(world.store, 'get').mockImplementationOnce(async () => {
        await world.putSecret('the-second-value');
        return null;
      }).mockImplementation(get);

      await run();

      expect(world.github.calls.at(-1)).toMatchObject({ value: 'the-second-value' });
      expect(world.target()).toMatchObject({ syncedVersion: 2 });
    });

    it('never pushes the new row of a secret that has been disabled meanwhile', async () => {
      world.addTarget();
      vi.spyOn(world.store, 'get').mockImplementationOnce(async () => {
        await world.putSecret('the-second-value', { disabledAt: new Date() });
        return null;
      });

      expect(await failureOf(run())).toBe('store_unavailable');
      expect(world.github.calls).toEqual([]);
    });

    it('gives up on a store that does not answer within the budget', async () => {
      world.addTarget();
      vi.useFakeTimers();
      try {
        vi.spyOn(world.store, 'get').mockReturnValue(new Promise<string>(() => undefined));
        const failed = failureOf(run());
        await vi.advanceTimersByTimeAsync(CI_SYNC_BUDGET_MS);
        expect(await failed).toBe('store_unavailable');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('GitLab', () => {
    const gitlabTarget = () => world.addTarget({ kind: 'GITLAB_PROJECT', protected: true });

    it('writes with the sync token to the connected project', async () => {
      gitlabTarget();

      await run();

      expect(world.gitlab.calls.at(-1)?.target).toEqual({
        kind: 'GITLAB_PROJECT', apiBase: 'https://gitlab.example.com/api/v4', projectId: 41, token: SYNC_TOKEN,
        name: 'DEPLOY_VALUE', protected: true,
      });
      expect(world.target()).toMatchObject({ syncedVersion: 1, forgeUpdatedAt: null });
    });

    it('is token_missing without a GitLab connection', async () => {
      gitlabTarget();
      world.connected.clear();

      await expect(run()).resolves.toBeUndefined();

      expect(world.gitlab.calls).toEqual([]);
      expect(world.target()).toMatchObject({ lastError: 'token_missing' });
    });

    it('is token_missing without a sync token', async () => {
      gitlabTarget();
      world.targets.credentials.clear();

      await run();

      expect(world.gitlab.calls).toEqual([]);
      expect(world.target()).toMatchObject({ lastError: 'token_missing' });
    });

    it('is token_invalid without a forge call for a token already marked invalid', async () => {
      gitlabTarget();
      const credential = world.targets.credentials.get('lab');
      world.targets.credentials.set('lab', { ...(credential as CiCredential), invalidAt: new Date() });

      await run();

      expect(world.gitlab.calls).toEqual([]);
      expect(world.syncTokens.resolve).not.toHaveBeenCalled();
      expect(world.target()).toMatchObject({ lastError: 'token_invalid' });
    });

    it('marks the token it used when GitLab refuses it', async () => {
      gitlabTarget();
      world.gitlab.failNext('exists', new CiSyncError('token_invalid'));

      await expect(run()).resolves.toBeUndefined();

      expect(world.syncTokens.markInvalid).toHaveBeenCalledWith('lab', 'sync-key-1');
      expect(world.target()).toMatchObject({ lastError: 'token_invalid' });
    });

    it('keeps the older copy of a rotation to a value it cannot mask, and does not read as synced', async () => {
      gitlabTarget();
      await run();
      const calls = world.gitlab.calls.length;
      await world.putSecret('short');
      world.change({ revision: 2 });

      await run();

      expect(world.gitlab.calls).toHaveLength(calls);
      expect(world.gitlab.copies.get('DEPLOY_VALUE')).toBe(VALUE);
      expect(world.target()).toMatchObject({
        lastError: 'value_not_maskable', failedRevision: 2, revision: 2, syncedRevision: 1, managed: true,
      });
    });

    it.each(['short', 'has a space in it'])('asks GitLab nothing for a value it cannot mask: %s', async (value) => {
      await world.putSecret(value);
      gitlabTarget();
      world.gitlab.copies.set('DEPLOY_VALUE', 'somebody-else');
      world.change({ replaceExisting: true });

      await run();

      expect(world.gitlab.calls).toEqual([]);
      expect(world.target()).toMatchObject({ lastError: 'value_not_maskable', managed: false });
    });
  });

  describe('a value GitHub cannot take', () => {
    it('asks GitHub nothing and claims no copy', async () => {
      await world.putSecret('\u00e9'.repeat(24 * 1024 + 1));
      world.addTarget();

      await run();

      expect(world.github.calls).toEqual([]);
      expect(world.target()).toMatchObject({ lastError: 'value_too_long', managed: false });
    });
  });

  describe('absent', () => {
    it('removes its copy and deletes a target being removed', async () => {
      world.addTarget({ ...SYNCED, removing: true });
      world.github.copies.set('DEPLOY_VALUE', VALUE);

      await run();

      expect(world.github.ops()).toEqual(['remove']);
      expect(world.target()).toBeNull();
      expect(world.audit).toHaveLength(1);
      expect(world.activity).toEqual([]);
    });

    it('treats a target with no secret as being removed', async () => {
      world.addTarget({ ...SYNCED, secretId: null });

      await run();

      expect(world.github.ops()).toEqual(['remove']);
      expect(world.target()).toBeNull();
    });

    it('never deletes a copy it does not own', async () => {
      world.addTarget({ removing: true });
      world.github.copies.set('DEPLOY_VALUE', 'somebody-else');

      await run();

      expect(world.github.calls).toEqual([]);
      expect(world.target()).toBeNull();
    });

    it.each([
      ['disabled', { disabledAt: new Date() }],
      ['no longer delivered to CI', { deliveries: [] }],
      ['not a standard secret', { level: 'LOW' as const }],
    ])('withdraws the copy of a secret that is %s and keeps the target', async (_label, patch) => {
      world.addTarget({ ...SYNCED, forgeUpdatedAt: PUSHED_AT, syncedAt: PUSHED_AT });
      world.secrets.set('secret-1', { ...secretRow(), ...patch });

      await run();

      expect(world.github.ops()).toEqual(['remove']);
      expect(world.target()).toMatchObject({
        managed: false, syncedVersion: null, syncedAt: null, forgeUpdatedAt: null, lastError: null,
      });
    });

    it('does nothing for a target already withdrawn', async () => {
      world.addTarget();
      world.secrets.set('secret-1', { ...secretRow(), disabledAt: new Date() });

      await run();

      expect(world.github.calls).toEqual([]);
      expect(world.audit).toEqual([]);
    });

    it('keeps a target being removed when the forge cannot remove the copy', async () => {
      world.addTarget({ ...SYNCED, removing: true });
      world.github.failNext('remove', new CiSyncError('permission_missing'));

      await expect(run()).resolves.toBeUndefined();

      expect(world.target()).toMatchObject({ ...UNCONFIRMED, lastError: 'permission_missing', removing: true });
      expect(actions()).toEqual(['secret.sync_failed']);
    });
  });

  describe('failures', () => {
    it.each(['store_unavailable', 'provider_unreachable', 'provider_error'] as const)(
      'throws the temporary %s so the outbox retries',
      async (failure) => {
        world.addTarget();
        world.github.failNext('put', new CiSyncError(failure));

        expect(await failureOf(run())).toBe(failure);
        expect(world.target()).toMatchObject({ lastError: failure });
      },
    );

    it.each([
      'permission_missing', 'token_invalid', 'destination_missing', 'value_too_long', 'hiding_unsupported',
    ] as const)('keeps the permanent %s and does not throw', async (failure) => {
      world.addTarget();
      world.github.failNext('put', new CiSyncError(failure));

      await expect(run()).resolves.toBeUndefined();
      expect(world.target()).toMatchObject({ lastError: failure });
    });

    it('records any other error as provider_error and says only its name', async () => {
      world.addTarget();
      world.github.failNext('put', new TypeError(`refused ${VALUE}`));

      expect(await failureOf(run())).toBe('provider_error');

      expect(world.target()).toMatchObject({ lastError: 'provider_error' });
      expect(JSON.stringify(logged)).toContain('TypeError');
      expect(JSON.stringify(logged)).toContain('target-1');
    });

    it('lets no message out when the failure is in a row read', async () => {
      world.addTarget();
      vi.spyOn(world.targets, 'findById').mockRejectedValue(new Error(`row ${VALUE}`));

      expect(await failureOf(run())).toBe('provider_error');
    });

    it('announces a failure once, and refreshes its time on every retry', async () => {
      world.addTarget();
      world.store.setFailure('locked');
      await failureOf(run());
      const first = new Date('2021-01-01T00:00:00.000Z');
      world.targets.rows.set('target-1', { ...targetRow(), lastErrorAt: first });

      await failureOf(run());

      expect(world.target()?.lastErrorAt?.getTime()).toBeGreaterThan(first.getTime());
      expect(actions()).toEqual(['secret.sync_failed']);
      expect(world.activity[0].payload).toEqual({
        name: 'DEPLOY_VALUE', kind: 'GITHUB_REPO', repo: 'acme/app', environment: '', version: 1,
        failure: 'store_unavailable',
      });
      expect(summaries()).toHaveLength(1);
    });

    it('announces again when the failure changes', async () => {
      world.addTarget();
      world.store.setFailure('locked');
      await failureOf(run());
      world.store.setFailure(null);
      world.github.failNext('put', new CiSyncError('provider_error'));

      await failureOf(run());

      expect(actions()).toEqual(['secret.sync_failed', 'secret.sync_failed']);
    });

    it('announces again when a new version fails the same way', async () => {
      world.addTarget();
      world.store.setFailure('locked');
      await failureOf(run());
      world.store.setFailure(null);
      await world.putSecret('the-second-value');
      world.change({});
      world.store.setFailure('locked');

      await failureOf(run());

      expect(world.activity.map((entry) => (entry.payload as { version: number }).version)).toEqual([1, 2]);
    });
  });

  describe('how long the outbox keeps trying', () => {
    const failingFor = (ms: number) => world.addTarget({
      lastError: 'provider_unreachable', lastErrorAt: new Date(0), failedRevision: 1,
      failingSince: new Date(Date.now() - ms),
    });

    it('is 2 minutes', () => {
      expect(CI_SYNC_OUTBOX_RETRY_MS).toBe(2 * 60_000);
    });

    it.each(['store_unavailable', 'provider_unreachable', 'provider_error'] as const)(
      'throws %s while the target has failed for less than that',
      async (failure) => {
        failingFor(CI_SYNC_OUTBOX_RETRY_MS - 5_000);
        world.github.failNext('put', new CiSyncError(failure));

        expect(await failureOf(run())).toBe(failure);
      },
    );

    it.each(['store_unavailable', 'provider_unreachable', 'provider_error'] as const)(
      'records %s and returns once it has failed for longer, leaving it to the sweep',
      async (failure) => {
        failingFor(CI_SYNC_OUTBOX_RETRY_MS + 1_000);
        world.github.failNext('put', new CiSyncError(failure, false));

        await expect(run()).resolves.toBeUndefined();

        expect(targetRow()).toMatchObject({ lastError: failure, leaseUntil: null });
        expect(targetRow().lastErrorAt?.getTime()).toBeGreaterThan(0);
      },
    );

    it('still throws a lost lease, however long the copy has been failing', async () => {
      failingFor(CI_SYNC_OUTBOX_RETRY_MS * 5);
      const exists = world.github.holdNext('exists');
      const running = run();
      await exists.entered;
      world.targets.rows.set('target-1', { ...targetRow(), leaseUntil: new Date(Date.now() + 60_000) });
      exists.release();

      await expect(running).rejects.toThrow(LOST);
    });
  });

  describe('changes while the forge is called', () => {
    it('pushes the new value after a rotation between the put and the record', async () => {
      world.addTarget();
      const put = world.github.holdNext('put');
      const running = run();
      await put.entered;
      await world.putSecret('the-second-value');
      put.release();

      await running;

      expect(world.github.copies.get('DEPLOY_VALUE')).toBe('the-second-value');
      expect(world.target()).toMatchObject({ syncedVersion: 2, replaceExisting: false });
      expect(world.activity.map((entry) => (entry.payload as { version: number }).version)).toEqual([2]);
    });

    it('takes the copy back after a removal between the put and the record', async () => {
      world.addTarget();
      const put = world.github.holdNext('put');
      const running = run();
      await put.entered;
      world.change({ removing: true });
      // The removal's own event cannot work beside this one.
      await expect(run()).rejects.toThrow('ci target is busy');
      put.release();

      await running;

      expect(world.github.ops()).toEqual(['exists', 'put', 'remove']);
      expect(world.github.copies.size).toBe(0);
      expect(world.target()).toBeNull();
      expect(actions()).toEqual([]);
    });

    it.each(['exists', 'put'] as const)('ends with the copy gone after a removal during the %s', async (op) => {
      world.addTarget();
      const hold = world.github.holdNext(op);
      const running = run();
      await hold.entered;
      world.change({ removing: true });
      hold.release();

      await running;

      // Withdrawn before the write started, nothing is sent; during it, the write is taken back.
      expect(world.github.ops()).toEqual(op === 'exists' ? ['exists'] : ['exists', 'put', 'remove']);
      expect(world.github.copies.size).toBe(0);
      expect(world.target()).toBeNull();
    });

    it('takes the copy back after a removal while a consented replacement is being written', async () => {
      world.addTarget({ lastError: 'already_exists', failedRevision: 1, replaceExisting: true });
      world.github.copies.set('DEPLOY_VALUE', 'somebody-else');
      const put = world.github.holdNext('put');
      const running = run();
      await put.entered;
      world.change({ removing: true });
      put.release();

      await running;

      expect(world.github.copies.size).toBe(0);
      expect(world.target()).toBeNull();
    });

    it('takes the copy back after a disable between the put and the record', async () => {
      world.addTarget();
      const put = world.github.holdNext('put');
      const running = run();
      await put.entered;
      world.secrets.set('secret-1', { ...secretRow(), disabledAt: new Date() });
      put.release();

      await running;

      expect(world.github.copies.size).toBe(0);
      expect(world.target()).toMatchObject({ syncedVersion: null, managed: false });
    });

    it('takes the copy back after the secret is deleted between the put and the record', async () => {
      world.addTarget();
      const put = world.github.holdNext('put');
      const running = run();
      await put.entered;
      world.secrets.clear();
      world.targets.rows.set('target-1', { ...targetRow(), secretId: null });
      put.release();

      await running;

      expect(world.github.copies.size).toBe(0);
      expect(world.target()).toBeNull();
    });

    it('brings a target removed and added again before its first event to the current value', async () => {
      world.addTarget({ ...SYNCED });
      world.github.copies.set('DEPLOY_VALUE', VALUE);
      // Removed, then added again, both before either event ran: the row is revived.
      world.change({ removing: true });
      world.change({ removing: false, replaceExisting: false });

      await run();
      await run();

      expect(world.github.ops()).toEqual(['put']);
      expect(world.target()).toMatchObject({ syncedVersion: 1, removing: false, lastError: null });
    });

    it('works again after a change to the row that left the version alone', async () => {
      world.addTarget();
      const put = world.github.holdNext('put');
      const running = run();
      await put.entered;
      world.change({ protected: true });
      put.release();

      await running;

      expect(world.github.ops()).toEqual(['exists', 'put', 'put']);
      expect(world.target()).toMatchObject({ syncedVersion: 1 });
    });

    it('throws for the outbox to retry once the budget is spent', async () => {
      world.addTarget();
      const put = world.github.holdNext('put');
      const running = run();
      await put.entered;
      await world.putSecret('the-second-value');
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + CI_SYNC_BUDGET_MS);
      put.release();

      await expect(running).rejects.toThrow('ci target kept changing');

      expect(world.target()).toMatchObject({ syncedVersion: null, managed: true, lastError: null, leaseUntil: null });
    });

    it('is done when the row is gone by the time of the record', async () => {
      world.addTarget();
      const put = world.github.holdNext('put');
      const running = run();
      await put.entered;
      world.targets.rows.clear();
      put.release();

      await expect(running).resolves.toBeUndefined();
      expect(world.audit).toEqual([]);
    });
  });

  describe('a decision withdrawn before the write starts', () => {
    const disable = () => world.secrets.set('secret-1', { ...secretRow(), disabledAt: new Date() });
    const puts = () => world.github.calls.filter((call) => call.op === 'put').map((call) => call.value);

    it('leaves a value it was allowed to replace once the target is removed', async () => {
      world.addTarget({ replaceExisting: true });
      world.github.copies.set('DEPLOY_VALUE', 'somebody-else');
      const exists = world.github.holdNext('exists');
      const running = run();
      await exists.entered;
      world.change({ removing: true });
      exists.release();

      await running;

      expect(world.github.ops()).toEqual(['exists']);
      expect(world.github.copies.get('DEPLOY_VALUE')).toBe('somebody-else');
      expect(world.target()).toBeNull();
    });

    it('writes nothing once the secret is disabled', async () => {
      world.addTarget();
      const exists = world.github.holdNext('exists');
      const running = run();
      await exists.entered;
      disable();
      world.change({});
      exists.release();

      await running;

      expect(world.github.ops()).toEqual(['exists']);
      expect(world.github.copies.size).toBe(0);
      expect(world.target()).toMatchObject({ managed: false, syncedVersion: null, lastError: null });
    });

    it('never writes the value of a secret whose target another secret has taken', async () => {
      world.addTarget();
      await world.putSecret('the-other-value', { id: 'secret-2', name: 'OTHER_VALUE' });
      const exists = world.github.holdNext('exists');
      const running = run();
      await exists.entered;
      world.change({ secretId: 'secret-2' });
      world.github.failNext('put', new CiSyncError('permission_missing', false));
      exists.release();

      await running;

      expect(puts()).toEqual(['the-other-value']);
      expect(world.github.copies.size).toBe(0);
      expect(world.target()).toMatchObject({ secretId: 'secret-2', managed: false, lastError: 'permission_missing' });
    });

    it('writes only the new value after a rotation during the store read', async () => {
      world.addTarget();
      const get = world.store.get.bind(world.store);
      vi.spyOn(world.store, 'get').mockImplementationOnce(async (key) => {
        const value = await get(key);
        await world.putSecret('the-second-value');
        world.change({});
        return value;
      });

      await run();

      expect(puts()).toEqual(['the-second-value']);
      expect(world.target()).toMatchObject({ syncedVersion: 2, syncedRevision: 2 });
    });

    it('removes nothing once the secret is enabled again', async () => {
      world.addTarget({ ...SYNCED, kind: 'GITLAB_PROJECT' });
      world.gitlab.copies.set('DEPLOY_VALUE', VALUE);
      disable();
      world.syncTokens.resolve.mockImplementationOnce(async () => {
        world.secrets.set('secret-1', { ...secretRow(), disabledAt: null });
        world.change({});
        return { token: SYNC_TOKEN, storeKey: 'sync-key-1' };
      });

      await run();

      expect(world.gitlab.ops()).toEqual(['put']);
      expect(world.gitlab.copies.get('DEPLOY_VALUE')).toBe(VALUE);
      expect(world.target()).toMatchObject({ syncedVersion: 1, syncedRevision: 2 });
    });

    /** A run whose lease ran out records late: it changes the row without raising the revision. */
    it.each([
      ['spent the consent to replace', { replaceExisting: false }],
      ['marked the copy as koda\'s', { managed: true }],
    ])('decides again when a late run has %s', async (_case, patch) => {
      world.addTarget({ replaceExisting: true });
      world.github.copies.set('DEPLOY_VALUE', 'somebody-else');
      const exists = world.github.holdNext('exists');
      const running = run();
      await exists.entered;
      world.targets.rows.set('target-1', { ...targetRow(), ...patch });
      exists.release();

      await running;

      if ('managed' in patch) {
        expect(world.github.calls.filter((call) => call.op === 'put')).toEqual([
          expect.objectContaining({ replace: false }),
        ]);
      } else {
        expect(puts()).toEqual([]);
        expect(world.github.copies.get('DEPLOY_VALUE')).toBe('somebody-else');
        expect(world.target()).toMatchObject({ lastError: 'already_exists', managed: false });
      }
    });

    it('keeps the row of a removal when a late run marks the copy before the record', async () => {
      world.addTarget({ removing: true });
      world.github.copies.set('DEPLOY_VALUE', VALUE);
      const lock = world.targets.lockById.bind(world.targets);
      vi.spyOn(world.targets, 'lockById').mockImplementationOnce(async (id) => {
        world.targets.rows.set('target-1', { ...targetRow(), managed: true });
        return lock(id);
      });

      await run();

      expect(world.github.ops()).toEqual(['remove']);
      expect(world.github.copies.size).toBe(0);
      expect(world.target()).toBeNull();
    });
  });

  describe('a failure that arrives after the row moved on', () => {
    it('records nothing of it on the row another secret has taken, and works that row', async () => {
      world.addTarget();
      await world.putSecret('the-other-value', { id: 'secret-2', name: 'OTHER_VALUE' });
      const exists = world.github.holdNext('exists');
      const running = run();
      await exists.entered;
      world.github.failNext('exists', new CiSyncError('permission_missing'));
      // The failure belongs to the first call, held above.
      world.change({ secretId: 'secret-2' });
      exists.release();

      await running;

      expect(world.target()).toMatchObject({ secretId: 'secret-2', lastError: null, syncedVersion: 1 });
      expect(actions()).toEqual(['secret.synced']);
      expect(world.activity[0]).toMatchObject({ entityId: 'secret-2' });
    });

    it('gives the mark back for a refused write, with no error on the new revision', async () => {
      world.addTarget();
      const put = world.github.holdNext('put');
      const running = run();
      await put.entered;
      world.github.failNext('put', new CiSyncError('permission_missing', false));
      world.change({ removing: true });
      put.release();

      await running;

      expect(world.target()).toBeNull();
      expect(world.github.ops()).toEqual(['exists', 'put']);
      expect(actions()).toEqual([]);
    });
  });

  describe('a write with no clear outcome', () => {
    const heldFor = () => (world.target()?.leaseUntil?.getTime() ?? 0) - Date.now();
    const expireLease = () => world.targets.rows.set('target-1', { ...targetRow(), leaseUntil: new Date(0) });

    it('keeps the target until the lease runs out, and only then removes the copy of a deleted secret', async () => {
      world.addTarget();
      const put = world.github.put.bind(world.github);
      vi.spyOn(world.github, 'put').mockImplementationOnce(async (...args) => {
        await put(...args);
        throw new CiSyncError('provider_unreachable');
      });

      await failureOf(run());
      expect(heldFor()).toBeGreaterThan(CI_SYNC_LEASE_MS - 1_000);
      world.secrets.clear();
      world.change({ secretId: null, removing: true });

      await expect(run()).rejects.toThrow('ci target is busy');
      expect(world.github.ops()).toEqual(['exists', 'put']);
      expireLease();
      await run();

      expect(world.github.ops()).toEqual(['exists', 'put', 'remove']);
      expect(world.github.copies.size).toBe(0);
      expect(world.target()).toBeNull();
    });

    it.each(['put', 'remove'] as const)('keeps the lease after a %s that timed out', async (op) => {
      world.addTarget({ ...SYNCED, revision: 2, removing: op === 'remove' });
      world.github.failNext(op, new CiSyncError('provider_unreachable'));

      await failureOf(run());

      expect(heldFor()).toBeGreaterThan(0);
    });

    it('keeps it after any error the client did not word', async () => {
      world.addTarget();
      world.github.failNext('put', new Error('socket hang up'));

      await failureOf(run());

      expect(heldFor()).toBeGreaterThan(0);
    });

    it('keeps it when the failure is old enough to be left to the sweep', async () => {
      world.addTarget({
        lastError: 'provider_unreachable', lastErrorAt: new Date(0), failedRevision: 1,
        failingSince: new Date(Date.now() - CI_SYNC_OUTBOX_RETRY_MS - 1_000),
      });
      world.github.failNext('put', new CiSyncError('provider_unreachable'));

      await expect(run()).resolves.toBeUndefined();

      expect(heldFor()).toBeGreaterThan(0);
    });

    it('does not go on to write the new state of a row that moved on meanwhile', async () => {
      world.addTarget();
      const put = world.github.holdNext('put');
      const running = run();
      await put.entered;
      world.github.failNext('put', new CiSyncError('provider_unreachable'));
      world.change({ removing: true });
      put.release();

      expect(await failureOf(running)).toBe('provider_unreachable');

      expect(world.github.ops()).toEqual(['exists', 'put']);
      expect(world.target()).toMatchObject({ managed: true, lastError: null });
      expect(heldFor()).toBeGreaterThan(0);
    });

    it.each([
      ['a definite refusal', new CiSyncError('permission_missing', false)],
      ['a refusal that left a placeholder', new CiSyncError('permission_missing', true, true, false)],
      ['a failure before anything was sent', new CiSyncError('provider_unreachable', false, false)],
    ])('releases at once after %s', async (_case, error) => {
      world.addTarget();
      world.github.failNext('put', error);

      await run().catch(() => undefined);

      expect(world.target()?.leaseUntil).toBeNull();
    });

    it('releases when the forge answered and only the record failed', async () => {
      world.addTarget();
      vi.spyOn(world.targets, 'remove').mockRejectedValueOnce(new Error('database gone'));
      world.change({ removing: true, managed: true });

      await failureOf(run());

      expect(world.github.ops()).toEqual(['remove']);
      expect(world.target()?.leaseUntil).toBeNull();
    });

    it('is retried by the outbox for longer than the lease', () => {
      const { maxAttempts, backoffBaseMs, backoffCapMs } = outboxConfig().relay;
      // The shortest the relay's jittered backoff can be: half of each step.
      const shortest = Array.from({ length: maxAttempts - 1 }, (_, i) =>
        Math.min(backoffCapMs, backoffBaseMs * 2 ** i) / 2).reduce((sum, ms) => sum + ms, 0);

      expect(shortest).toBeGreaterThan(CI_SYNC_LEASE_MS);
    });
  });

  describe('how long a copy has been failing', () => {
    const LONG_AGO = new Date('2026-01-01T00:00:00.000Z');

    it('is set when the copy first fails, kept while it stays failed and cleared by a success', async () => {
      world.addTarget();
      const started = Date.now();
      world.github.failNext('put', new CiSyncError('provider_error', false));
      await failureOf(run());
      expect(targetRow().failingSince?.getTime()).toBeGreaterThanOrEqual(started);

      world.targets.rows.set('target-1', { ...targetRow(), failingSince: LONG_AGO });
      world.github.failNext('put', new CiSyncError('provider_error', false));
      await run();
      expect(targetRow()).toMatchObject({ lastError: 'provider_error', failingSince: LONG_AGO });

      world.github.failNext('put', new CiSyncError('permission_missing', false));
      await run();
      expect(targetRow()).toMatchObject({ lastError: 'permission_missing', failingSince: LONG_AGO });

      await run();
      expect(targetRow()).toMatchObject({ lastError: null, failingSince: null });
    });

    it('is cleared when a copy no longer delivered is taken back', async () => {
      await world.putSecret(VALUE, { disabledAt: new Date() });
      world.addTarget({ managed: true, lastError: 'provider_error', failingSince: LONG_AGO });

      await run();

      expect(targetRow()).toMatchObject({ lastError: null, failingSince: null });
    });
  });

  describe('the copy of a global secret', () => {
    const projects = () => [...world.activity.map((e) => e.projectId), ...world.audit.map((e) => e.projectId)];

    it('is recorded without the project of the repo, whatever happens to it', async () => {
      world.addTarget({ globalSecret: true });
      world.github.failNext('put', new CiSyncError('permission_missing', false));
      await run();
      await run();
      await world.putSecret(VALUE, { disabledAt: new Date() });
      await run();
      world.change({ removing: true, managed: true });
      await run();

      expect(actions()).toEqual(['secret.sync_failed', 'secret.synced']);
      expect(summaries()).toHaveLength(4);
      expect(projects()).toEqual([null, null, null, null, null, null]);
    });

    it('keeps the project of the repo for any other secret', async () => {
      world.addTarget();
      await run();

      expect(projects()).toEqual(['project-1', 'project-1']);
    });
  });
});
