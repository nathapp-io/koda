/**
 * operator-ci-rerun US-009: a pending rerun is followed to its end from what the poller stored, never from a
 * call to GitHub, and a rerun GitHub refused is finished at once — against PostgreSQL, with a fake GitHub
 * the booted application's own clients read.
 * Run: cd apps/api && bun run test:scoped test/integration/fleet/operator/operator-rerun-outcome.integration.spec.ts
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import type { NathApplication } from '@nathapp/nestjs-app';
import type { PrismaClient } from '../../../../src/generated/prisma/client';
import { OperatorTicker } from '../../../../src/fleet/operator/operator.ticker';
import { fixtureDb } from '../../../helpers/action-context';
import { startFakeForge, type FakeForge, type FakeReply } from '../../../helpers/fake-forge';
import { bootHttpApp } from '../../../helpers/http-app';
import { resetDb } from '../../../helpers/reset-db';
import { canRunDbTests } from '../../../helpers/test-environment';

// The nax sandbox withholds host Postgres/Docker.
const describeDb = canRunDbTests() ? describe : describe.skip;

const INSTALLATION_ID = 7n;
/** The token the fake GitHub mints; it must never reach a log line. */
const MINTED = 'sentinel-ci-outcome-token';
const ENV_KEYS = ['GITHUB_API_URL', 'GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY_FILE', 'GITHUB_APP_SLUG'] as const;
const RUN_ID = '1001';

