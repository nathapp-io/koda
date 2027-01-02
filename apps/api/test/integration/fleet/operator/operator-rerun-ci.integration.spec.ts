/**
 * operator-ci-rerun US-008: the operator reruns a timed-out CI run. One stored timeout, one pending
 * `rerun_ci` action with its evidence and one audit entry, the call to GitHub made once and only after
 * the commit — against PostgreSQL with a fake GitHub the booted application's own clients read.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/operator/operator-rerun-ci.integration.spec.ts
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../../src/generated/prisma/client';
import { OperatorTicker } from '../../../../src/fleet/operator/operator.ticker';
import { startFakeForge, type FakeForge, type FakeReply } from '../../../helpers/fake-forge';
import { fixtureDb } from '../../../helpers/action-context';
import { bootHttpApp } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

// The nax sandbox withholds host Postgres/Docker.
const describeDb = canRunDbTests() ? describe : describe.skip;

const INSTALLATION_ID = 7n;
/** The token the fake GitHub mints for both reads and the rerun; it must never reach a log line. */
const MINTED = 'sentinel-ci-rerun-token';
const ENV_KEYS = ['GITHUB_API_URL', 'GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY_FILE', 'GITHUB_APP_SLUG'] as const;
const RUN_ID = '1001';
const RERUN_PATH = `/repos/acme/web/actions/runs/${RUN_ID}/rerun-failed-jobs`;

/** What the fake GitHub answers about the stored run; the rerun is accepted unless a case refuses it. */
interface RunWorld {
  /** The answer of `getRun`; a run GitHub knows is `completed` at its first attempt. */
  run?: FakeReply;
  /** The answer of `rerunFailedJobs`; a 201 is how GitHub takes the request. */
  rerun?: FakeReply;
}

