/**
 * A mission phase from checkout to push: real git over authenticated HTTP, the real executor, job run, credential
 * broker and token cache, and a stand-in nax. No API and no database: a stand-in sync loop answers token requests.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AssignPayload, SnapshotEventPayload, StateEventPayload, TokenRequest } from '@nathapp/fleet-protocol';
import { CredentialBroker } from '../../src/credentials/broker';
import { TokenCache } from '../../src/credentials/token-cache';
import { createGit } from '../../src/executor/git';
import { HostExecutor } from '../../src/executor/host-executor';
import { Journal } from '../../src/journal/journal';
import { createMemoryLogger } from '../../src/logger';
import { jobDirFor } from '../../src/paths/safe-segment';
import { JobRun } from '../../src/supervisor/job-run';
import { RepoMutex } from '../../src/supervisor/repo-mutex';
import { systemNow, systemSleep } from '../../src/time';
import { FakeLogShipping } from '../helpers/fake-log-shipping';
import { git as sh, isolateGit, makeOrigin, pushCommit } from '../helpers/git-fixture';
import { createGitHttp } from '../helpers/git-http';
import { NO_APPROVALS } from '../helpers/no-approvals';
import { makeTempDirs } from '../helpers/tmp';

const tmp = makeTempDirs();
const socketDirs: string[] = [];
beforeAll(() => isolateGit());
afterAll(async () => {
  await Promise.all(socketDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  await tmp.cleanup();
});

const BRANCH = 'mission/demo';
const CI = '.github/workflows/ci.yml';
const READ = 'stand-in-read';
const WRITE = 'stand-in-write';
const SELF = [process.execPath, join(import.meta.dir, '..', '..', 'src', 'main.ts')];

/** `nax agents run` does what `scenario.json` says in the clone; `nax gates run` runs its `gate` script there. */
const STAND_IN_NAX = `
const { dirname, join } = require('node:path');
const fs = require('node:fs');
const scenario = JSON.parse(fs.readFileSync(join(__dirname, 'scenario.json'), 'utf8'));
const sh = (script) => Bun.spawnSync(['sh', '-c', script], { stdout: 'ignore', stderr: 'inherit' });
if (process.argv[2] === 'agents') {
  sh(scenario.agent);
  if (scenario.writer) {
    const writer = Bun.spawn(['sh', '-c', 'while true; do echo more >> written-later.txt; sleep 0.05; done'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', detached: true });
    fs.writeFileSync(join(__dirname, 'writer.pid'), String(writer.pid));
    writer.unref();
  }
  console.log(JSON.stringify({ agent: 'koda-job-phase', status: 'completed', output: 'built it', deniedAsks: [], costUsd: 0.25 }));
} else {
  if (scenario.gate) sh(scenario.gate);
  fs.appendFileSync(join(__dirname, 'gate-runs'), 'run\\n');
  console.log(JSON.stringify({ gates: [{ name: 'test', status: scenario.exit === 0 ? 'passed' : 'failed' }] }));
  process.exitCode = scenario.exit;
}
`;

interface Scenario {
  readonly agent: string;
  readonly gate?: string;
  readonly writer?: boolean;
  readonly exit: number;
}

