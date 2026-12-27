import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { NAX_TRIGGER_NAMES } from '../approvals/nax-triggers';
import { makeTempDirs } from '../../test/helpers/tmp';
import { addMasksToJobProfile, removeMasksFromJobProfile, deleteJobProfile, jobProfileContent, jobProfileName, jobProfilePath, projectNameFor, readProfileAllowWrite, readProfileDenyRead, sweepOrphanProfiles, writeJobProfile } from './job-profile';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());
const sha8 = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 8);
const NAX_NAME = /^[a-z0-9_-]+$/;
const QUALITY = { extraStripEnvVars: ['KODA_PROVIDER_CRED_SOCKET'] };
/** Every profile holds the list, empty or not: the fix step reads it back. */
const DENIED = { sandbox: { filesystem: { denyRead: [], allowWrite: [] } } };

describe('projectNameFor (design §2 step 5)', () => {
  test('lowercases, replaces other characters with -, appends the first 8 hex of SHA-256(owner/repo)', () => {
    expect(projectNameFor('Foo.Bar', 'My.Repo')).toBe(`foo-bar-my-repo-${sha8('Foo.Bar/My.Repo')}`);
    expect(projectNameFor('infra/team', 'deploy')).toBe(`infra-team-deploy-${sha8('infra/team/deploy')}`);
  });
  test('a 100-character name is truncated to 55 characters plus -hash8 (at most 64) and stays valid for nax', () => {
    const name = projectNameFor('a'.repeat(50), 'r'.repeat(100));
    expect(name).toHaveLength(64);
    expect(name).toMatch(NAX_NAME);
    expect(name.endsWith(`-${sha8(`${'a'.repeat(50)}/${'r'.repeat(100)}`)}`)).toBe(true);
  });
  test('leading -, _ and . are stripped so the name never starts with . or _', () => {
    const name = projectNameFor('acme', '.github');
    expect(name).toBe(`acme--github-${sha8('acme/.github')}`);
    const dotted = projectNameFor('._x', '__y');
    expect(dotted[0]).not.toMatch(/[._]/);
    expect(dotted).toMatch(NAX_NAME);
  });
  test('an all-symbol name falls back to "repo"; distinct repos with the same slug get distinct names', () => {
    expect(projectNameFor('...', '---')).toMatch(/^repo-[0-9a-f]{8}$/);
    expect(projectNameFor('a.b', 'c')).not.toBe(projectNameFor('a-b', 'c'));
  });
});

describe('forced sandbox overlay (review-1119 US-001)', () => {
  test('AC-1: a sandboxed profile has only execution.sandbox.enabled', () => {
    expect(jobProfileContent('/out', 'p', undefined, undefined, { denyRead: [], allowWrite: [], sandbox: true }).execution)
      .toEqual({ sandbox: { enabled: true, filesystem: { denyRead: [], allowWrite: [] } } });
  });

  test('AC-2/3: sandbox coexists with gated relay approvals', () => {
    const gatedRelay = { bashMode: 'gated' as const, approvalTimeoutSec: 60, endpoint: { url: 'http://127.0.0.1/ask', secret: 's'.repeat(64) } };
    const execution = jobProfileContent('/out', 'p', gatedRelay, undefined, { denyRead: [], allowWrite: [], sandbox: true }).execution;
    expect(execution).toMatchObject({ sandbox: { enabled: true }, bashApproval: 'gated' });
    expect(execution).toEqual({ sandbox: { enabled: true, filesystem: { denyRead: [], allowWrite: [] } }, bashApproval: 'gated', approvalTimeout: 60_000 });
  });
});