describeDb('operator rerun of a timed-out CI run (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let ticker: OperatorTicker;
  let forge: FakeForge;
  let keyDir: string;
  /** The start of the process: the boot grace and the fixtures are measured from it. */
  let started: Date;
  let seq = 0;
  const saved: Record<string, string | undefined> = {};

  /** Ten minutes after the start: well past the boot grace of `runnerOfflineSec` (90 s under test). */
  const at = (minutes: number): Date => new Date(started.getTime() + minutes * 60_000);
  /** The one tick every case makes unless it says otherwise. */
  const TICK = (): Date => at(10);

  const timeoutRepo = async (over: Record<string, unknown> = {}) => {
    const project = await db.project.create({
      data: { name: 'op-rerun', slug: `op-rerun-${++seq}`, key: `OPR${seq}` },
    });
    const repo = await db.fleetRepo.create({
      data: {
        projectId: project.id, provider: 'github', owner: 'acme', name: 'web', defaultBranch: 'main',
        githubInstallationId: INSTALLATION_ID, createdById: 'u1',
        ciRerun: true, ciRerunEnabledAt: new Date(started.getTime() - 90 * 60_000), ciCheckedAt: started,
        ...over,
      },
    });
    return { project, repo };
  };

  /** An open row as the watch stored it when a run of an open pull request ran out of time. */
  const timeoutRow = (repoId: string, over: Record<string, unknown> = {}) => db.fleetCiRun.create({
    data: {
      repoId,
      runId: RUN_ID,
      workflow: 'CI',
      prNumber: 12,
      headSha: 'sha-12',
      url: `https://github.com/acme/web/actions/runs/${RUN_ID}`,
      timedOutJobs: ['test'],
      blockedBy: null,
      endedAt: started,
      attempt: 1,
      status: 'completed',
      conclusion: 'cancelled',
      ...over,
    },
  });

  /**
   * What the fake GitHub answers for the repository of the stored run: an open pull request on the stored
   * commit, the run itself, and the rerun GitHub takes with a 201. A case overrides the two answers it is about.
   */
  const publishRun = (world: RunWorld = {}, runId: string = RUN_ID): void => {
    forge.routes.set('GET /repos/acme/web/pulls/12', () => ({
      status: 200,
      body: {
        number: 12, state: 'open', draft: false, merged: false,
        html_url: 'https://github.com/acme/web/pull/12', head: { sha: 'sha-12' },
      },
    }));
    forge.routes.set(`GET /repos/acme/web/actions/runs/${runId}`, () => world.run ?? {
      status: 200,
      body: {
        id: Number(runId), name: 'CI', head_sha: 'sha-12', run_attempt: 1, status: 'completed',
        conclusion: 'cancelled', html_url: `https://github.com/acme/web/actions/runs/${runId}`,
        updated_at: started.toISOString(),
        head_repository: { full_name: 'acme/web' },
        pull_requests: [{ number: 12 }],
      },
    });
    forge.routes.set(`POST /repos/acme/web/actions/runs/${runId}/rerun-failed-jobs`, () => world.rerun ?? {
      status: 201, body: {},
    });
  };

  /** The rerun calls the fake GitHub was asked for, in order. */
  const rerunCalls = (runId: string = RUN_ID) => forge
    .requests
    .filter((entry) => entry.method === 'POST' && entry.path === `/repos/acme/web/actions/runs/${runId}/rerun-failed-jobs`);

  const storedRow = (id: string) => db.fleetCiRun.findUniqueOrThrow({ where: { id } });
  const loggedErrors = (): string => vi.mocked(Logger.prototype.error).mock.calls.map((call) => String(call[0])).join(' ');

  beforeAll(async () => {
    forge = await startFakeForge();
    keyDir = mkdtempSync(join(tmpdir(), 'koda-op-rerun-'));
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const keyFile = join(keyDir, 'app.pem');
    writeFileSync(keyFile, privateKey.export({ type: 'pkcs1', format: 'pem' }));
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    Object.assign(process.env, {
      GITHUB_API_URL: forge.url, GITHUB_APP_ID: '4242',
      GITHUB_APP_PRIVATE_KEY_FILE: keyFile, GITHUB_APP_SLUG: 'koda-fleet',
    });

    started = new Date();
    await resetDb();
    app = await bootHttpApp({ registrationEnabled: false });
    db = fixtureDb(app);
    ticker = app.get(OperatorTicker);
  }, 90_000);

  afterAll(async () => {
    await db?.operatorAction.deleteMany();
    await db?.operatorActionSwitch.deleteMany();
    await db?.operatorFinding.deleteMany();
    await db?.operatorCheck.deleteMany();
    await db?.auditEntry.deleteMany();
    await db?.fleetCiRun.deleteMany();
    await db?.fleetRepo.deleteMany();
    await db?.project.deleteMany({ where: { slug: { startsWith: 'op-rerun-' } } });
    await app?.close();
    await forge?.close();
    rmSync(keyDir, { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  beforeEach(async () => {
    forge.routes.clear();
    forge.requests.length = 0;
    forge.routes.set(`POST /app/installations/${INSTALLATION_ID}/access_tokens`, () => ({
      status: 201, body: { token: MINTED, expires_at: '2027-03-02T13:00:00.000Z' },
    }));
    await db.operatorAction.deleteMany();
    await db.operatorActionSwitch.deleteMany();
    await db.operatorFinding.deleteMany();
    await db.operatorCheck.deleteMany();
    await db.auditEntry.deleteMany();
    await db.fleetCiRun.deleteMany();
    await db.fleetRepo.deleteMany();
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('AC-1: OperatorTicker.run calls rerunFailedJobs once with the run id of a stored timeout', async () => {
    const { repo } = await timeoutRepo();
    await timeoutRow(repo.id);
    publishRun();

    await ticker.run(TICK());

    expect(rerunCalls()).toHaveLength(1);
    expect(rerunCalls()[0]?.path).toBe(RERUN_PATH);
  });

  it('AC-2: stores one pending rerun_ci action with the row id as subjectId and CI on #12 as subjectName', async () => {
    const { project, repo } = await timeoutRepo();
    const row = await timeoutRow(repo.id);
    publishRun();

    await ticker.run(TICK());

    const actions = await db.operatorAction.findMany();
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      kind: 'rerun_ci',
      key: `rerun_ci:${row.id}`,
      subjectId: row.id,
      subjectName: 'CI on #12',
      projectId: project.id,
      outcome: 'pending',
      startedAt: TICK(),
      finishedAt: null,
    });
  });

  it('AC-3: the evidence of that action holds repo, prNumber, url and jobs', async () => {
    const { repo } = await timeoutRepo();
    const row = await timeoutRow(repo.id, { timedOutJobs: ['test', 'lint'] });
    publishRun();

    await ticker.run(TICK());

    const action = await db.operatorAction.findFirstOrThrow({ where: { subjectId: row.id } });
    expect(action.evidence).toEqual({
      repo: 'acme/web',
      prNumber: 12,
      url: row.url,
      jobs: ['test', 'lint'],
    });
  });

  it('AC-4: a second OperatorTicker.run does not call rerunFailedJobs again', async () => {
    const { repo } = await timeoutRepo();
    await timeoutRow(repo.id);
    publishRun();
    await ticker.run(TICK());
    expect(rerunCalls()).toHaveLength(1);

    forge.requests.length = 0;
    await ticker.run(at(11));

    expect(rerunCalls()).toEqual([]);
    expect(await db.operatorAction.count()).toBe(1);
  });

  it('AC-5: does not call rerunFailedJobs for a run whose action was purged and whose rerunRequestedAt is set', async () => {
    const { repo } = await timeoutRepo();
    const row = await timeoutRow(repo.id);
    publishRun();
    await ticker.run(TICK());
    expect((await storedRow(row.id)).rerunRequestedAt).toEqual(TICK());

    // Thirty-one days on, retention purges the action log: the row's stamp is the evidence that is left.
    await db.operatorAction.deleteMany();
    forge.requests.length = 0;
    await ticker.run(at(11));

    expect(rerunCalls()).toEqual([]);
    expect(await db.operatorAction.count()).toBe(0);
    expect((await storedRow(row.id)).rerunRequestedAt).toEqual(TICK());
  });

  it('AC-6: stores no action for a row with blockedBy failure', async () => {
    const { repo } = await timeoutRepo();
    const blocked = await timeoutRow(repo.id, { runId: '1000', blockedBy: 'failure' });
    // The control: a run of the same repository nobody has a reason to refuse is rerun in the same pass.
    const clean = await timeoutRow(repo.id, { runId: '1002', url: 'https://github.com/acme/web/actions/runs/1002' });
    publishRun({}, '1002');

    await ticker.run(TICK());

    const actions = await db.operatorAction.findMany();
    expect(actions.map((action) => action.subjectId)).toEqual([clean.id]);
    expect(actions[0]?.subjectId).not.toBe(blocked.id);
    expect(rerunCalls('1002')).toHaveLength(1);
    expect(rerunCalls('1000')).toEqual([]);
    expect(forge.requests.filter((entry) => entry.path.endsWith('/actions/runs/1000'))).toEqual([]);
  });

  it('AC-7: stores no action while the switch rerun_ci is off', async () => {
    const { repo } = await timeoutRepo();
    await timeoutRow(repo.id);
    publishRun();
    await db.operatorActionSwitch.create({ data: { id: 'rerun_ci', enabled: false } });

    await ticker.run(TICK());

    expect(await db.operatorAction.count()).toBe(0);
    expect(rerunCalls()).toEqual([]);
    // Nothing of CiRerunService: no token was minted and no pull request or run was read.
    expect(forge.requests).toEqual([]);

    // Switched on again, the same run is rerun by the next pass.
    await db.operatorActionSwitch.update({ where: { id: 'rerun_ci' }, data: { enabled: true } });
    await ticker.run(at(11));

    expect(rerunCalls()).toHaveLength(1);
    expect(await db.operatorAction.count()).toBe(1);
  });

  it('AC-8: stores no action while the check ci_timed_out is off', async () => {
    const { repo } = await timeoutRepo();
    await timeoutRow(repo.id);
    publishRun();
    await db.operatorCheck.create({ data: { id: 'ci_timed_out', enabled: false } });

    await ticker.run(TICK());

    expect(await db.operatorAction.count()).toBe(0);
    expect(rerunCalls()).toEqual([]);
    expect(forge.requests).toEqual([]);

    // Switched on again, the same run is rerun by the next pass.
    await db.operatorCheck.update({ where: { id: 'ci_timed_out' }, data: { enabled: true } });
    await ticker.run(at(11));

    expect(rerunCalls()).toHaveLength(1);
    expect(await db.operatorAction.count()).toBe(1);
  });

  it('AC-10: stores no action and leaves rerunRequestedAt empty when GitHub cannot be reached for getRun', async () => {
    const { repo } = await timeoutRepo();
    const row = await timeoutRow(repo.id);
    publishRun({ run: { status: 503, body: { message: 'unavailable' } } });

    await ticker.run(TICK());

    expect(await db.operatorAction.count()).toBe(0);
    expect((await storedRow(row.id)).rerunRequestedAt).toBeNull();
    expect(rerunCalls()).toEqual([]);
    expect(loggedErrors()).toContain(row.id);
    expect(loggedErrors()).not.toContain(MINTED);
  });

  it('AC-11: the next OperatorTicker.run, with GitHub back, calls rerunFailedJobs for that run', async () => {
    const { repo } = await timeoutRepo();
    const row = await timeoutRow(repo.id);
    publishRun({ run: { status: 503, body: { message: 'unavailable' } } });
    await ticker.run(TICK());
    expect(rerunCalls()).toEqual([]);
    expect((await storedRow(row.id)).rerunRequestedAt).toBeNull();

    forge.requests.length = 0;
    publishRun();
    await ticker.run(at(11));

    expect(rerunCalls()).toHaveLength(1);
    expect((await storedRow(row.id)).rerunRequestedAt).toEqual(at(11));
    expect(await db.operatorAction.count()).toBe(1);
  });

  it('AC-12: the action is still pending after an OperatorTicker.run in which rerunFailedJobs rejected', async () => {
    const { repo } = await timeoutRepo();
    const row = await timeoutRow(repo.id);
    // A redirect: the HTTP client refuses it and GitHub may have taken the request anyway.
    publishRun({ rerun: { status: 302, headers: { location: 'https://elsewhere.example/' } } });

    await ticker.run(TICK());

    const action = await db.operatorAction.findFirstOrThrow({ where: { subjectId: row.id } });
    expect(action).toMatchObject({ kind: 'rerun_ci', outcome: 'pending', finishedAt: null });
    expect(loggedErrors()).toContain(row.id);
    expect(loggedErrors()).not.toContain(MINTED);

    // A later run does not try again: the row was claimed before the call that may have landed.
    forge.requests.length = 0;
    publishRun();
    await ticker.run(at(11));
    expect(rerunCalls()).toEqual([]);
    expect((await db.operatorAction.findFirstOrThrow({ where: { subjectId: row.id } })).outcome).toBe('pending');
  });

  it('AC-14: records one audit entry system.operator.act with the resource type ci-run and the summary rerun requested', async () => {
    const { project, repo } = await timeoutRepo();
    const row = await timeoutRow(repo.id);
    publishRun();

    await ticker.run(TICK());

    const entries = await db.auditEntry.findMany({
      where: { key: 'system.operator.act', resourceId: row.id },
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      key: 'system.operator.act',
      resourceType: 'ci-run',
      resourceId: row.id,
      projectId: project.id,
      summary: 'rerun requested',
      actorType: 'SYSTEM',
      actorId: 'operator',
    });
  });

  // Last on purpose: the hold after a limit lives in the one operator every case of this file shares.
  it('a rate limit does not use up the one rerun: koda asks again after the limit', async () => {
    const { repo } = await timeoutRepo();
    const row = await timeoutRow(repo.id);
    publishRun({ rerun: { status: 403, body: { message: 'You have exceeded a secondary rate limit.' } } });

    await ticker.run(TICK());

    expect(rerunCalls()).toHaveLength(1);
    expect(await db.operatorAction.count()).toBe(0);
    expect((await storedRow(row.id)).rerunRequestedAt).toBeNull();

    publishRun();
    await ticker.run(at(25));

    expect(rerunCalls()).toHaveLength(2);
    expect(await db.operatorAction.findFirstOrThrow()).toMatchObject({ subjectId: row.id, outcome: 'pending' });
    expect((await storedRow(row.id)).rerunRequestedAt).toEqual(at(25));
  });
});
