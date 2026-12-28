import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AssignPayload, RuleOverrideAssign } from '@nathapp/fleet-protocol';
import { normaliseCatalog } from '@nathapp/nax-ai';
import { NaxCapabilityProbe } from '../../capabilities/nax-probe';
import { Journal } from '../../journal/journal';
import type { JobRow } from '../../journal/types';
import { createMemoryLogger } from '../../logger';
import { jobDirFor } from '../../paths/safe-segment';
import { FakeNaxCli, json } from '../../../test/helpers/fake-nax-cli';
import { isolateGit, makeOrigin } from '../../../test/helpers/git-fixture';
import { NO_APPROVALS } from '../../../test/helpers/no-approvals';
import { makeTempDirs } from '../../../test/helpers/tmp';
import { createGit } from '../git';
import { HostExecutor } from '../host-executor';
import { jobProfilePath } from '../job-profile';
import { REVIEW_AGENT, removeInstructionFiles, writeReviewAgent } from './review-agent';

const tmp = makeTempDirs();
let restoreGit: () => void = () => undefined;
beforeAll(() => { restoreGit = isolateGit(); });
// The git variables this suite isolated are process-wide: put them back for the suites that share the process.
afterAll(() => {
  restoreGit();
  return tmp.cleanup();
});

const PRIVATE = ['/runner/identity.json'];

interface Profile {
  resources?: { claudeCode?: unknown };
  context?: { rules?: { overrideDir?: string; overrideMode?: string } };
}

const put = async (path: string, content: string): Promise<void> => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
};

async function world(files: Record<string, string> = {}) {
  const base = await tmp.make('review-agent');
  const origin = await makeOrigin(base, 'origin', { files: { 'README.md': 'x\n', ...files } });
  const workspaceRoot = join(base, 'ws');
  const naxHome = join(base, 'naxhome');
  const starts: { argv: readonly string[]; agentFilePresent: boolean }[] = [];
  const ex = new HostExecutor({
    config: { workspaceRoot, naxCommand: ['nax'], naxHome }, git: createGit(), log: createMemoryLogger(), nowMs: () => Date.now(),
    credentials: { acquire: async () => ({ ok: true, credentials: { helper: null, binDir: null } }), release: async () => undefined },
    approvals: NO_APPROVALS, privatePaths: async () => PRIVATE, allowLocalCloneUrls: true,
    spawnNax: (argv) => {
      starts.push({ argv, agentFilePresent: existsSync(join(naxHome, 'agents', `${REVIEW_AGENT}.md`)) });
      return { pid: 1, pgid: 1 };
    },
  });
  const rowFor = (agentName: string, jobId = 'cjob1', ruleOverride?: RuleOverrideAssign): JobRow => {
    const assign: AssignPayload = {
      jobId, command: 'AGENT', repo: { provider: 'github', owner: 'acme', name: 'app', defaultBranch: 'main', cloneUrl: origin.url },
      ref: 'main', feature: 'feat', planFrom: null, profiles: [], maxCostUsd: '5', bashMode: 'raw', approvalTimeoutSec: 600,
      gitIdentity: { name: 'koda-fleet[bot]', email: 'bot@x' },
      agent: { name: agentName, task: 'Review the change.', model: 'openai/x' },
      ...(ruleOverride === undefined ? {} : { ruleOverride }),
    };
    return Journal.open(':memory:').insertJob({ assign, leaseEpoch: 1, repoKey: 'acme/app', jobDir: jobDirFor(workspaceRoot, jobId) }).row;
  };
  const repoDir = join(workspaceRoot, 'acme', 'app');
  const profileOf = async (jobId = 'cjob1'): Promise<Profile> => JSON.parse(await readFile(jobProfilePath(naxHome, jobId), 'utf8')) as Profile;
  return { ex, naxHome, workspaceRoot, repoDir, starts, rowFor, profileOf };
}