describe('relay overlay (spec §4.1, plan D275)', () => {
  let naxHome!: string;
  beforeEach(async () => { naxHome = await tmp.make('profile-relay'); });
  const relay = { bashMode: 'escalate' as const, approvalTimeoutSec: 90, endpoint: { url: 'http://127.0.0.1:43210/ask', secret: 'f'.repeat(64) } };

  test('a raw job keeps the bare overlay', () => {
    expect(jobProfileContent('/out', 'acme-app-1234abcd', undefined, undefined, { denyRead: [], allowWrite: [] })).toEqual({ outputDir: '/out', name: 'acme-app-1234abcd', quality: QUALITY, execution: DENIED });
  });

  test('AC-1: includes the bot cost limit', () => {
    expect(jobProfileContent('/out', 'p', undefined, 2.5, { denyRead: [], allowWrite: [] })).toEqual({ outputDir: '/out', name: 'p', bot: { costLimit: 2.5 }, quality: QUALITY, execution: DENIED });
  });

  test('a cost limit preserves relay overlay keys', () => {
    expect(jobProfileContent('/out', 'p', relay, 2.5, { denyRead: [], allowWrite: [] })).toMatchObject({
      bot: { costLimit: 2.5 }, execution: { bashApproval: 'escalate', approvalTimeout: 90_000 }, interaction: { plugin: 'webhook' },
    });
  });

  test('a relayed job sets bash approval, the webhook plugin and silences every trigger', () => {
    expect(jobProfileContent('/out', 'p', relay, undefined, { denyRead: [], allowWrite: [] })).toEqual({
      outputDir: '/out', name: 'p', quality: QUALITY,
      execution: { ...DENIED, bashApproval: 'escalate', approvalTimeout: 90_000 },
      interaction: {
        plugin: 'webhook',
        config: { url: 'http://127.0.0.1:43210/ask', secret: 'f'.repeat(64), requireSecret: true, callbackPort: 0 },
        triggers: Object.fromEntries(NAX_TRIGGER_NAMES.map((n) => [n, false])),
      },
    });
  });

  test('the written profile is mode 0600 (it now holds a secret)', async () => {
    const path = await writeJobProfile(naxHome, 'j1', '/out', 'p', { denyRead: [], allowWrite: [], relay });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(path, 'utf8')).interaction.config.secret).toBe('f'.repeat(64));
  });
});

describe('command environment overlay', () => {
  const relay = { bashMode: 'gated', approvalTimeoutSec: 60, endpoint: { url: 'http://127.0.0.1:1', secret: 's' } } as const;

  // toEqual also proves stripEnvVars is absent: nax replaces that list, so setting it would drop the repository's own.
  test.each([['without a relay', undefined], ['with a relay', relay]] as const)('hides the provider key socket from commands %s', (_name, overlay) => {
    const { quality } = jobProfileContent('/out', 'p', overlay, undefined, { denyRead: [], allowWrite: [] }) as { quality: Record<string, unknown> };
    expect(quality).toEqual(QUALITY);
  });
});

describe('agent model aliases overlay (fleet-agent-job US-008)', () => {
  let naxHome!: string;
  beforeEach(async () => { naxHome = await tmp.make('profile-agent'); });
  const relay = { bashMode: 'escalate' as const, approvalTimeoutSec: 600, endpoint: { url: 'http://127.0.0.1:1/ask', secret: 's'.repeat(64) } };

  test('AC-1: modelAliases { reviewer: "acp:claude" } becomes agent.modelAliases on the profile', () => {
    const profile = jobProfileContent('/out', 'p', undefined, undefined, { denyRead: [], allowWrite: [], modelAliases: { reviewer: 'acp:claude' } });
    expect(profile.agent).toEqual({ modelAliases: { reviewer: 'acp:claude' } });
    expect((profile.agent as { modelAliases: Record<string, string> }).modelAliases).toEqual({ reviewer: 'acp:claude' });
    expect(profile).toMatchObject({ outputDir: '/out', name: 'p' });
  });

  test('AC-2: absent and empty aliases both leave no agent key at all', () => {
    for (const aliases of [undefined, {}]) {
      const profile = jobProfileContent('/out', 'p', undefined, undefined, { denyRead: [], allowWrite: [], modelAliases: aliases });
      expect('agent' in profile).toBe(false);
      expect(profile).toEqual({ outputDir: '/out', name: 'p', quality: QUALITY, execution: DENIED });
    }
  });

  test('AC-14: the bot cost limit keeps its exact shape when the aliases argument is omitted', () => {
    expect(jobProfileContent('/out', 'repo', undefined, 5, { denyRead: [], allowWrite: [] })).toEqual({ outputDir: '/out', name: 'repo', bot: { costLimit: 5 }, quality: QUALITY, execution: DENIED });
    expect('agent' in jobProfileContent('/out', 'repo', undefined, 5, { denyRead: [], allowWrite: [] })).toBe(false);
  });

  test('aliases coexist with the relay overlay and the bot cost limit', () => {
    expect(jobProfileContent('/out', 'p', relay, 2.5, { denyRead: [], allowWrite: [], modelAliases: { reviewer: 'acp:claude' } })).toMatchObject({
      bot: { costLimit: 2.5 },
      execution: { bashApproval: 'escalate', approvalTimeout: 600_000 },
      interaction: { plugin: 'webhook' },
      agent: { modelAliases: { reviewer: 'acp:claude' } },
    });
  });

  test('writeJobProfile writes the aliases, and an empty map writes no agent key', async () => {
    const path = await writeJobProfile(naxHome, 'j1', '/out', 'p', { denyRead: [], allowWrite: [], modelAliases: { reviewer: 'acp:claude' } });
    expect(JSON.parse(await readFile(path, 'utf8')).agent).toEqual({ modelAliases: { reviewer: 'acp:claude' } });
    await writeJobProfile(naxHome, 'j1', '/out', 'p', { denyRead: [], allowWrite: [], modelAliases: {} });
    expect('agent' in JSON.parse(await readFile(path, 'utf8'))).toBe(false);
  });
});

