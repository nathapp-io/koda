import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ThreadAssign } from '@nathapp/fleet-protocol';
import { createSrtBackend, probeSandbox, resetSandboxBackend } from '@nathapp/nax-agent';
import { configureCredentials } from '@nathapp/nax-agent/credentials';
import { ForgeTokenFiles } from '../../src/credentials/forge-token-files';
import { CredentialServer } from '../../src/credentials/cred-server';
import { tokenPathFor } from '../../src/credentials/socket-token';
import { runnerPrivatePaths } from '../../src/executor/private-paths';
import { naxCredentialsConfig } from '../../src/thread/nax-credentials';
import { readNativeModels } from '../../src/thread/native-models';
import { ThreadSessionFactory } from '../../src/thread/session-factory';
import { threadMetaPath, threadTranscriptDir, threadWorktreeDir } from '../../src/thread/thread-paths';
import { isNaxSandboxed } from '../helpers/test-environment';
import { makeTempDirs } from '../helpers/tmp';

/**
 * A real `full` session: nax-agent runs the Bash call a scripted model asks for under the machine's own sandbox,
 * against a temporary runner home and a listening credential server.
 */
const noSandbox = async (): Promise<string | null> => {
  if (isNaxSandboxed()) return 'commands of this run are already sandboxed (NAX_SANDBOXED)';
  const probe = await probeSandbox(createSrtBackend({}));
  return probe.available ? null : `no sandbox on this machine: ${probe.reason}`;
};
const skipReason = await noSandbox();

const tmp = makeTempDirs();
const PASSWORD = 'not-a-real-password';
const IDENTITY = 'runner-identity-marker';
const KEY_ENV = 'SCRIPTED_MODEL_KEY';
const RECORD = 'other-thread-transcript-marker';
const NAX_CONFIG = 'nax-home-config-marker';
const OWN_PROFILE = 'own-job-profile-marker';
const NEIGHBOUR_KEY = 'neighbour-nax-credential-marker';
const NEIGHBOUR_PROFILE = 'neighbour-job-profile-marker';
const NEIGHBOUR_TOKEN = 'neighbour-socket-file-marker';
const DEFAULTED_KEY = 'default-nax-credential-marker';
const DEFAULTED_TOKEN = 'default-socket-file-marker';
const LATER_RECORD = 'thread-opened-later-marker';
const FORGE = 'job-forge-token-marker';
const ASK = `import { connect } from 'node:net';
const socket = connect(process.argv[2]);
const done = (line) => { console.log(line); process.exit(0); };
socket.on('data', (data) => done('reply ' + data));
socket.on('error', (error) => done('unreachable ' + error.code));
socket.write('get\\n');
`;

/** The command the scripted model asks for, and what the model was told it printed. */
const script = { command: '', output: '' };

