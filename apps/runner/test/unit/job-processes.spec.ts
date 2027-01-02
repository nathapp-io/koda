// apps/runner/test/unit/job-processes.spec.ts
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { CredentialProvider } from '../../src/credentials/broker';
import { createGit } from '../../src/executor/git';
import { HostExecutor } from '../../src/executor/host-executor';
import { jobMarker } from '../../src/executor/job-marker';
import { listMarkedProcesses, type MarkedProcess } from '../../src/executor/job-processes';
import { signalGroup } from '../../src/executor/nax-process';
import { Journal } from '../../src/journal/journal';
import type { JobRow } from '../../src/journal/types';
import { createMemoryLogger } from '../../src/logger';
import { jobDirFor } from '../../src/paths/safe-segment';
import { assignFor } from '../helpers/assign';
import { forgeTokensIn } from '../helpers/forge-tokens';
import { isolateGit, makeOrigin } from '../helpers/git-fixture';
import { NO_APPROVALS } from '../helpers/no-approvals';
import { isNaxSandboxed } from '../helpers/test-environment';
import { makeTempDirs } from '../helpers/tmp';

const tmp = makeTempDirs();
/** A bun process of this spec's own that lives until it is killed. */
const bunLives = (): string[] => [process.execPath, '-e', 'setInterval(() => {}, 1000)'];
const PRD = JSON.stringify({ branchName: 'feat/feat', userStories: [{ id: 'US-001' }] });

beforeAll(() => { isolateGit(); });
afterAll(() => tmp.cleanup());

/** The process of the listing with this pid, if the listing holds it. */
const pidOf = (found: readonly MarkedProcess[], pid: number): MarkedProcess | undefined => found.find((process) => process.pid === pid);
const controlFree = (text: string): boolean => [...text].every((character) => {
  const code = character.codePointAt(0) ?? 0;
  return code >= 0x20 && (code < 0x7f || code > 0x9f);
});

// The listing needs `ps` (and `/proc` on Linux), which the sandbox of a nax session refuses.
describe.skipIf(isNaxSandboxed())('listMarkedProcesses with real processes (operator-leftovers US-003)', () => {
  test('AC-1: answers a detached bun process that carries the marker of a job on its PATH from another directory', async () => {
    const base = await tmp.make('jobs');
    const workspaceRoot = join(base, 'ws');
    const elsewhere = join(base, 'elsewhere');
    await mkdir(elsewhere, { recursive: true });
    const marker = jobMarker(workspaceRoot, 'job-1');
    const proc = Bun.spawn(bunLives(), {
      cwd: elsewhere, detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
      env: { ...process.env, PATH: `${marker}:/usr/bin:/bin` },
    });
    try {
      const found = await listMarkedProcesses(workspaceRoot);
      const mine = pidOf(found, proc.pid);
      expect(mine?.jobIds).toEqual(['job-1']);
      expect(mine?.pid).toBe(proc.pid);
      // comm as ps prints it: a name on Linux, a truncated path on macOS, never long and never with control characters.
      expect(mine?.program.length).toBeGreaterThan(0);
      expect(mine?.program.length).toBeLessThanOrEqual(60);
      expect(controlFree(mine?.program ?? '')).toBe(true);
    } finally {
      proc.kill('SIGKILL');
      await proc.exited;
    }
  });

  test('AC-2: answers a bun process that HostExecutor.spawn started as nax, with the id of its job', async () => {
    const base = await tmp.make('spawn');
    const origin = await makeOrigin(base, 'origin', {
      files: { 'README.md': 'x', 'docs/spec.md': '# spec\n', '.nax/config.json': '{}', '.nax/features/feat/prd.json': PRD },
    });
    const workspaceRoot = join(base, 'ws');
    const naxHome = join(base, 'naxhome');
    const assign = assignFor('PLAN', {
      jobId: 'mjob1',
      repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: origin.url },
    });
    const row: JobRow = Journal.open(':memory:')
      .insertJob({ assign, leaseEpoch: 1, repoKey: 'acme/app', jobDir: jobDirFor(workspaceRoot, assign.jobId) }).row;
    const credentials: CredentialProvider = {
      acquire: async () => ({ ok: true, credentials: { helper: null, binDir: null } }),
      release: async () => undefined,
      freshToken: async () => ({ ok: true, token: 'tok-marker' }),
      forgeTokens: forgeTokensIn(join(base, 's')),
    };
    const ex = new HostExecutor({
      privatePaths: async () => [],
      config: { workspaceRoot, naxCommand: bunLives(), naxHome },
      git: createGit(), log: createMemoryLogger(), nowMs: () => Date.now(),
      credentials, approvals: NO_APPROVALS,
      allowLocalCloneUrls: true,   // the fixture's origin is a `file://` path
    });
    expect((await ex.prepare(row)).ok).toBe(true);
    // The real spawnNax starts the bun process detached, with the marker of the job as the last entry of its PATH.
    const handle = await ex.spawn(row);
    try {
      const found = await listMarkedProcesses(workspaceRoot);
      expect(pidOf(found, handle.pid)?.jobIds).toEqual(['mjob1']);
    } finally {
      signalGroup(handle.pgid, 'SIGKILL');
      await handle.exited;
    }
  });
});