describe('rule override context overlay (fleet #370 US-009)', () => {
  const context = {
    rules: { overrideDir: '/j/koda-rules', overrideMode: 'replace' as const },
    projectContext: { file: '/j/koda-context.md', mode: 'replace' as const },
  };

  test('AC-11: the profile carries the rules directory and the project context', () => {
    const profile = jobProfileContent('/out', 'p', undefined, undefined, { denyRead: [], allowWrite: [], context });
    expect(profile.context).toEqual(context);
  });

  test('AC-12: a job without an override keeps no context key', () => {
    expect('context' in jobProfileContent('/out', 'p', undefined, undefined, { denyRead: [], allowWrite: [] })).toBe(false);
    expect(jobProfileContent('/out', 'p', undefined, undefined, { denyRead: [], allowWrite: [] })).toEqual({ outputDir: '/out', name: 'p', quality: QUALITY, execution: DENIED });
  });

  test('the context overlay keeps the relay, the cost limit and the model aliases', () => {
    const relay = { bashMode: 'escalate' as const, approvalTimeoutSec: 90, endpoint: { url: 'http://127.0.0.1:43210/ask', secret: 'f'.repeat(64) } };
    expect(jobProfileContent('/out', 'p', relay, 2.5, { denyRead: [], allowWrite: [], modelAliases: { reviewer: 'acp:claude' }, context })).toMatchObject({
      bot: { costLimit: 2.5 }, agent: { modelAliases: { reviewer: 'acp:claude' } }, context,
    });
  });

  test('an override without a project context carries only the rules', () => {
    const profile = jobProfileContent('/out', 'p', undefined, undefined, { denyRead: [], allowWrite: [], context: { rules: { overrideDir: '/j/koda-rules', overrideMode: 'merge' } } });
    expect(profile.context).toEqual({ rules: { overrideDir: '/j/koda-rules', overrideMode: 'merge' } });
  });

  test('writeJobProfile writes the context into the profile file', async () => {
    const home = await tmp.make('profile-context');
    const path = await writeJobProfile(home, 'j1', '/out', 'p', { denyRead: [], allowWrite: [], context });
    expect(JSON.parse(await readFile(path, 'utf8')).context).toEqual(context);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });
});