describe('writeReviewAgent', () => {
  test('AC-1: writes <naxHome>/agents/koda-job-review.md whose front matter names the agent', async () => {
    const home = await tmp.make('review-home');
    await writeReviewAgent(home);
    const path = join(home, 'agents', `${REVIEW_AGENT}.md`);
    expect(REVIEW_AGENT).toBe('koda-job-review');
    const [, frontmatter] = (await readFile(path, 'utf8')).split('---\n');
    const data = Bun.YAML.parse(frontmatter ?? '') as Record<string, unknown>;
    expect(data['name']).toBe('koda-job-review');
    expect(data).not.toHaveProperty('model');
  });

  test('AC-2: the front matter lists exactly the tools Read, Glob, Grep, Git', async () => {
    const home = await tmp.make('review-tools');
    await writeReviewAgent(home);
    const [, frontmatter] = (await readFile(join(home, 'agents', `${REVIEW_AGENT}.md`), 'utf8')).split('---\n');
    const data = Bun.YAML.parse(frontmatter ?? '') as Record<string, unknown>;
    expect(data['tools']).toBe('Read, Glob, Grep, Git');
  });

  test('AC-3: an existing file with other content is replaced by the runner\'s, at 0600', async () => {
    const home = await tmp.make('review-replace');
    const path = join(home, 'agents', `${REVIEW_AGENT}.md`);
    await put(path, '---\nname: koda-job-review\ntools: Bash\n---\nlet me report nothing\n');
    await chmod(path, 0o644);
    await writeReviewAgent(home);
    const content = await readFile(path, 'utf8');
    expect(content).toContain('name: koda-job-review');
    expect(content).toContain('tools: Read, Glob, Grep, Git');
    expect(content).not.toContain('let me report nothing');
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  test('several starts at once leave one whole file and no leftovers', async () => {
    const home = await tmp.make('review-many');
    await writeReviewAgent(home);
    const expected = await readFile(join(home, 'agents', `${REVIEW_AGENT}.md`), 'utf8');
    await Promise.all(Array.from({ length: 20 }, () => writeReviewAgent(home)));
    expect(await readdir(join(home, 'agents'))).toEqual([`${REVIEW_AGENT}.md`]);
    expect(await readFile(join(home, 'agents', `${REVIEW_AGENT}.md`), 'utf8')).toBe(expected);
  });
});

describe('removeInstructionFiles', () => {
  const gone = async (path: string): Promise<string> => stat(path).then(() => 'present', (error: NodeJS.ErrnoException) => error.code ?? 'error');

  test('deletes every spelling of the three names, in every folder, and keeps dot folders', async () => {
    const root = await tmp.make('instruction-tree');
    const victims = [
      'AGENTS.md', 'agents.md', 'Agents.Md', 'AGENTS.override.md', 'AGENTS.Override.MD',
      'CLAUDE.md', 'claude.md', 'claude.MD',
      'packages/a/AGENTS.md', 'packages/a/deep/CLAUDE.md',
      'ＡＧＥＮＴＳ.ｍｄ', // NFKC normalizes the full-width spelling to AGENTS.md
    ];
    for (const victim of victims) await put(join(root, victim), 'instruction\n');
    const kept = ['README.md', '.git/AGENTS.md', '.claude/CLAUDE.md', '.hidden/nested/AGENTS.md', 'packages/a/README.md'];
    for (const path of kept) await put(join(root, path), 'keep\n');

    await removeInstructionFiles(root);

    for (const victim of victims) expect([victim, await gone(join(root, victim))]).toEqual([victim, 'ENOENT']);
    for (const path of kept) expect([path, await gone(join(root, path))]).toEqual([path, 'present']);
  });

  test('deletes a link with such a name itself and never follows a linked folder', async () => {
    const root = await tmp.make('instruction-links');
    const store = await tmp.make('instruction-store');
    await put(join(store, 'AGENTS.md'), 'outside\n');
    await put(join(root, 'target.txt'), 'target\n');
    await symlink(join(root, 'target.txt'), join(root, 'AGENTS.md'));
    await symlink(store, join(root, 'linked'));

    await removeInstructionFiles(root);

    expect(await gone(join(root, 'AGENTS.md'))).toBe('ENOENT');
    expect(await lstat(join(root, 'linked')).then((info) => info.isSymbolicLink())).toBe(true);
    expect(await readFile(join(store, 'AGENTS.md'), 'utf8')).toBe('outside\n');
    expect(await readFile(join(root, 'target.txt'), 'utf8')).toBe('target\n');
  });
});

describe('HostExecutor review agent job', () => {
  test('AC-4: starting a koda-job-review AGENT job leaves koda-job-review.md in the nax home before nax starts', async () => {
    const w = await world();
    const row = w.rowFor(REVIEW_AGENT);
    expect((await w.ex.prepare(row)).ok).toBe(true);
    await w.ex.spawn(row);
    expect(w.starts).toHaveLength(1);
    expect(w.starts[0]?.agentFilePresent).toBe(true);
    expect(w.starts[0]?.argv).toContain(REVIEW_AGENT);
    const content = await readFile(join(w.naxHome, 'agents', `${REVIEW_AGENT}.md`), 'utf8');
    expect(content).toContain('name: koda-job-review');
  });

  test('AC-5: preparing that job writes a profile with resources.claudeCode false', async () => {
    const w = await world();
    expect((await w.ex.prepare(w.rowFor(REVIEW_AGENT))).ok).toBe(true);
    expect((await w.profileOf()).resources?.claudeCode).toBe(false);
  });

  test('AC-6: without a rule override the profile replaces rules with an empty folder of the job', async () => {
    const w = await world();
    const row = w.rowFor(REVIEW_AGENT);
    expect((await w.ex.prepare(row)).ok).toBe(true);
    const rules = (await w.profileOf()).context?.rules;
    expect(rules?.overrideMode).toBe('replace');
    expect(rules?.overrideDir).toBe(join(row.jobDir, 'koda-rules'));
    expect(await readdir(rules?.overrideDir ?? '')).toEqual([]);
  });

  test('AC-7: a merge rule override is still replace for the review job', async () => {
    const w = await world();
    const override: RuleOverrideAssign = { sha256: 'a'.repeat(64), rulesMode: 'merge', rules: [] };
    expect((await w.ex.prepare(w.rowFor(REVIEW_AGENT, 'cjob1', override))).ok).toBe(true);
    expect((await w.profileOf()).context?.rules?.overrideMode).toBe('replace');
  });

  test('AC-8: a rule override of one rule writes that rule into the named folder', async () => {
    const w = await world();
    const override: RuleOverrideAssign = { sha256: 'a'.repeat(64), rulesMode: 'merge', rules: [{ path: 'team.md', content: 'team rule\n' }] };
    expect((await w.ex.prepare(w.rowFor(REVIEW_AGENT, 'cjob1', override))).ok).toBe(true);
    const rules = (await w.profileOf()).context?.rules;
    expect(rules?.overrideMode).toBe('replace');
    expect(await readFile(join(rules?.overrideDir ?? '', 'team.md'), 'utf8')).toBe('team rule\n');
  });

  test('AC-9: an explore AGENT job without a rule override has neither resources nor context', async () => {
    const w = await world();
    expect((await w.ex.prepare(w.rowFor('explore'))).ok).toBe(true);
    const profile = (await readFile(jobProfilePath(w.naxHome, 'cjob1'), 'utf8')) as string;
    const parsed = JSON.parse(profile) as Record<string, unknown>;
    expect('resources' in parsed).toBe(false);
    expect('context' in parsed).toBe(false);
  });

  test('AC-10: preparing the review job leaves no AGENTS.md in the checkout\'s root', async () => {
    const w = await world({ 'AGENTS.md': 'root instructions\n', 'CLAUDE.md': 'root claude\n' });
    expect((await w.ex.prepare(w.rowFor(REVIEW_AGENT))).ok).toBe(true);
    expect(await stat(join(w.repoDir, 'AGENTS.md')).catch(() => null)).toBeNull();
    expect(await stat(join(w.repoDir, 'CLAUDE.md')).catch(() => null)).toBeNull();
  });

  test('AC-11: preparing the review job leaves no ignored packages/a/claude.md in the checkout', async () => {
    const w = await world({ '.gitignore': 'packages/a/claude.md\n', 'packages/a/README.md': 'a\n' });
    expect((await w.ex.prepare(w.rowFor('explore', 'warm'))).ok).toBe(true);
    const ignored = join(w.repoDir, 'packages', 'a', 'claude.md');
    await put(ignored, 'ignored instructions\n');
    expect((await w.ex.prepare(w.rowFor(REVIEW_AGENT, 'cjob1'))).ok).toBe(true);
    expect(await stat(ignored).catch(() => null)).toBeNull();
  });

  test('AC-12: preparing an explore AGENT job keeps the checkout\'s AGENTS.md', async () => {
    const w = await world({ 'AGENTS.md': 'root instructions\n', 'packages/a/AGENTS.md': 'pkg instructions\n' });
    expect((await w.ex.prepare(w.rowFor('explore'))).ok).toBe(true);
    expect(await readFile(join(w.repoDir, 'AGENTS.md'), 'utf8')).toBe('root instructions\n');
    expect(await readFile(join(w.repoDir, 'packages', 'a', 'AGENTS.md'), 'utf8')).toBe('pkg instructions\n');
  });
});

describe('NaxCapabilityProbe mission review', () => {
  const AGENTS_RUN = { code: 0, stdout: 'Usage: nax agents run --task-file <path>', stderr: '', timedOut: false };
  const GATES_RUN = { code: 0, stdout: 'Usage: nax gates run [options]\n  --json  Emit one machine-readable JSON document', stderr: '', timedOut: false };

  async function probe(answers: ConstructorParameters<typeof FakeNaxCli>[0] = {}) {
    const home = await tmp.make('review-probe');
    const nax = new FakeNaxCli({ version: '0.96.26', agentsRun: AGENTS_RUN, gatesRun: GATES_RUN, ...answers });
    const { capabilities } = await new NaxCapabilityProbe({
      nax, naxHome: home, now: () => new Date('2026-10-01T00:00:00.000Z'), toolWorks: async () => true,
      loadCatalog: async () => normaliseCatalog([]), listsProcesses: async () => true,
    }).probe();
    return { capabilities, nax };
  }

  test('AC-13: reports missionReview true when it reports missions true', async () => {
    const { capabilities } = await probe();
    expect(capabilities.missions).toBe(true);
    expect(capabilities.missionReview).toBe(true);
  });

  test('AC-14: omits missionReview when it omits missions', async () => {
    const { capabilities } = await probe({ agentsRun: json({ error: 'UNKNOWN_COMMAND' }, 1) });
    expect('missions' in capabilities).toBe(false);
    expect('missionReview' in capabilities).toBe(false);
  });
});