describeDb('operator rerun outcome (PG)', () => {
  let app: NathApplication;
  let db: PrismaClient;
  let ticker: OperatorTicker;
  let forge: FakeForge;
  let keyDir: string;
  /** The start of the process: the action's start, the boot grace and the fixtures are measured from it. */
  let started: Date;
  let seq = 0;
  const saved: Record<string, string | undefined> = {};

  /** Ten minutes after the start: past the boot grace of `runnerOfflineSec` (90 s under test). */
  const at = (minutes: number): Date => new Date(started.getTime() + minutes * 60_000);
  const secondsAfterStart = (seconds: number): Date => new Date(started.getTime() + seconds * 1000);
  /** The one tick every case makes unless it says otherwise. */
  const TICK = (): Date => at(10);

  /** A watched repository, its switch on, last looked at when the process started. */
  const rerunRepo = async (over: Record<string, unknown> = {}, project: Record<string, unknown> = {}) => {
    const owner = await db.project.create({
      data: { name: 'op-outcome', slug: `op-outcome-${++seq}`, key: `OPC${seq}`, ...project },
    });
    const repo = await db.fleetRepo.create({
      data: {
        projectId: owner.id, provider: 'github', owner: 'acme', name: 'web', defaultBranch: 'main',
        githubInstallationId: INSTALLATION_ID, createdById: 'u1',
        ciRerun: true, ciRerunEnabledAt: new Date(started.getTime() - 90 * 60_000), ciCheckedAt: started,
        ...over,
      },
    });
    return { project: owner, repo };
  };

  /** The run as the poller stored it, followed and claimed by the rerun the action names. */
  const storedRow = (repoId: string, over: Record<string, unknown> = {}) => db.fleetCiRun.create({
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
      rerunRequestedAt: started,
      ...over,
    },
  });

  /** The pending `rerun_ci` US-008 stored: the row as its subject, the jobs GitHub was asked to rerun. */
  const pendingRerun = (projectId: string, row: { id: string; url: string }) => db.operatorAction.create({
    data: {
      kind: 'rerun_ci',
      key: `rerun_ci:${row.id}`,
      subjectId: row.id,
      subjectName: 'CI on #12',
      projectId,
      evidence: { repo: 'acme/web', prNumber: 12, url: row.url, jobs: ['test'] },
      outcome: 'pending',
      startedAt: started,
      finishedAt: null,
    },
  });

  /** A pending rerun over a stored row, ready for the next `OperatorTicker.run` to settle. */
  const pendingOverRow = async (
    rowOver: Record<string, unknown> = {},
    repoOver: Record<string, unknown> = {},
    projectOver: Record<string, unknown> = {},
  ) => {
    const { project, repo } = await rerunRepo(repoOver, projectOver);
    const row = await storedRow(repo.id, rowOver);
    const action = await pendingRerun(project.id, row);
    return { project, repo, row, action };
  };

  const settled = (id: string) => db.operatorAction.findUniqueOrThrow({ where: { id } });

  /**
   * What the fake GitHub answers for the repository of a stored run: an open pull request on the stored
   * commit, the run itself at its first attempt, and the rerun GitHub takes with a 201 unless a case
   * refuses it.
   */
  const publishRun = (rerun?: FakeReply): void => {
    forge.routes.set('GET /repos/acme/web/pulls/12', () => ({
      status: 200,
      body: {
        number: 12, state: 'open', draft: false, merged: false,
        html_url: 'https://github.com/acme/web/pull/12', head: { sha: 'sha-12' },
      },
    }));
    forge.routes.set(`GET /repos/acme/web/actions/runs/${RUN_ID}`, () => ({
      status: 200,
      body: {
        id: Number(RUN_ID), name: 'CI', head_sha: 'sha-12', run_attempt: 1, status: 'completed',
        conclusion: 'cancelled', html_url: `https://github.com/acme/web/actions/runs/${RUN_ID}`,
        updated_at: started.toISOString(),
        head_repository: { full_name: 'acme/web' },
        pull_requests: [{ number: 12 }],
      },
    }));
    forge.routes.set(`POST /repos/acme/web/actions/runs/${RUN_ID}/rerun-failed-jobs`, () => rerun ?? {
      status: 201, body: {},
    });
  };

  /** The rerun calls the fake GitHub was asked for, in order. */
  const rerunCalls = () => forge
    .requests
    .filter((entry) => entry.method === 'POST' && entry.path === `/repos/acme/web/actions/runs/${RUN_ID}/rerun-failed-jobs`);

  /** The entries of the run's CI run action, the summary of each in the order they were recorded. */
  const rerunEntries = async (rowId: string) => (await db.auditEntry.findMany({
    where: { key: 'system.operator.act', resourceId: rowId },
    orderBy: { createdAt: 'asc' },
  }));

  beforeAll(async () => {
    forge = await startFakeForge();
    keyDir = mkdtempSync(join(tmpdir(), 'koda-op-outcome-'));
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
    await db?.project.deleteMany({ where: { slug: { startsWith: 'op-outcome-' } } });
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

  it('AC-1: becomes passed for a cleared row at attempt 2, completed with success, without asking GitHub', async () => {
    const { action } = await pendingOverRow({
      attempt: 2, status: 'completed', conclusion: 'success', clearedAt: at(6),
    });

    await ticker.run(TICK());

    expect(await settled(action.id)).toMatchObject({ outcome: 'passed', finishedAt: TICK() });
    // The outcome is what the poller stored: not one request of GitHub was needed for it.
    expect(forge.requests).toEqual([]);
  });

  it('AC-2: becomes failed_again for a cleared row at attempt 2, completed with failure', async () => {
    const { action } = await pendingOverRow({
      attempt: 2, status: 'completed', conclusion: 'failure', clearedAt: at(6),
    });

    await ticker.run(TICK());

    expect(await settled(action.id)).toMatchObject({ outcome: 'failed_again', finishedAt: TICK() });
    expect(forge.requests).toEqual([]);
  });

  it('F1: becomes failed_again for a cleared row at attempt 2, completed with no conclusion at all', async () => {
    const { action } = await pendingOverRow({
      attempt: 2, status: 'completed', conclusion: null, clearedAt: at(6),
    });

    await ticker.run(TICK());

    expect(await settled(action.id)).toMatchObject({ outcome: 'failed_again', finishedAt: TICK() });
  });

  it('AC-3: becomes failed_again for an open row at attempt 2, completed with cancelled', async () => {
    const { action } = await pendingOverRow({
      attempt: 2, status: 'completed', conclusion: 'cancelled', clearedAt: null,
    });

    await ticker.run(TICK());

    expect(await settled(action.id)).toMatchObject({ outcome: 'failed_again', finishedAt: TICK() });
  });

  it('AC-4: becomes superseded for a cleared row at attempt 2, completed with cancelled', async () => {
    const { action } = await pendingOverRow({
      attempt: 2, status: 'completed', conclusion: 'cancelled', clearedAt: at(6),
    });

    await ticker.run(TICK());

    expect(await settled(action.id)).toMatchObject({ outcome: 'superseded', finishedAt: TICK() });
  });

  it('AC-5: becomes superseded when its row was cleared at attempt 1', async () => {
    const { action } = await pendingOverRow({ attempt: 1, clearedAt: at(6) });

    await ticker.run(TICK());

    expect(await settled(action.id)).toMatchObject({ outcome: 'superseded', finishedAt: TICK() });
  });

  it('AC-6: becomes superseded when the switch of its repository was turned off', async () => {
    const { project, action } = await pendingOverRow(
      { attempt: 1 },
      { ciRerun: false, ciRerunEnabledAt: null, ciCheckedAt: null },
    );
    // The control: the project is alive, so it is the switch that supersedes the rerun.
    expect(await db.project.findUniqueOrThrow({ where: { id: project.id } })).toMatchObject({ deletedAt: null });

    await ticker.run(TICK());

    expect(await settled(action.id)).toMatchObject({ outcome: 'superseded', finishedAt: TICK() });
  });

  it('AC-7: becomes not_rerun at attempt 1 when the repository was looked at 300 seconds after the start', async () => {
    const { action } = await pendingOverRow({ attempt: 1 }, { ciCheckedAt: secondsAfterStart(300) });

    await ticker.run(TICK());

    expect(await settled(action.id)).toMatchObject({ outcome: 'not_rerun', finishedAt: TICK() });
    expect(forge.requests).toEqual([]);
  });

  it('AC-8: stays pending at attempt 1 while the repository was last looked at 299 seconds after the start', async () => {
    const { action } = await pendingOverRow({ attempt: 1 }, { ciCheckedAt: secondsAfterStart(299) });

    await ticker.run(TICK());

    expect(await settled(action.id)).toMatchObject({ outcome: 'pending', finishedAt: null });
    expect(await db.auditEntry.count({ where: { key: 'system.operator.act', resourceId: action.subjectId } })).toBe(0);
  });

  it('AC-9: stays pending for a row at attempt 2 that is still in_progress', async () => {
    const { action } = await pendingOverRow({
      attempt: 2, status: 'in_progress', conclusion: null, clearedAt: null,
    });

    await ticker.run(TICK());

    expect(await settled(action.id)).toMatchObject({ outcome: 'pending', finishedAt: null });
  });

  it('AC-10: settling records one audit entry system.operator.act with the summary rerun: passed', async () => {
    const { project, row, action } = await pendingOverRow({
      attempt: 2, status: 'completed', conclusion: 'success', clearedAt: at(6),
    });

    await ticker.run(TICK());

    expect(action.subjectId).toBe(row.id);
    expect(await rerunEntries(row.id)).toHaveLength(1);
    expect((await rerunEntries(row.id))[0]).toMatchObject({
      key: 'system.operator.act',
      resourceType: 'ci-run',
      resourceId: row.id,
      projectId: project.id,
      summary: 'rerun: passed',
      actorType: 'SYSTEM',
      actorId: 'operator',
    });
  });

  it('AC-12: the action is not_rerun after the one OperatorTicker.run in which GitHub answered the rerun with 403', async () => {
    const { project, repo } = await rerunRepo();
    const row = await storedRow(repo.id, { rerunRequestedAt: null });
    publishRun({ status: 403, body: { message: 'Resource not accessible by integration' } });

    await ticker.run(TICK());

    expect(rerunCalls()).toHaveLength(1);
    const actions = await db.operatorAction.findMany();
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      kind: 'rerun_ci',
      subjectId: row.id,
      projectId: project.id,
      outcome: 'not_rerun',
      finishedAt: TICK(),
    });

    // A later run neither sends the rerun again nor settles the action another way.
    forge.requests.length = 0;
    await ticker.run(at(11));
    expect(rerunCalls()).toEqual([]);
    expect(await db.operatorAction.count()).toBe(1);
    expect((await db.operatorAction.findFirstOrThrow({ where: { subjectId: row.id } })).outcome).toBe('not_rerun');
  });

  it('AC-13: the run that GitHub refused records the audit entry system.operator.act with rerun: not_rerun', async () => {
    const { project, repo } = await rerunRepo();
    const row = await storedRow(repo.id, { rerunRequestedAt: null });
    publishRun({ status: 403, body: { message: 'Resource not accessible by integration' } });

    await ticker.run(TICK());

    const entries = await rerunEntries(row.id);
    expect(entries.map((entry) => entry.summary)).toEqual(['rerun requested', 'rerun: not_rerun']);
    expect(entries[1]).toMatchObject({
      key: 'system.operator.act',
      resourceType: 'ci-run',
      resourceId: row.id,
      projectId: project.id,
      actorType: 'SYSTEM',
      actorId: 'operator',
    });
  });
});