describe('publish overlay (flow-handoff US-007)', () => {
  let naxHome!: string;
  beforeEach(async () => { naxHome = await tmp.make('profile-publish'); });
  const relay = { bashMode: 'escalate' as const, approvalTimeoutSec: 90, endpoint: { url: 'http://127.0.0.1:43210/ask', secret: 'f'.repeat(64) } };

  test('AC-10: publishPr true makes the profile publish the PR', () => {
    const profile = jobProfileContent('/out', 'project', undefined, undefined, { denyRead: [], allowWrite: [], publishPr: true });
    expect(profile.workflow).toEqual({ publish: 'pr' });
  });

  test('the publish overlay reaches a relayed profile too', () => {
    const profile = jobProfileContent('/out', 'p', relay, 2.5, { denyRead: [], allowWrite: [], publishPr: true });
    expect(profile.workflow).toEqual({ publish: 'pr' });
    expect(profile).toMatchObject({ bot: { costLimit: 2.5 }, execution: { bashApproval: 'escalate' } });
  });

  test('a job without publishPr keeps no workflow key', () => {
    expect('workflow' in jobProfileContent('/out', 'p', undefined, undefined, { denyRead: [], allowWrite: [] })).toBe(false);
    expect(jobProfileContent('/out', 'p', undefined, undefined, { denyRead: [], allowWrite: [] })).toEqual({ outputDir: '/out', name: 'p', quality: QUALITY, execution: DENIED });
  });

  test('publishPr false keeps no workflow key', () => {
    expect('workflow' in jobProfileContent('/out', 'p', undefined, undefined, { denyRead: [], allowWrite: [], publishPr: false })).toBe(false);
  });

  test('writeJobProfile writes the publish overlay into the profile file', async () => {
    const path = await writeJobProfile(naxHome, 'j1', '/out', 'p', { denyRead: [], allowWrite: [], publishPr: true });
    expect(JSON.parse(await readFile(path, 'utf8')).workflow).toEqual({ publish: 'pr' });
    await writeJobProfile(naxHome, 'j1', '/out', 'p', { denyRead: [], allowWrite: [] });
    expect('workflow' in JSON.parse(await readFile(path, 'utf8'))).toBe(false);
  });
});

describe('job profile file', () => {
  test('names and paths', () => {
    expect(jobProfileName('cabc123')).toBe('koda-job-cabc123');
    expect(jobProfilePath('/n', 'cabc123')).toBe(join('/n', 'profiles', 'koda-job-cabc123.json'));
    expect(() => jobProfileName('../x')).toThrow();
  });
  test('writes the bare profile, replaces atomically, deletes idempotently', async () => {
    const home = await tmp.make('nax');
    const path = await writeJobProfile(home, 'j1', '/out/j1/nax-out', 'acme-app-12345678', { denyRead: [], allowWrite: [] });
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ outputDir: '/out/j1/nax-out', name: 'acme-app-12345678', quality: QUALITY, execution: DENIED });
    await writeJobProfile(home, 'j1', '/out/other', 'n', { denyRead: [], allowWrite: [] });
    expect(JSON.parse(await readFile(path, 'utf8')).outputDir).toBe('/out/other');
    await deleteJobProfile(home, 'j1');
    await expect(stat(path)).rejects.toThrow();
    await deleteJobProfile(home, 'j1');
  });
  test('sweepOrphanProfiles removes koda-job profiles of unknown jobs and nothing else', async () => {
    const home = await tmp.make('nax');
    await mkdir(join(home, 'profiles'), { recursive: true });
    for (const f of ['koda-job-live.json', 'koda-job-dead.json', 'machine.json', 'koda-job-notes.txt']) await writeFile(join(home, 'profiles', f), '{}');
    expect(await sweepOrphanProfiles(home, new Set(['live']))).toEqual(['koda-job-dead.json']);
    await expect(stat(join(home, 'profiles', 'koda-job-dead.json'))).rejects.toThrow();
    for (const f of ['koda-job-live.json', 'machine.json', 'koda-job-notes.txt']) await stat(join(home, 'profiles', f));
    expect(await sweepOrphanProfiles(join(home, 'missing'), new Set())).toEqual([]);
  });
});

