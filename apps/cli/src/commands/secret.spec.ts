jest.mock('chalk', () => ({
  cyan: { bold: (s: string) => s }, gray: (s: string) => s, green: (s: string) => s, red: (s: string) => s, yellow: (s: string) => s,
}));
const mockStore = { get: jest.fn(() => ''), set: jest.fn() };
jest.mock('conf', () => jest.fn(() => mockStore));
jest.mock('../generated', () => ({
  fleetSecretsControllerList: jest.fn(),
  projectSecretsControllerList: jest.fn(),
  fleetCiTargetsControllerSync: jest.fn(),
  projectCiTargetsControllerSync: jest.fn(),
}));
jest.mock('../config', () => ({ resolveContext: jest.fn() }));

import { Command } from 'commander';
import * as output from '../utils/output';
import { secretCommand } from './secret';
import {
  fleetCiTargetsControllerSync,
  fleetSecretsControllerList,
  projectCiTargetsControllerSync,
  projectSecretsControllerList,
  type SecretDto,
} from '../generated';
import { resolveContext } from '../config';
import { setJsonMode } from '../utils/json-mode';

const CTX = { apiKey: 'jwt', apiUrl: 'https://koda.example.com', projectSlug: 'web' };
const secret = (patch: Partial<SecretDto> = {}): SecretDto => ({
  id: 's1', scope: 'GLOBAL', projectId: null, repoId: null, name: 'NPM_TOKEN', level: 'LOW', deliveries: ['JOB_VARIABLE'],
  maskHosts: [], version: 2, storeId: 'bao', disabled: false, createdById: 'u1', updatedById: 'u1', createdAt: '', updatedAt: '',
  ciTargets: { synced: 0, pending: 0, failed: 0, off: 0, removing: 0 },
  ...patch,
});
const page = (records: SecretDto[], current = 1, hasNext = false) =>
  ({ ret: 0, data: { total: records.length, current, size: 100, hasNext, hasPrev: current > 1, records } });
const HEADERS = ['NAME', 'LEVEL', 'DELIVERY', 'SCOPE', 'VERSION', 'STATE', 'CI'];