/** Fetches take either token; a push takes the one that can push. */
function startRemote(root: string) {
  const reading = createGitHttp(root, { username: 'x-access-token', password: () => READ });
  const writing = createGitHttp(root, { username: 'x-access-token', password: () => WRITE });
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const push = /receive-pack/.test(req.url);
      return (await (push ? writing : reading).handle(req)) ?? new Response('not found', { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, pushes: writing.requests, stop: () => { server.stop(true); } };
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function world(scenario: Scenario) {
  const base = await tmp.make('phase-job');
  const socketDir = await mkdtemp('/tmp/kp-');
  socketDirs.push(socketDir);
  const origin = await makeOrigin(join(base, 'remotes'), 'app', { files: { 'README.md': 'x\n', [CI]: 'on: push\n' } });
  const other = await makeOrigin(join(base, 'remotes'), 'other', { files: { 'README.md': 'x\n' } });
  const remote = startRemote(join(base, 'remotes'));
  const naxDir = join(base, 'nax');
  await mkdir(naxDir);
  await writeFile(join(naxDir, 'nax.js'), STAND_IN_NAX);
  await writeFile(join(naxDir, 'scenario.json'), JSON.stringify(scenario));
  const workspaceRoot = join(base, 'ws');
  const assign: AssignPayload = {
    jobId: 'cjob1', command: 'PHASE', repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: `${remote.url}/app.git` },
    ref: BRANCH, feature: 'demo', planFrom: null, profiles: [], maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600,
    gitIdentity: { name: 'phase-bot', email: 'phase-bot@koda.test' },
    phase: { branch: BRANCH, missionName: 'demo', number: 1, task: 't', model: 'p/m', timeoutSec: 900, protectedPaths: ['.github/workflows/**'] },
  };
  const journal = Journal.open(join(base, 'journal.sqlite'), systemNow);
  journal.insertJob({ assign, leaseEpoch: 1, repoKey: 'acme/app', jobDir: jobDirFor(workspaceRoot, assign.jobId) });
  const mirrors = join(base, 'mirrors');
  const timeline: string[] = [];
  const writerPid = async (): Promise<number | null> => Number(await readFile(join(naxDir, 'writer.pid'), 'utf8').catch(() => '')) || null;

  /** One daemon: its token cache, broker, executor and run, over the same journal and folders. */
  function daemon(options: { grantPush?: boolean } = {}) {
    const tokens = new TokenCache({ refreshMarginMs: 240_000, cooldownMs: 30_000 });
    const broker = new CredentialBroker({ tokens, socketDir, runnerId: 'r1', selfCommand: SELF, nowMs: () => Date.now(), sleep: systemSleep, timing: { waitMs: 30_000, serveWaitMs: 20_000, pollMs: 20 } });
    const log = createMemoryLogger();
    const executor = new HostExecutor({
      config: { workspaceRoot, naxCommand: ['bun', join(naxDir, 'nax.js')], naxHome: join(base, 'naxhome') }, git: createGit(), log,
      nowMs: () => Date.now(), credentials: broker, approvals: NO_APPROVALS, privatePaths: async () => [], allowLocalCloneUrls: true,
      phaseMirrorRoot: mirrors,
    });
    const endLeftovers = executor.endLeftovers.bind(executor);
    executor.endLeftovers = async (job) => {
      const outcome = await endLeftovers(job);
      timeline.push(`leftovers ended: ${outcome.ok}`);
      return outcome;
    };
    const sync = setInterval(() => {
      const requests: TokenRequest[] = tokens.requests(Date.now());
      if (requests.length === 0) return;
      const push = requests.some((request) => request.push === true);
      if (push) {
        const row = journal.getJob('cjob1', 1);
        const runs = existsSync(join(naxDir, 'gate-runs'));
        timeline.push(`asked: push, mixed ${requests.some((r) => r.push !== true)}, gates ran ${runs}, gate alive ${row?.pid != null && alive(row.pid)}`);
        if (options.grantPush === false) return;
      } else timeline.push('asked: read');
      tokens.apply(requests, requests.map((request) => ({
        jobId: request.jobId, token: request.push === true ? WRITE : READ, username: 'x-access-token' as const, expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })), [], Date.now());
    }, 10);
    const run = new JobRun({
      journal, executor, mutex: new RepoMutex(), uploader: { upload: async () => ({ kind: 'ok' }) }, log, now: systemNow, sleep: systemSleep,
      logs: new FakeLogShipping(), tuning: { statusPollMs: 50, killGraceMs: 2_000, ackPollMs: 25, uploadAckWaitMs: 0, logDrainTimeoutMs: 1_000 },
    }, 'cjob1', 1);
    const stop = async () => {
      clearInterval(sync);
      await broker.closeAll();
    };
    return { run, tokens, stop, executor };
  }

  const events = () => journal.pendingEvents('cjob1', 1, 1_000);
  const lastState = () => events().filter((event) => event.type === 'state').at(-1)?.payload as StateEventPayload | undefined;
  const reported = () => events().filter((event) => event.type === 'snapshot').at(-1)?.payload as SnapshotEventPayload | undefined;
  const remoteHead = () => sh(origin.dir, 'rev-parse', '-q', '--verify', `refs/heads/${BRANCH}`).catch(() => null);
  const gateRuns = async () => (await readFile(join(naxDir, 'gate-runs'), 'utf8').catch(() => '')).split('\n').filter((line) => line !== '').length;
  const close = () => { remote.stop(); };
  return { base, origin, other, remote, journal, daemon, timeline, lastState, reported, remoteHead, gateRuns, writerPid, close, workspaceRoot };
}

async function runPhase(scenario: Scenario) {
  const w = await world(scenario);
  const d = w.daemon();
  try {
    await d.run.start('prepare');
  } finally {
    await d.stop();
    w.close();
  }
  return { ...w, tokens: d.tokens };
}

const BUILD = 'echo built > built.ts && git add -A && git commit -qm built && echo left > left.ts';
const PUSH_ASKED = 'asked: push, mixed false, gates ran true, gate alive false';

describe('a mission phase, checkout to push', () => {
  test('green: pushed with a token asked for only after every process of the job ended', async () => {
    const w = await runPhase({ agent: BUILD, exit: 0 });
    expect(w.lastState()).toEqual({ to: 'COMPLETED' });
    const head = await w.remoteHead();
    expect(head).not.toBeNull();
    expect(w.reported()).toEqual({
      resultBranch: BRANCH, resultSha: head ?? '', costSpentUsd: '0.2500',
      phaseResult: { outcome: 'green', gates: [{ name: 'test', status: 'passed' }], violations: [], progressed: true, output: 'built it', costUsd: '0.2500' },
    });
    expect(await sh(w.origin.dir, 'ls-tree', '--name-only', `refs/heads/${BRANCH}`)).toBe('.github\nREADME.md\nbuilt.ts\nleft.ts');
    const push = w.timeline.indexOf(PUSH_ASKED);
    expect(w.timeline.filter((entry) => entry.startsWith('asked: push'))).toEqual([PUSH_ASKED]);
    // After the agent, after the gates, and once more right before the push.
    expect(w.timeline.slice(0, push).filter((entry) => entry === 'leftovers ended: true')).toHaveLength(3);
    expect(w.timeline.slice(push + 1)).not.toContain('asked: read');
    expect(w.tokens.requests(Date.now())).toEqual([]);
    expect(w.tokens.wanted('cjob1', 1)).toBe(false);
    expect(existsSync(join(w.workspaceRoot, '.phase', 'cjob1'))).toBe(false);
  }, 120_000);

  test('red: pushed and reported as red', async () => {
    const w = await runPhase({ agent: BUILD, exit: 2 });
    expect(w.lastState()).toEqual({ to: 'COMPLETED' });
    expect(w.reported()?.phaseResult?.outcome).toBe('red');
    expect(w.reported()?.resultSha).toBe((await w.remoteHead()) ?? 'not pushed');
  }, 120_000);

  test('a violation: nothing is pushed and no push token is asked for', async () => {
    const w = await runPhase({ agent: `echo 'on: never' > ${CI} && git commit -qam ci`, exit: 0 });
    expect(w.lastState()).toEqual({ to: 'COMPLETED' });
    expect(w.reported()?.phaseResult).toMatchObject({ outcome: 'protected_paths', violations: [CI] });
    expect(w.reported()?.resultSha).toBeUndefined();
    expect(await w.remoteHead()).toBeNull();
    expect(w.timeline.filter((entry) => entry.startsWith('asked: push'))).toEqual([]);
    expect(w.remote.pushes).toEqual([]);
  }, 120_000);

  test('a background writer the agent left is ended, and settings put into the clone do not move the push', async () => {
    const w = await world({ agent: BUILD, writer: true, exit: 0 });
    const gate = `git config url.${w.other.url}.insteadOf ${w.remote.url}/app.git && git config remote.origin.pushurl ${w.other.url}`;
    await writeFile(join(w.base, 'nax', 'scenario.json'), JSON.stringify({ agent: BUILD, gate, writer: true, exit: 0 }));
    const before = await sh(w.other.dir, 'for-each-ref');
    const d = w.daemon();
    try {
      await d.run.start('prepare');
    } finally {
      await d.stop();
      w.close();
    }
    expect(w.lastState()).toEqual({ to: 'COMPLETED' });
    const pid = await w.writerPid();
    expect(pid).not.toBeNull();
    expect(alive(pid ?? 0)).toBe(false);
    expect(await sh(w.other.dir, 'for-each-ref')).toBe(before);
    expect(w.reported()?.resultSha).toBe((await w.remoteHead()) ?? 'not pushed');
  }, 120_000);

  test('a person pushed meanwhile: diverged, their commit stays', async () => {
    const w = await world({ agent: BUILD, exit: 0 });
    const gate = join(w.base, 'theirs');
    const d = w.daemon();
    const endLeftovers = d.executor.endLeftovers.bind(d.executor);
    let theirs = '';
    d.executor.endLeftovers = async (job) => {
      if (theirs === '' && existsSync(join(w.base, 'nax', 'gate-runs'))) {
        await mkdir(gate, { recursive: true });
        theirs = await pushCommit(gate, w.origin.url, BRANCH, 'theirs.txt', 't\n');
      }
      return endLeftovers(job);
    };
    try {
      await d.run.start('prepare');
    } finally {
      await d.stop();
      w.close();
    }
    expect(w.lastState()).toEqual({ to: 'FAILED', reason: 'push: diverged' });
    expect(await w.remoteHead()).toBe(theirs);
    expect(w.reported()?.resultSha).toBeUndefined();
  }, 120_000);

  test('a gate that rewrites what was judged gets nothing pushed', async () => {
    const w = await world({ agent: BUILD, exit: 0 });
    const state = join(w.workspaceRoot, '.jobs', 'cjob1', 'phase-state.json');
    const gate = `sed -i.bak 's/"startSha":"[0-9a-f]*"/"startSha":"${'f'.repeat(40)}"/' ${state}`;
    await writeFile(join(w.base, 'nax', 'scenario.json'), JSON.stringify({ agent: BUILD, gate, exit: 0 }));
    const d = w.daemon();
    try {
      await d.run.start('prepare');
    } finally {
      await d.stop();
      w.close();
    }
    expect(w.lastState()).toEqual({ to: 'FAILED', reason: 'push: commit changed' });
    expect(await w.remoteHead()).toBeNull();
    expect(w.timeline.filter((entry) => entry.startsWith('asked: push'))).toEqual([]);
  }, 120_000);

  test('a daemon that restarts between the gates and the push pushes once and runs the gates once', async () => {
    const w = await world({ agent: BUILD, exit: 0 });
    const first = w.daemon({ grantPush: false });
    const running = first.run.start('prepare');
    while (!w.timeline.some((entry) => entry.startsWith('asked: push'))) await systemSleep(20);
    first.run.halt();
    await first.stop();
    await running;
    expect(await w.remoteHead()).toBeNull();

    const second = w.daemon();
    try {
      await second.run.start('finish');
    } finally {
      await second.stop();
      w.close();
    }
    expect(w.lastState()).toEqual({ to: 'COMPLETED' });
    expect(await w.gateRuns()).toBe(1);
    expect(w.reported()?.resultSha).toBe((await w.remoteHead()) ?? 'not pushed');
  }, 120_000);
});