describe('paths a sandboxed command may not read', () => {
  test('keeps the other sandbox keys', () => {
    const execution = jobProfileContent('/out', 'p', undefined, undefined, { denyRead: ['/runner/journal.db'], allowWrite: [], sandbox: true }).execution;
    expect(execution).toEqual({ sandbox: { enabled: true, filesystem: { denyRead: ['/runner/journal.db'], allowWrite: [] } } });
  });

  test('are written for an unforced sandbox too, without enabling it', () => {
    const execution = jobProfileContent('/out', 'p', undefined, undefined, { denyRead: ['/runner/journal.db'], allowWrite: [], sandbox: false }).execution;
    expect(execution).toEqual({ sandbox: { filesystem: { denyRead: ['/runner/journal.db'], allowWrite: [] } } });
  });

  test('are read back from the job profile; a profile without them, or none, answers null', async () => {
    const naxHome = await tmp.make('profile-deny');
    await writeJobProfile(naxHome, 'j1', '/out', 'p', { denyRead: ['a', '/b'], allowWrite: [], sandbox: true });
    expect(await readProfileDenyRead(naxHome, 'j1')).toEqual(['a', '/b']);
    await writeFile(jobProfilePath(naxHome, 'j2'), '{}');
    expect(await readProfileDenyRead(naxHome, 'j2')).toBeNull();
    await writeJobProfile(naxHome, 'j3', '/out', 'p', { denyRead: [], allowWrite: [] });
    expect(await readProfileDenyRead(naxHome, 'j3')).toEqual([]);
    expect(await readProfileDenyRead(naxHome, 'gone')).toBeNull();
  });
});

describe('the masks of a job profile', () => {
  const overlay = { allowedDomains: ['api.example.com'], maskedEnv: [{ name: 'A_KEY', injectHosts: ['api.example.com'] }] };
  const read = async (naxHome: string) => JSON.parse(await readFile(jobProfilePath(naxHome, 'j1'), 'utf8')) as Record<string, unknown>;
  const written = async () => {
    const naxHome = await tmp.make('profile-masks');
    await writeJobProfile(naxHome, 'j1', '/out', 'p', { denyRead: ['/a'], allowWrite: [], sandbox: true, botCostLimitUsd: 2 });
    return { naxHome, before: await read(naxHome) };
  };

  test('are added beside every other key, in a 0600 file', async () => {
    const { naxHome, before } = await written();
    await addMasksToJobProfile(naxHome, 'j1', overlay);
    expect(await read(naxHome)).toEqual({
      ...before,
      execution: { sandbox: { enabled: true, filesystem: { denyRead: ['/a'], allowWrite: [] }, network: { allowedDomains: ['api.example.com'] }, credentials: { maskedEnv: overlay.maskedEnv } } },
    });
    expect((await stat(jobProfilePath(naxHome, 'j1'))).mode & 0o777).toBe(0o600);
    expect((await readdir(join(naxHome, 'profiles'))).sort()).toEqual(['koda-job-j1.json']);
  });

  test('are removed again, leaving the profile as it was written', async () => {
    const { naxHome, before } = await written();
    await addMasksToJobProfile(naxHome, 'j1', overlay);
    await removeMasksFromJobProfile(naxHome, 'j1');
    expect(await read(naxHome)).toEqual(before);
  });

  test('removing from a profile without masks, or from none, changes nothing', async () => {
    const { naxHome, before } = await written();
    await removeMasksFromJobProfile(naxHome, 'j1');
    await removeMasksFromJobProfile(naxHome, 'gone');
    expect(await read(naxHome)).toEqual(before);
    expect((await readdir(join(naxHome, 'profiles'))).sort()).toEqual(['koda-job-j1.json']);
  });

  test('are not added where there is no profile', async () => {
    await expect(addMasksToJobProfile(await tmp.make('profile-none'), 'j1', overlay)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('the writable paths of a job profile', () => {
  test('are written as given, an empty list included, and read back', async () => {
    const naxHome = await tmp.make('profile-writes');
    for (const allowWrite of [[], ['./dist', '~/.cache/tool']]) {
      const path = await writeJobProfile(naxHome, 'j1', '/out', 'p', { denyRead: ['/a'], allowWrite });
      expect(JSON.parse(await readFile(path, 'utf8')).execution.sandbox.filesystem).toEqual({ denyRead: ['/a'], allowWrite });
      expect(await readProfileAllowWrite(naxHome, 'j1')).toEqual(allowWrite);
    }
  });

  test('are not readable from a profile that is missing or holds no list', async () => {
    const naxHome = await tmp.make('profile-writes-none');
    expect(await readProfileAllowWrite(naxHome, 'j1')).toBeNull();
    await mkdir(join(naxHome, 'profiles'), { recursive: true });
    await writeFile(jobProfilePath(naxHome, 'j1'), JSON.stringify({ execution: { sandbox: { filesystem: { denyRead: [] } } } }));
    expect(await readProfileAllowWrite(naxHome, 'j1')).toBeNull();
  });
});