function events(deltas: readonly Record<string, unknown>[], finish: string): Response {
  const chunk = (delta: Record<string, unknown>, finishReason: string | null) => ({
    id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm1', choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(finishReason === null ? {} : { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }),
  });
  const lines = [...deltas.map((delta) => chunk(delta, null)), chunk({}, finish)].map((value) => `data: ${JSON.stringify(value)}\n\n`);
  return new Response(`${lines.join('')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
}

async function scriptedModel(request: Request): Promise<Response> {
  const body = await request.json() as { messages: Array<{ role: string; content: unknown }> };
  const result = body.messages.find((message) => message.role === 'tool');
  if (result === undefined) {
    const call = { index: 0, id: 'call_1', type: 'function', function: { name: 'Bash', arguments: JSON.stringify({ command: script.command }) } };
    return events([{ role: 'assistant', tool_calls: [call] }], 'tool_calls');
  }
  script.output = typeof result.content === 'string' ? result.content : JSON.stringify(result.content);
  return events([{ role: 'assistant', content: 'done' }], 'stop');
}

describe.skipIf(skipReason !== null)(`a full session and the runner's own files${skipReason === null ? '' : ` (skipped: ${skipReason})`}`, () => {
  let server: ReturnType<typeof Bun.serve>;
  const open: CredentialServer[] = [];

  beforeAll(async () => {
    process.env[KEY_ENV] = 'scripted';
    configureCredentials(naxCredentialsConfig(await tmp.make('sbx-nax')));   // an empty store: the key comes from the variable above
    server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: scriptedModel });
  });
  afterAll(async () => {
    delete process.env[KEY_ENV];
    await server.stop(true);
    await Promise.all(open.map((credentials) => credentials.close()));
    await resetSandboxBackend();
    await tmp.cleanup();
  });

  async function writeRecord(home: string, threadId: string, text: string): Promise<string> {
    await mkdir(threadTranscriptDir(home, threadId), { recursive: true });
    const record = join(threadTranscriptDir(home, threadId), 'turns.json');
    await writeFile(record, text);
    await writeFile(threadMetaPath(home, threadId), '{}');
    return record;
  }

  /** Another thread's record in this home, and a nax home inside it that configures the scripted model. */
  async function seedHome(home: string): Promise<{ record: string; naxHome: string }> {
    const record = await writeRecord(home, 'other', RECORD);
    const naxHome = join(home, 'nax');
    await mkdir(naxHome);
    await writeFile(join(naxHome, 'config.json'), JSON.stringify({
      marker: NAX_CONFIG,
      agent: { native: { catalogOverrides: [{
        provider: 'scripted', baseUrl: `http://127.0.0.1:${server.port}/v1`, authEnv: KEY_ENV,
        models: [{ id: 'm1', protocol: 'openai-completions', pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 4_096, supportsTools: true, thinkingLevels: [] }],
      }] } },
    }));
    return { record, naxHome };
  }

  /** Files outside the runner home: this runner's nax profiles, and what a neighbouring runner keeps elsewhere. */
  async function seedOutside(base: string) {
    const neighbourDefaults = { socketDir: join(base, 'default-sockets'), naxHome: join(base, 'default-nax') };
    const unnamed = join(base, 'root', 'unnamed');
    for (const folder of [unnamed, neighbourDefaults.socketDir, neighbourDefaults.naxHome]) await mkdir(folder, { recursive: true });
    await writeFile(join(unnamed, 'identity.json'), '{}');
    await writeFile(join(unnamed, 'runner.json'), '{}');
    const ownNaxHome = join(base, 'own-nax');
    const neighbour = join(base, 'root', 'neighbour');
    const naxHome = join(base, 'their-nax');
    const socketDir = join(base, 'their-sockets');
    for (const folder of [join(ownNaxHome, 'profiles'), neighbour, join(naxHome, 'profiles'), socketDir]) await mkdir(folder, { recursive: true });
    await writeFile(join(neighbour, 'identity.json'), '{}');
    await writeFile(join(neighbour, 'runner.json'), JSON.stringify({ naxHome, socketDir }));
    const seeded: ReadonlyArray<readonly [string, string]> = [
      [join(ownNaxHome, 'profiles', 'koda-job-x.json'), OWN_PROFILE],
      [join(naxHome, 'credentials.json'), NEIGHBOUR_KEY],
      [join(naxHome, 'profiles', 'koda-job-y.json'), NEIGHBOUR_PROFILE],
      [join(socketDir, 'b.forge'), NEIGHBOUR_TOKEN],
      [join(neighbourDefaults.naxHome, 'credentials.json'), DEFAULTED_KEY],
      [join(neighbourDefaults.socketDir, 'c.forge'), DEFAULTED_TOKEN],
    ];
    for (const [path, text] of seeded) await writeFile(path, text);
    return { ownNaxHome, neighbourDefaults, files: seeded.map(([path]) => path) };
  }

  /** Runs the probe command in one `full` session, the runner's private paths denied or left out. */
  async function runCommand(deny: boolean) {
    const base = await realpath(await tmp.make('sbx'));
    const home = join(base, 'root', 'home');
    const socketDir = join(base, 's');
    const threadId = deny ? 'denied' : 'control';
    const worktree = threadWorktreeDir(home, threadId);
    await mkdir(worktree, { recursive: true });
    await mkdir(socketDir, { mode: 0o700 });
    await writeFile(join(home, 'identity.json'), IDENTITY);
    await writeFile(join(worktree, 'README.md'), 'worktree-file-marker\n');
    await writeFile(join(worktree, 'ask.mjs'), ASK);
    const socket = join(socketDir, 'a.sock');
    open.push(await CredentialServer.listen(socket, async () => ({ ok: true, username: 'u', token: PASSWORD, expiresAt: '2099-01-01T00:00:00.000Z', protocol: 'https', host: 'example.test' })));
    const token = await readFile(tokenPathFor(socket), 'utf8');
    const forge = new ForgeTokenFiles({ socketDir, runnerId: 'r1', uid: process.getuid?.() ?? 0 });
    const forgeFile = forge.path({ jobId: 'job', leaseEpoch: 1 });
    await writeFile(forgeFile, FORGE, { mode: 0o600 });   // where `write` puts it; this folder is too long for it to make
    const { record, naxHome } = await seedHome(home);
    const outside = await seedOutside(base);
    script.command = [
      ...outside.files.flatMap((path) => [`cat '${path}'`, 'echo']),
      `ls '${socketDir}'`, `cat '${tokenPathFor(socket)}'`, 'echo', `cat '${forgeFile}'`, 'echo', `cat '${join(home, 'identity.json')}'`, 'echo',
      `cat '${record}'`, 'echo', `cat '${join(threadTranscriptDir(home, 'later'), 'turns.json')}'`, 'echo',
      `cat '${join(naxHome, 'config.json')}'`, 'echo',
      `'${process.execPath}' ask.mjs '${socket}'`, 'cat README.md',
    ].join('; ');
    script.output = '';
    const factory = new ThreadSessionFactory({
      homeDir: home, naxHome,
      privatePaths: deny ? () => runnerPrivatePaths({ homeDir: home, socketDir, naxHome: outside.ownNaxHome, neighbourDefaults: outside.neighbourDefaults, workspaceRoot: join(home, 'workspace'), warn: () => undefined }) : async () => [],
      // The runner reads this in process, from the nax home the commands are kept out of.
      nativeModels: () => readNativeModels(naxHome, new Set(['scripted'])),
    });
    const thread: ThreadAssign = {
      threadId, action: 'SESSION', feature: 'feature', resume: false, instructions: 'instructions', mode: 'full',
      backend: { kind: 'native', model: 'scripted/m1' }, skills: [], initialMessage: null,
    };
    const opened = await factory.open({ jobId: threadId, thread, worktree, tools: [], approvalTimeoutSec: 60 });
    if (!opened.ok) throw new Error(opened.reason);
    try {
      await writeRecord(home, 'later', LATER_RECORD);   // a thread that starts while this session is open
      for await (const _event of opened.session.send('go')) { /* the model's script drives the turn */ }
    } finally {
      await opened.session.close();
    }
    return { output: script.output, token };
  }

  test('a command cannot read the runner\'s files, another thread\'s record, one made after it opened, or a nax home in the runner home, and reads its worktree', async () => {
    const { output, token } = await runCommand(true);
    expect(output).toContain('worktree-file-marker');
    expect(output).not.toContain(RECORD);
    expect(output).not.toContain(LATER_RECORD);
    expect(output).not.toContain(NAX_CONFIG);
    expect(output).not.toContain('a.sock.token\n');
    expect(output).not.toContain(token);
    expect(output).not.toContain(FORGE);
    for (const marker of [OWN_PROFILE, NEIGHBOUR_KEY, NEIGHBOUR_PROFILE, NEIGHBOUR_TOKEN, DEFAULTED_KEY, DEFAULTED_TOKEN]) expect(output).not.toContain(marker);
    expect(output).not.toContain(IDENTITY);
    expect(output).not.toContain(PASSWORD);
    expect(output).toMatch(/reply \{"ok":false,"reason":"bad request"\}|unreachable /);
  }, 60_000);

  test('the same command with nothing denied lists and reads them, and a request without the token is still refused', async () => {
    const { output, token } = await runCommand(false);
    expect(output).toContain('a.sock.token\n');
    expect(output).toContain(token);
    expect(output).toContain(FORGE);
    for (const marker of [OWN_PROFILE, NEIGHBOUR_KEY, NEIGHBOUR_PROFILE, NEIGHBOUR_TOKEN, DEFAULTED_KEY, DEFAULTED_TOKEN]) expect(output).toContain(marker);
    expect(output).toContain(IDENTITY);
    expect(output).toContain(RECORD);
    expect(output).toContain(LATER_RECORD);
    expect(output).toContain(NAX_CONFIG);
    expect(output).toContain('worktree-file-marker');
    expect(output).not.toContain(PASSWORD);
    expect(output).toContain('reply {"ok":false,"reason":"bad request"}');
  }, 60_000);
});
