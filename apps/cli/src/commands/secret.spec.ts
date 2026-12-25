jest.mock('chalk', () => ({
  cyan: { bold: (s: string) => s }, gray: (s: string) => s, green: (s: string) => s, red: (s: string) => s, yellow: (s: string) => s,
}));
const mockStore = { get: jest.fn(() => ''), set: jest.fn() };
jest.mock('conf', () => jest.fn(() => mockStore));
jest.mock('../generated', () => ({
  fleetSecretsControllerList: jest.fn(),
  projectSecretsControllerList: jest.fn(),
}));
jest.mock('../config', () => ({ resolveContext: jest.fn() }));

import { Command } from 'commander';
import * as output from '../utils/output';
import { secretCommand } from './secret';
import { fleetSecretsControllerList, projectSecretsControllerList, type SecretDto } from '../generated';
import { resolveContext } from '../config';
import { setJsonMode } from '../utils/json-mode';

const CTX = { apiKey: 'jwt', apiUrl: 'https://koda.example.com', projectSlug: 'web' };
const secret = (patch: Partial<SecretDto> = {}): SecretDto => ({
  id: 's1', scope: 'GLOBAL', projectId: null, repoId: null, name: 'NPM_TOKEN', level: 'LOW', deliveries: ['JOB_VARIABLE'],
  version: 2, storeId: 'bao', disabled: false, createdById: 'u1', updatedById: 'u1', createdAt: '', updatedAt: '',
  ...patch,
});
const page = (records: SecretDto[], current = 1, hasNext = false) =>
  ({ ret: 0, data: { total: records.length, current, size: 100, hasNext, hasPrev: current > 1, records } });
const HEADERS = ['NAME', 'LEVEL', 'DELIVERY', 'SCOPE', 'VERSION', 'STATE'];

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
      ['NPM_TOKEN', 'LOW', 'job variable', 'global', '2', 'enabled'],
      ['DEPLOY_KEY', 'STANDARD', '-', 'project', '1', 'enabled'],
      ['SIGN_KEY', 'HIGH', '-', 'repo:fr1', '2', 'disabled'],
    ]);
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