describe('koda secret list', () => {
  let program: Command;
  let exitSpy: jest.SpyInstance;
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  let tableSpy: jest.SpyInstance;
  const run = (...args: string[]) => program.parseAsync(['node', 'koda', 'secret', 'list', ...args]);
  const stderr = () => errorSpy.mock.calls.map((call) => String(call[0])).join('\n');

  beforeEach(() => {
    program = new Command();
    program.exitOverride();
    secretCommand(program);
    (resolveContext as jest.Mock).mockResolvedValue(CTX);
    (fleetSecretsControllerList as jest.Mock).mockResolvedValue(page([secret()]));
    (projectSecretsControllerList as jest.Mock).mockResolvedValue(page([secret({ scope: 'PROJECT', projectId: 'p1' })]));
    exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as never);
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    tableSpy = jest.spyOn(output, 'table').mockImplementation(() => {});
  });

  afterEach(() => {
    setJsonMode(false);
    jest.restoreAllMocks();
    jest.resetAllMocks();
  });

  it('lists the global secrets without --project, even when a project is configured', async () => {
    await run();
    expect(fleetSecretsControllerList).toHaveBeenCalledWith({ query: { size: 100 } });
    expect(projectSecretsControllerList).not.toHaveBeenCalled();
    expect(resolveContext).toHaveBeenCalledWith({});
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('lists a project with --project through the project operation', async () => {
    (resolveContext as jest.Mock).mockResolvedValue({ ...CTX, projectSlug: 'web' });
    await run('--project', 'web');
    expect(resolveContext).toHaveBeenCalledWith({ projectSlug: 'web' });
    expect(projectSecretsControllerList).toHaveBeenCalledWith({ path: { slug: 'web' }, query: { size: 100 } });
    expect(fleetSecretsControllerList).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('prints name, level, delivery, scope, version and state, with the three scope spellings', async () => {
    (projectSecretsControllerList as jest.Mock).mockResolvedValue(page([
      secret(),
      secret({ name: 'DEPLOY_KEY', scope: 'PROJECT', level: 'STANDARD', deliveries: ['CI_SECRET'], version: 1 }),
      secret({ name: 'SIGN_KEY', scope: 'REPO', repoId: 'fr1', level: 'HIGH', deliveries: [], disabled: true }),
    ]));
    await run('--project', 'web');
    expect(tableSpy).toHaveBeenCalledWith(HEADERS, [
      ['NPM_TOKEN', 'LOW', 'job variable', 'global', '2', 'enabled', '-'],
      ['DEPLOY_KEY', 'STANDARD', 'CI secret', 'project', '1', 'enabled', '-'],
      ['SIGN_KEY', 'HIGH', '-', 'repo:fr1', '2', 'disabled', '-'],
    ]);
  });

  it('says a secret is masked and for which hosts, beside its other delivery', async () => {
    (fleetSecretsControllerList as jest.Mock).mockResolvedValue(page([
      secret({ level: 'STANDARD', deliveries: ['MASKED_VARIABLE'], maskHosts: ['api.example.com'] }),
      secret({ name: 'BOTH', level: 'STANDARD', deliveries: ['CI_SECRET', 'MASKED_VARIABLE'], maskHosts: ['a.example.com', 'b.example.com'] }),
    ]));
    await run();
    expect(tableSpy.mock.calls[0][1].map((row: string[]) => row[2])).toEqual([
      'masked (api.example.com)',
      'masked (a.example.com, b.example.com), CI secret',
    ]);
  });

  it.each([
    { ciTargets: { synced: 2, pending: 0, failed: 1, off: 0, removing: 0 }, cell: '1 failed, 2 synced' },
    { ciTargets: { synced: 5, pending: 4, failed: 3, off: 2, removing: 1 }, cell: '3 failed, 4 pending, 5 synced, 2 off, 1 removing' },
    { ciTargets: { synced: 0, pending: 0, failed: 0, off: 0, removing: 0 }, cell: '-' },
    { ciTargets: null, cell: 'unknown' },
  ])('the CI column says $cell', async ({ ciTargets, cell }) => {
    (fleetSecretsControllerList as jest.Mock).mockResolvedValue(page([secret({ ciTargets })]));
    await run();
    expect(tableSpy.mock.calls[0][1][0][6]).toBe(cell);
  });

  it('--json prints the rows of every page as the API answered them', async () => {
    const first = secret();
    const second = secret({ id: 's2', name: 'OTHER' });
    (fleetSecretsControllerList as jest.Mock)
      .mockResolvedValueOnce(page([first], 1, true))
      .mockResolvedValueOnce(page([second], 2));
    await run('--json');
    expect(fleetSecretsControllerList).toHaveBeenNthCalledWith(2, { query: { size: 100, current: 2 } });
    expect(fleetSecretsControllerList).toHaveBeenCalledTimes(2);
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(logSpy.mock.calls[0][0])).toEqual([first, second]);
    expect(tableSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('stops after 50 pages and says on stderr that the list was cut', async () => {
    (fleetSecretsControllerList as jest.Mock).mockImplementation(async (options: { query: { current?: number } }) =>
      page([secret()], options.query.current ?? 1, true));
    await run('--json');
    expect(fleetSecretsControllerList).toHaveBeenCalledTimes(50);
    expect(JSON.parse(logSpy.mock.calls[0][0])).toHaveLength(50);
    expect(stderr()).toContain('List cut after 50 pages');
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('does not report a cut when the 50th page is the last', async () => {
    (fleetSecretsControllerList as jest.Mock).mockImplementation(async (options: { query: { current?: number } }) => {
      const current = options.query.current ?? 1;
      return page([secret()], current, current < 50);
    });
    await run('--json');
    expect(fleetSecretsControllerList).toHaveBeenCalledTimes(50);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it.each([
    { args: [], operation: fleetSecretsControllerList },
    { args: ['--project', 'web'], operation: projectSecretsControllerList },
  ])('a 403 prints the API message and exits non-zero ($args)', async ({ args, operation }) => {
    (operation as jest.Mock).mockRejectedValue({ ret: 40003, message: 'Missing permission' });
    await run(...args);
    expect(stderr()).toContain('Missing permission');
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(exitSpy).not.toHaveBeenCalledWith(0);
    expect(stderr().includes('global-admin')).toBe(args.length === 0);
  });

  it.each(['', '   '])('refuses --project %j (an unset shell variable) and lists nothing', async (slug) => {
    exitSpy.mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as never);
    await expect(run('--project', slug)).rejects.toThrow('exit 3');
    expect(stderr()).toContain('--project needs a project slug');
    expect(stderr()).not.toContain('koda init');
    expect(fleetSecretsControllerList).not.toHaveBeenCalled();
    expect(projectSecretsControllerList).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalledWith(0);
  });

  it('names this command in the hint of a global 403', async () => {
    (fleetSecretsControllerList as jest.Mock).mockRejectedValue({ ret: 40003, message: 'Missing permission' });
    await run();
    expect(stderr()).toContain('KODA_API_KEY=<token> koda secret list');
    expect(stderr()).not.toContain('koda fleet');
  });

  it('an empty list is [] under --json', async () => {
    (fleetSecretsControllerList as jest.Mock).mockResolvedValue(page([]));
    await run('--json');
    expect(JSON.parse(logSpy.mock.calls[0][0])).toEqual([]);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('an empty list is a header-only table', async () => {
    (fleetSecretsControllerList as jest.Mock).mockResolvedValue(page([]));
    await run();
    expect(tableSpy).toHaveBeenCalledWith(HEADERS, []);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('a missing project prints the API 404 message and exits 4', async () => {
    (projectSecretsControllerList as jest.Mock).mockRejectedValue({ ret: 404, message: 'Project not found' });
    await run('--project', 'nope');
    expect(stderr()).toContain('Project not found');
    expect(exitSpy).toHaveBeenCalledWith(4);
  });

  it('says in the help that values are never shown and which scope is listed', () => {
    const list = program.commands.find((command) => command.name() === 'secret')?.commands.find((command) => command.name() === 'list');
    const help = list?.description() ?? '';
    expect(help).toContain('Values are never shown; create and change secrets in the web app');
    expect(help).toContain('without --project');
  });
});

describe('koda secret sync', () => {
  let program: Command;
  let exitSpy: jest.SpyInstance;
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  const run = (...args: string[]) => program.parseAsync(['node', 'koda', 'secret', 'sync', ...args]);
  const stdout = () => logSpy.mock.calls.map((call) => String(call[0])).join('\n');
  const stderr = () => errorSpy.mock.calls.map((call) => String(call[0])).join('\n');
  const projectSecret = secret({ id: 'p-1', scope: 'PROJECT', projectId: 'p1' });
  const repoSecret = secret({ id: 'r-1', scope: 'REPO', projectId: 'p1', repoId: 'fr1' });
  const queued = (count: number) => ({ ret: 0, data: { queued: count } });
  const expectNoSync = () => {
    expect(fleetCiTargetsControllerSync).not.toHaveBeenCalled();
    expect(projectCiTargetsControllerSync).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    program = new Command();
    program.exitOverride();
    secretCommand(program);
    (resolveContext as jest.Mock).mockResolvedValue(CTX);
    (fleetSecretsControllerList as jest.Mock).mockResolvedValue(page([secret({ id: 's0', name: 'OTHER' }), secret()]));
    (projectSecretsControllerList as jest.Mock).mockResolvedValue(page([projectSecret]));
    (fleetCiTargetsControllerSync as jest.Mock).mockResolvedValue(queued(2));
    (projectCiTargetsControllerSync as jest.Mock).mockResolvedValue(queued(1));
    // A refusal must stop the command, as process.exit does.
    exitSpy = jest.spyOn(process, 'exit').mockImplementation(((code: number) => {
      if (code !== 0) throw new Error(`exit ${code}`);
    }) as never);
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    setJsonMode(false);
    jest.restoreAllMocks();
    jest.resetAllMocks();
  });

  it('syncs the global secret of that exact name, never the configured project', async () => {
    await run('NPM_TOKEN');
    expect(resolveContext).toHaveBeenCalledWith({});
    expect(fleetCiTargetsControllerSync).toHaveBeenCalledWith({ path: { id: 's1' } });
    expect(projectSecretsControllerList).not.toHaveBeenCalled();
    expect(stdout()).toContain('Queued 2 copies of NPM_TOKEN');
    expect(stdout()).toContain('koda secret list');
    expect(stdout()).not.toContain('--project');
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('syncs a project secret through the project operation', async () => {
    await run('NPM_TOKEN', '--project', 'web');
    expect(projectCiTargetsControllerSync).toHaveBeenCalledWith({ path: { slug: 'web', id: 'p-1' } });
    expect(fleetCiTargetsControllerSync).not.toHaveBeenCalled();
    expect(stdout()).toContain('Queued 1 copy of NPM_TOKEN');
    expect(stdout()).toContain('koda secret list --project web');
  });

  it('looks for the name on every page', async () => {
    (fleetSecretsControllerList as jest.Mock)
      .mockResolvedValueOnce(page([secret({ id: 's0', name: 'OTHER' })], 1, true))
      .mockResolvedValueOnce(page([secret()], 2));
    await run('NPM_TOKEN');
    expect(fleetCiTargetsControllerSync).toHaveBeenCalledWith({ path: { id: 's1' } });
  });

  it('says so when there is no CI target', async () => {
    (fleetCiTargetsControllerSync as jest.Mock).mockResolvedValue(queued(0));
    await run('NPM_TOKEN');
    expect(stdout()).toBe('Nothing queued: NPM_TOKEN has no CI targets.');
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('--json prints what the API answered', async () => {
    await run('NPM_TOKEN', '--json');
    expect(JSON.parse(logSpy.mock.calls[0][0])).toEqual({ queued: 2 });
    expect(logSpy).toHaveBeenCalledTimes(1);
  });

  it.each(['npm_token', 'NPM', 'MISSING'])('exits 4 and writes nothing for %s', async (name) => {
    await expect(run(name)).rejects.toThrow('exit 4');
    expect(stderr()).toContain(`No global secret is named ${name}`);
    expectNoSync();
  });

  it('refuses a name that more than one scope has, and lists the scopes', async () => {
    (projectSecretsControllerList as jest.Mock).mockResolvedValue(page([projectSecret, repoSecret]));
    await expect(run('NPM_TOKEN', '--project', 'web')).rejects.toThrow('exit 3');
    expect(stderr()).toContain('project, repo:fr1');
    expect(stderr()).toContain('--project-only');
    expect(stderr()).toContain('--repo <repoId>');
    expect(stderr()).not.toContain('web app');
    expectNoSync();
  });

  it('does not offer --project-only when only repos have the name', async () => {
    (projectSecretsControllerList as jest.Mock).mockResolvedValue(page([repoSecret, secret({ ...repoSecret, id: 'r-2', repoId: 'fr2' })]));
    await expect(run('NPM_TOKEN', '--project', 'web')).rejects.toThrow('exit 3');
    expect(stderr()).toContain('repo:fr1, repo:fr2');
    expect(stderr()).toContain('--repo <repoId>');
    expect(stderr()).not.toContain('--project-only');
    expectNoSync();
  });

  it("--project-only picks the project's own secret", async () => {
    (projectSecretsControllerList as jest.Mock).mockResolvedValue(page([repoSecret, projectSecret]));
    await run('NPM_TOKEN', '--project', 'web', '--project-only');
    expect(projectCiTargetsControllerSync).toHaveBeenCalledWith({ path: { slug: 'web', id: 'p-1' } });
  });

  it('--project-only never falls back to a repo secret', async () => {
    (projectSecretsControllerList as jest.Mock).mockResolvedValue(page([repoSecret]));
    await expect(run('NPM_TOKEN', '--project', 'web', '--project-only')).rejects.toThrow('exit 4');
    expect(stderr()).toContain('Project web has no secret of its own named NPM_TOKEN');
    expectNoSync();
  });

  it('--repo picks the secret of that repo', async () => {
    (projectSecretsControllerList as jest.Mock).mockResolvedValue(page([projectSecret, repoSecret]));
    await run('NPM_TOKEN', '--project', 'web', '--repo', 'fr1');
    expect(projectCiTargetsControllerSync).toHaveBeenCalledWith({ path: { slug: 'web', id: 'r-1' } });
  });

  it('--repo never falls back to another scope', async () => {
    await expect(run('NPM_TOKEN', '--project', 'web', '--repo', 'fr9')).rejects.toThrow('exit 4');
    expect(stderr()).toContain('No secret of repo fr9 is named NPM_TOKEN');
    expectNoSync();
  });

  it.each([
    { args: ['--repo', 'fr1'], message: '--repo needs --project' },
    { args: ['--project', 'web', '--repo', ' '], message: '--repo needs a repo id' },
    { args: ['--project', ''], message: '--project needs a project slug' },
    { args: ['--project-only'], message: '--project-only needs --project' },
    { args: ['--project', 'web', '--repo', 'fr1', '--project-only'], message: '--project-only cannot be combined with --repo' },
  ])('exits 3 on $args', async ({ args, message }) => {
    await expect(run('NPM_TOKEN', ...args)).rejects.toThrow('exit 3');
    expect(stderr()).toContain(message);
    expectNoSync();
  });

  it.each([
    { args: [], operation: fleetCiTargetsControllerSync, hint: 'global-admin' },
    { args: ['--project', 'web'], operation: projectCiTargetsControllerSync, hint: 'project.secret.update' },
  ])('a 403 prints the API message and the needed access ($hint)', async ({ args, operation, hint }) => {
    (operation as jest.Mock).mockRejectedValue({ ret: 40003, message: 'Missing permission' });
    await expect(run('NPM_TOKEN', ...args)).rejects.toThrow('exit 2');
    expect(stderr()).toContain('Missing permission');
    expect(stderr()).toContain(hint);
  });

  it('a 404 from the sync prints the API message', async () => {
    (fleetCiTargetsControllerSync as jest.Mock).mockRejectedValue({ ret: 404, message: 'Secret not found' });
    await expect(run('NPM_TOKEN')).rejects.toThrow('exit 4');
    expect(stderr()).toContain('Secret not found');
  });

  it.each([{ ret: 429, message: 'x' }, { statusCode: 429, message: 'x' }])('a 429 says to wait (%j)', async (error) => {
    (fleetCiTargetsControllerSync as jest.Mock).mockRejectedValue(error);
    await expect(run('NPM_TOKEN')).rejects.toThrow('exit 1');
    expect(stderr()).toContain('Wait half a minute');
  });
});
